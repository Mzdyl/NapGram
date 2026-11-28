import type { MessageContent, VideoContent } from '@napgram/message-kit'
import type { MediaCache } from '../../../../../../shared/media/cache.js'
import type { MediaPrepareDeps } from './types.js'
import { convert } from '@napgram/media-kit'
import { detectMediaType, fetchMediaBytesLoose } from '../../../../../../shared/media/index.js'
import { tgMediaCacheKey } from '../../../../../../shared/media/cache.js'
import { resolveMediaFeature } from '../mediaSource.js'

/**
 * TG 动图 → QQ 的 `.gif`（原 `MediaPreparer` 的「gif/动图」那一类职责，原样搬出）。
 *
 * 三段：
 *   ① `loadAnimationSource`：从 `data.file` / `data.url` 取源字节（字节 / 本地路径 / URL / mtcute 对象）；
 *   ② 缓存 → 转码：缓存键用 TG 的稳定 id（`shared/media/cache.ts` 的统一键规则），
 *      命中就 0 下载 0 转码；转码仍交给 `convert.video2gif`（它自己按输出路径做 in-flight 去重）；
 *   ③ 失败降级链：内联视频 → 文本提示，**任一步都不整条丢弃**。
 */

/** 动图缓存的目录/键都来自调用方注入的那份缓存，这里不再自己拼路径。 */
export interface AnimationDeps extends MediaPrepareDeps {
  gifCache: MediaCache
}

/**
 * 下载动图源字节。下载能力在 `instance.tgBot` 上，媒体网关只是可选快照，
 * 缺失时不影响；字符串源则走 URL（fetch 兜底）或本地路径。
 */
async function loadAnimationSource(content: MessageContent, deps: AnimationDeps): Promise<Uint8Array> {
  const media = resolveMediaFeature(deps.mediaSource)
  const data = (content.data ?? {}) as Record<string, any>
  const file = data.file ?? data.url

  if (file instanceof Uint8Array)
    return file

  if (typeof file === 'string') {
    if (/^https?:\/\//.test(file)) {
      const buffer = media
        ? await media.downloadMedia(file)
        : await fetchMediaBytesLoose(file)
      if (!buffer || buffer.length === 0)
        throw new Error(`animation source download returned empty buffer: ${file}`)
      return buffer
    }
    const buffer = new Uint8Array(await deps.fileIO.readBytes(file))
    if (buffer.length === 0)
      throw new Error(`animation source file is empty: ${file}`)
    return buffer
  }

  if (file && typeof file === 'object') {
    const buffer = await deps.tgBot.downloadMedia(file as any)
    if (!buffer || buffer.length === 0)
      throw new Error('tgBot.downloadMedia returned empty buffer for animation')
    return buffer
  }

  throw new Error('animation content has no usable source')
}

/**
 * TG 动图 → 真 .gif，并写回 `content.data.file` / `isGif`。
 * 任一步失败都不整条丢弃：先退「内联视频」，再退文本提示（契约「失败降级」）。
 *
 * 缓存优先：原实现在「下载完源之后」才查缓存，命中缓存也照样要把整个 mp4 拉一遍。
 * 同一条动图第二次转发这里应该 0 下载、0 转码，只等一次 send_msg 的上传。
 */
export async function prepareAnimationForQQ(content: MessageContent, deps: AnimationDeps): Promise<void> {
  const { logger } = deps
  const data = (content.data ?? {}) as Record<string, any>
  const declaredMime = typeof data.mimeType === 'string' ? data.mimeType : ''
  const raw = data.file
  let sourceBuffer: Uint8Array | undefined
  // 分段计时：TG 下载 / ffmpeg / 之后的 QQ 上传是三段独立耗时，日志里没有分界就只能靠猜。
  const startedAt = Date.now()
  let downloadMs = 0
  let convertMs = 0

  try {
    let sourceMime = declaredMime
    let gifBytes: Uint8Array | undefined
    let gifPath: string | undefined
    let gifSize = 0

    const cacheKey = raw instanceof Uint8Array
      ? undefined
      : tgMediaCacheKey('tg-gif', raw, logger, 'gif')
    if (cacheKey)
      gifPath = await deps.gifCache.lookup(cacheKey, '.gif')

    if (gifPath) {
      try {
        gifSize = (await deps.fileIO.stat(gifPath)).size
      }
      catch (err) {
        logger.debug?.(err, `[gif] cache hit but stat failed: ${gifPath}`)
        gifPath = undefined
      }
      if (gifPath)
        logger.info?.(`[gif] cache hit (${gifSize} bytes, 0 download / 0 ffmpeg): ${gifPath}`)
    }

    if (!gifPath) {
      sourceBuffer = await loadAnimationSource(content, deps)
      downloadMs = Date.now() - startedAt

      try {
        const probe = await detectMediaType(sourceBuffer)
        if (probe?.mime)
          sourceMime = probe.mime
      }
      catch (err) {
        logger.debug?.(err, '[gif] source type detection failed, trusting declared mime')
      }

      if (sourceMime === 'image/gif') {
        // 已经是 gif 字节，没必要再过一遍 ffmpeg
        logger.debug?.('[gif] source is already image/gif, skipping ffmpeg')
        gifBytes = sourceBuffer
        gifSize = gifBytes.length
      }
      else {
        const convertStartedAt = Date.now()
        gifPath = await convert.video2gif(
          cacheKey ?? `tg-gif-${Date.now()}-${Math.random().toString(16).slice(2)}`,
          async () => sourceBuffer as Uint8Array,
          sourceMime === 'video/webm',
        )
        convertMs = Date.now() - convertStartedAt

        // 只需要知道产出了多少字节，不必把几 MB 的 gif 再读回内存一遍
        try {
          gifSize = (await deps.fileIO.stat(gifPath)).size
        }
        catch (err) {
          logger.debug?.(err, `[gif] stat failed for ${gifPath}`)
        }
        if (gifSize === 0)
          gifBytes = new Uint8Array(await deps.fileIO.readBytes(gifPath))
        if (gifBytes && gifBytes.length === 0)
          throw new Error(`video2gif produced empty output: ${gifPath}`)
        logger.info?.(
          `[gif] video2gif produced ${gifSize || gifBytes?.length || 0} bytes at ${gifPath} (download=${downloadMs}ms convert=${convertMs}ms)`,
        )
      }
    }

    // Prefer the file convert.video2gif already wrote into the shared NapCat
    // temp volume: NapCat infers the picture type from the file extension, and
    // a downloaded URL loses the ".gif" suffix, so QQ falls back to a still
    // JPEG. Publishing a URL is only the fallback.
    const sharedGif = typeof gifPath === 'string' && gifPath.endsWith('.gif') ? gifPath : undefined
    const gifFile = sharedGif ?? await deps.io.ensureFilePath(gifBytes, '.gif')
    if (!gifFile)
      throw new Error('failed to publish converted gif')

    data.file = gifFile
    data.mimeType = 'image/gif'
    data.isGif = true
    logger.info?.(
      `[gif] animation -> gif ok (${sourceMime || 'unknown'}, ${gifSize || gifBytes?.length || 0} bytes, ${Date.now() - startedAt}ms): ${String(gifFile)}`,
    )
  }
  catch (err) {
    logger.warn?.(err, `[gif] animation -> gif failed, degrading (mime=${declaredMime || 'unknown'})`)
    await degradeAnimation(content, sourceBuffer, deps)
  }
}

/** 动图转码失败时的降级链：内联视频 → 文本提示。两者都不许整条丢弃。 */
async function degradeAnimation(
  content: MessageContent,
  sourceBuffer: Uint8Array | undefined,
  deps: AnimationDeps,
): Promise<void> {
  const { logger } = deps
  const data = (content.data ?? {}) as Record<string, any>
  const duration = data.duration
  const isSpoiler = data.isSpoiler

  try {
    let videoFile: string | undefined
    if (sourceBuffer && sourceBuffer.length > 0) {
      // 已经拿到的字节直接当 mp4 发，避免二次下载
      videoFile = await deps.io.ensureFilePath(sourceBuffer, '.mp4')
    }
    else {
      videoFile = await deps.io.ensureFilePath(
        await deps.io.ensureBufferOrPath(
          content as unknown as VideoContent,
          { prefer: 'url', ext: '.mp4', prefix: 'tg-video' },
        ),
        '.mp4',
        false,
      )
    }

    if (!videoFile)
      throw new Error('no source available for inline video degradation')

    content.type = 'video'
    content.data = { file: videoFile, duration, isSpoiler }
    logger.warn?.(`[gif] degraded to inline video: ${String(videoFile)}`)
    return
  }
  catch (err) {
    logger.warn?.(err, '[gif] degrade to inline video failed, falling back to text hint')
  }

  content.type = 'text'
  content.data = { text: '[图片发送失败]' }
}
