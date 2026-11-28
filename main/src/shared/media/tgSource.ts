import type { BunFileIO } from '@napgram/runtime-kit'
import type { MediaDownloader, MediaIoDeps, TgMediaDownloader } from './types.js'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { fetchMediaBytesLoose } from './download.js'

/**
 * **TG → QQ 方向取媒体的唯一入口。**
 *
 * 原 `ForwardMediaPreparer.ensureBufferOrPath` 逐字搬过来（含全部 debug 日志与分支顺序）：
 *   Uint8Array → 本地可读路径 → URL 下载 → mtcute 媒体对象（buffer / 落盘）
 *
 * 「网关在不在」这件事仍然影响行为，所以由调用方传 `slowChannel`
 * （= 原来那句 `media ? media.downloadMedia(...) : 裸 fetch`）；少了它就等于偷偷换了
 * 超时预算。这里不 import `features/**`，`MediaFeature` 也已经不在 TG 方向出现。
 */

export interface TgMediaSourceDeps extends MediaIoDeps {
  /** `instance.tgBot`：只做下载，不参与任何 QQ 侧逻辑。 */
  tgBot: TgMediaDownloader
  /**
   * URL → 字节。有媒体网关时由调用方传 `url => media.downloadMedia(url)`（30s 慢通道），
   * 没有就只能退回裸 fetch —— 与改造前 `media ? ... : fetch` 完全一致。
   */
  download?: MediaDownloader
}

export interface ResolveTgMediaSourceOptions {
  forceDownload?: boolean
  prefer?: 'buffer' | 'path' | 'url'
  ext?: string
  filename?: string
  prefix?: string
  /**
   * 与改造前的 `Boolean(media)` 等价：为真时 URL 下载走 30s 慢通道（`downloadMediaBytes`），
   * 为假时退回裸 fetch（`fetchMediaBytesLoose`）。
   */
  slowChannel?: boolean
}

export async function resolveTgMediaSource(
  content: { type?: string, data: Record<string, any> } & Record<string, any>,
  options: ResolveTgMediaSourceOptions = {},
  deps: TgMediaSourceDeps,
): Promise<Uint8Array | string | undefined> {
  const fileIO: BunFileIO = deps.fileIO ?? runtimeFileIO
  const { logger } = deps
  const download: MediaDownloader = deps.download ?? (async (url: string) => await fetchMediaBytesLoose(url))

  const forceDownload = options.forceDownload
  const prefer = options.prefer || 'buffer'
  logger?.debug?.(`[ensureBufferOrPath] Start - content.type: ${content.type}, forceDownload: ${forceDownload}, prefer: ${prefer}`)
  logger?.debug?.(`[ensureBufferOrPath] content.data keys: ${Object.keys(content.data).join(', ')}`)

  if (content.data.file) {
    logger?.debug?.(`[ensureBufferOrPath] content.data.file type: ${typeof content.data.file}, isBuffer: ${content.data.file instanceof Uint8Array}`)

    if (content.data.file instanceof Uint8Array)
      return content.data.file
    if (typeof content.data.file === 'string') {
      if (!forceDownload && !/^https?:\/\//.test(content.data.file)) {
        try {
          logger?.debug?.(`Processing media:\n${JSON.stringify(content, null, 2)}`)
          await fileIO.access(content.data.file)
          logger?.debug?.(`Media file exists locally: ${content.data.file}`)
          return content.data.file
        }
        catch {
          logger?.debug?.(`Local media file not found or accessible, falling back to download: ${content.data.file}`)
        }
      }
      logger?.debug?.(`[ensureBufferOrPath] Attempting URL download from: ${content.data.file}`)
      try {
        const result = await download(content.data.file)
        logger?.debug?.(`[ensureBufferOrPath] URL download result: ${result ? `buffer(${result.length})` : 'undefined'}`)
        return result
      }
      catch (e) {
        logger?.warn?.(e, 'Failed to download media by url')
      }
    }
    logger?.debug?.(`[ensureBufferOrPath] Attempting TG object download. file object keys: ${Object.keys(content.data.file).join(', ')}`)
    try {
      const mediaObj = content.data.file as any
      logger?.debug?.(`[ensureBufferOrPath] TG Media object structure: ${JSON.stringify(mediaObj, null, 2).substring(0, 500)}`)

      if (prefer === 'buffer') {
        const buffer = await deps.tgBot.downloadMedia(mediaObj)
        logger?.debug?.(`Downloaded media buffer size: ${buffer?.length}`)

        if (!buffer || buffer.length === 0) {
          logger?.warn?.('Downloaded buffer is empty, treating as failure')
          return undefined
        }
        return buffer as Uint8Array
      }

      const urlOrPath = await deps.tgBot.downloadMediaToTempFile(mediaObj, {
        prefix: options.prefix,
        filename: options.filename,
        ext: options.ext,
        returnType: prefer === 'path' ? 'path' : 'url',
      })
      logger?.debug?.(`[ensureBufferOrPath] TG download to temp success: ${urlOrPath}`)
      return urlOrPath
    }
    catch (e) {
      logger?.error?.(e, 'Failed to download media from TG object:')
      logger?.error?.(`[ensureBufferOrPath] TG download error details: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  if (content.data.url && options.slowChannel) {
    logger?.debug?.(`[ensureBufferOrPath] Attempting download from content.data.url: ${content.data.url}`)
    try {
      const result = await download(content.data.url)
      logger?.debug?.(`[ensureBufferOrPath] URL download from data.url result: ${result ? `buffer(${result.length})` : 'undefined'}`)
      return result
    }
    catch (e) {
      logger?.error?.(e, '[ensureBufferOrPath] Failed to download from data.url:')
    }
  }
  logger?.warn?.('[ensureBufferOrPath] All download attempts failed, returning undefined')
  return undefined
}
