import type { AudioContent, FileContent, ImageContent, MessageContent, UnifiedMessage, VideoContent } from '@napgram/message-kit'
import type { Instance } from '../../../runtime-types.js'
import type { MediaFeatureSource } from './mediaSource.js'
import { bytesEqual, bytesFromUtf8, bytesToUtf8, concatBytes } from '../../../../../shared/utils/binary.js'
import { basename, joinPath } from '../../../../../shared/utils/path.js'
import { fileTypeFromBuffer } from 'file-type'
import { env } from '../../../capabilities/env.js'
import { getLogger } from '../../../capabilities/logging.js'
import { silk } from '../../../capabilities/media.js'
import { convert } from '@napgram/media-kit'
import { runFfmpegGated } from '@napgram/media-kit'
import { runtimeFileIO, spawnFileWithBun } from '@napgram/runtime-kit'
import { renderContent } from '../utils/render.js'
import { resolveMediaFeature } from './mediaSource.js'

/** mimeType → 落盘扩展名。拿不到 mime 时退回 .jpg（TG 照片实际就是 jpeg）。 */
const MEDIA_EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/pjpeg': '.jpg',
  'image/png': '.png',
  'image/apng': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/avif': '.avif',
}

function imageExtFromMime(mime?: string): string {
  if (!mime)
    return '.jpg'
  return MEDIA_EXT_BY_MIME[mime.toLowerCase()] || '.jpg'
}

export class ForwardMediaPreparer {
  private readonly logger = getLogger('ForwardFeature')

  constructor(
    private readonly instance: Instance,
    private readonly mediaSource?: MediaFeatureSource,
    private readonly contentRenderer: (content: MessageContent) => string = renderContent,
    private readonly fileIO = runtimeFileIO,
  ) { }

  /**
   * 为 QQ 侧填充媒体字节或 URL，提升兼容性。
   */
  async prepareMediaForQQ(msg: UnifiedMessage) {
    // MediaFeature 在调用时解析：core-media / core-forward 的 attach 是并发跑的，
    // 构造期快照可能还是 undefined。缺失时也要继续（下载走 instance.tgBot），
    // 否则原始 mtcute media 对象会被 NapCat 以 "uri.trim is not a function" 拒掉。
    if (!resolveMediaFeature(this.mediaSource))
      this.logger.debug('MediaFeature unavailable, preparing media without it')

    await Promise.all(msg.content.map(async (content) => {
      try {
        // 契约新增的 'animation'（TG 动图）尚未并入 MessageContentType 联合，
        // 先用 string 承接再判定，避免 TS 对「无重叠字面量比较」报错。
        const contentType: string = content.type
        const data = (content.data ?? {}) as Record<string, any>

        if (contentType === 'animation' || (contentType === 'image' && data.isGif === true)) {
          // mtcute 把 TG 动图解析成 Video（isAnimation=true），而 QQ 认的「动图」
          // 只有真 .gif 字节 —— 必须转码，只改扩展名 QQ 仍然失败。
          await this.prepareAnimationForQQ(content)
        }
        else if (contentType === 'image') {
          // Skip file conversion for stickers - let toNapCat handle TGS conversion
          if (data.isSticker) {
            this.logger.debug('Skipping file conversion for sticker, will be handled by toNapCat')
            // Keep the buffer/object as-is for toNapCat to process
            return
          }
          // 这里以前一律按 '.jpg' 落盘：gif/webp 被命名成 .jpg 后 NapCat 依扩展名
          // 解析必失败。改为 mimeType 优先，拿到字节后再用 magic 探测纠正一次。
          const declaredMime = typeof data.mimeType === 'string' ? data.mimeType : ''
          const source = await this.ensureBufferOrPath(
            content as ImageContent,
            { prefer: 'url', ext: imageExtFromMime(declaredMime), prefix: 'tg-image' },
          )
          const ext = source instanceof Uint8Array
            ? await this.detectImageExt(source, declaredMime)
            : imageExtFromMime(declaredMime)
          content.data.file = await this.ensureFilePath(source, ext)
        }
        else if (content.type === 'video') {
          content.data.file = await this.ensureFilePath(
            await this.ensureBufferOrPath(content as VideoContent, { prefer: 'url', ext: '.mp4', prefix: 'tg-video' }),
            '.mp4',
            false,
          )
        }
        else if (content.type === 'audio') {
          const oggPath = await this.ensureFilePath(
            await this.ensureBufferOrPath(content as AudioContent, { forceDownload: true, prefer: 'path', ext: '.ogg', prefix: 'tg-audio' }),
            '.ogg',
            true,
          )
          if (oggPath) {
            try {
              const silkBuffer = await silk.encode(oggPath)
              const header = bytesFromUtf8('#!SILK_V3')
              const prefixedHeader = bytesFromUtf8('\x02#!SILK_V3')

              let finalBuffer = silkBuffer
              const hasPrefixedHeader = bytesEqual(finalBuffer.subarray(0, prefixedHeader.length), prefixedHeader)
              const hasHeader = bytesEqual(finalBuffer.subarray(0, header.length), header)

              // Ensure single prefixed header: if only "#!SILK_V3", add the \x02 prefix; if missing entirely, prepend full header.
              if (!hasPrefixedHeader) {
                finalBuffer = hasHeader
                  ? concatBytes(bytesFromUtf8('\x02'), finalBuffer)
                  : concatBytes(prefixedHeader, finalBuffer)
              }

              this.logger.debug(`Encoded silk buffer size: ${finalBuffer.length} (with prefixedHeader=${hasPrefixedHeader || hasHeader})`)
              content.data.file = await this.ensureFilePath(finalBuffer, '.silk', false)
            }
            catch (err) {
              this.logger.warn(err, 'Audio silk encode failed, fallback to file')
              content.type = 'file'
              content.data = {
                file: oggPath,
                filename: basename(oggPath),
              } as any
            }
          }
          else {
            content.data.file = undefined
          }
        }
        else if (content.type === 'file') {
          const file = content as FileContent
          content.data.file = await this.ensureFilePath(
            await this.ensureBufferOrPath(file, { prefer: 'url', filename: file.data.filename, prefix: 'tg-file' }),
            undefined,
          )
        }
      }
      catch (err) {
        this.logger.warn(err, 'Prepare media for QQ failed, skip media content:')
        content.type = 'text';
        (content as any).data = { text: this.contentRenderer(content) }
      }
    }))
  }

  /**
   * 有字节时按 magic 纠正图片扩展名（mimeType 在 TG 侧常常缺失，靠这个兜底）。
   */
  private async detectImageExt(buffer: Uint8Array, declaredMime?: string): Promise<string> {
    try {
      const type = await fileTypeFromBuffer(buffer)
      if (type?.ext)
        return `.${type.ext}`
    }
    catch (err) {
      this.logger.debug(err, 'file type detection failed for image, falling back to mime')
    }
    return imageExtFromMime(declaredMime)
  }

  /**
   * 下载动图源字节。下载能力在 instance.tgBot 上，MediaFeature 只是可选快照，
   * 缺失时不影响；字符串源则走 URL（fetch 兜底）或本地路径。
   */
  private async loadAnimationSource(content: MessageContent): Promise<Uint8Array> {
    const media = resolveMediaFeature(this.mediaSource)
    const data = (content.data ?? {}) as Record<string, any>
    const file = data.file ?? data.url

    if (file instanceof Uint8Array)
      return file

    if (typeof file === 'string') {
      if (/^https?:\/\//.test(file)) {
        const buffer = media
          ? await media.downloadMedia(file)
          : new Uint8Array(await (await fetch(file)).arrayBuffer())
        if (!buffer || buffer.length === 0)
          throw new Error(`animation source download returned empty buffer: ${file}`)
        return buffer
      }
      const buffer = new Uint8Array(await this.fileIO.readBytes(file))
      if (buffer.length === 0)
        throw new Error(`animation source file is empty: ${file}`)
      return buffer
    }

    if (file && typeof file === 'object') {
      const buffer = await this.instance.tgBot.downloadMedia(file as any)
      if (!buffer || buffer.length === 0)
        throw new Error('tgBot.downloadMedia returned empty buffer for animation')
      return buffer
    }

    throw new Error('animation content has no usable source')
  }

  /**
   * 动图缓存的 key：用 TG 侧的稳定 fileId / uniqueFileId，重复转发只转一次。
   * 拿不到稳定 id 就退化成一次性 key —— 每次重转，但结果不会错。
   * mtcute 的 Video 上这些是 getter（算错会抛），别让「取 id」把动图整条送进降级链。
   */
  private gifCacheKey(raw: any): string | undefined {
    let stableId: unknown
    try {
      stableId = raw?.fileId ?? raw?.uniqueFileId ?? raw?.fileUniqueId ?? raw?.id ?? raw?.file?.id
    }
    catch (err) {
      this.logger.debug(err, '[gif] failed to read a stable file id, falling back to a one-shot cache key')
      return undefined
    }
    return stableId !== undefined && stableId !== null && String(stableId).length > 0
      ? `tg-gif-${String(stableId)}`
      : undefined
  }

  /**
   * TG 动图 → 真 .gif，并写回 content.data.file / isGif。
   * 任一步失败都不整条丢弃：先退「内联视频」，再退文本提示（契约「失败降级」）。
   */
  private async prepareAnimationForQQ(content: MessageContent) {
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

      // 缓存优先：原实现在「下载完源之后」才查缓存，命中缓存也照样要把整个 mp4 拉一遍。
      // 同一条动图第二次转发这里应该 0 下载、0 转码，只等一次 send_msg 的上传。
      const cacheKey = raw instanceof Uint8Array ? undefined : this.gifCacheKey(raw)
      if (cacheKey)
        gifPath = await convert.cachedGifPath(cacheKey)

      if (gifPath) {
        try {
          gifSize = (await this.fileIO.stat(gifPath)).size
        }
        catch (err) {
          this.logger.debug(err, `[gif] cache hit but stat failed: ${gifPath}`)
          gifPath = undefined
        }
        if (gifPath)
          this.logger.info(`[gif] cache hit (${gifSize} bytes, 0 download / 0 ffmpeg): ${gifPath}`)
      }

      if (!gifPath) {
        sourceBuffer = await this.loadAnimationSource(content)
        downloadMs = Date.now() - startedAt

        try {
          const probe = await fileTypeFromBuffer(sourceBuffer)
          if (probe?.mime)
            sourceMime = probe.mime
        }
        catch (err) {
          this.logger.debug(err, '[gif] source type detection failed, trusting declared mime')
        }

        if (sourceMime === 'image/gif') {
          // 已经是 gif 字节，没必要再过一遍 ffmpeg
          this.logger.debug('[gif] source is already image/gif, skipping ffmpeg')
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
            gifSize = (await this.fileIO.stat(gifPath)).size
          }
          catch (err) {
            this.logger.debug(err, `[gif] stat failed for ${gifPath}`)
          }
          if (gifSize === 0)
            gifBytes = new Uint8Array(await this.fileIO.readBytes(gifPath))
          if (gifBytes && gifBytes.length === 0)
            throw new Error(`video2gif produced empty output: ${gifPath}`)
          this.logger.info(
            `[gif] video2gif produced ${gifSize || gifBytes?.length || 0} bytes at ${gifPath} (download=${downloadMs}ms convert=${convertMs}ms)`,
          )
        }
      }

      // Prefer the file convert.video2gif already wrote into the shared NapCat
      // temp volume: NapCat infers the picture type from the file extension, and
      // a downloaded URL loses the ".gif" suffix, so QQ falls back to a still
      // JPEG. Publishing a URL is only the fallback.
      const sharedGif = typeof gifPath === 'string' && gifPath.endsWith('.gif') ? gifPath : undefined
      const gifFile = sharedGif ?? await this.ensureFilePath(gifBytes, '.gif')
      if (!gifFile)
        throw new Error('failed to publish converted gif')

      data.file = gifFile
      data.mimeType = 'image/gif'
      data.isGif = true
      this.logger.info(
        `[gif] animation -> gif ok (${sourceMime || 'unknown'}, ${gifSize || gifBytes?.length || 0} bytes, ${Date.now() - startedAt}ms): ${String(gifFile)}`,
      )
    }
    catch (err) {
      this.logger.warn(err, `[gif] animation -> gif failed, degrading (mime=${declaredMime || 'unknown'})`)
      await this.degradeAnimation(content, sourceBuffer)
    }
  }

  /** 动图转码失败时的降级链：内联视频 → 文本提示。两者都不许整条丢弃。 */
  private async degradeAnimation(content: MessageContent, sourceBuffer?: Uint8Array) {
    const data = (content.data ?? {}) as Record<string, any>
    const duration = data.duration
    const isSpoiler = data.isSpoiler

    try {
      let videoFile: string | undefined
      if (sourceBuffer && sourceBuffer.length > 0) {
        // 已经拿到的字节直接当 mp4 发，避免二次下载
        videoFile = await this.ensureFilePath(sourceBuffer, '.mp4')
      }
      else {
        videoFile = await this.ensureFilePath(
          await this.ensureBufferOrPath(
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
      this.logger.warn(`[gif] degraded to inline video: ${String(videoFile)}`)
      return
    }
    catch (err) {
      this.logger.warn(err, '[gif] degrade to inline video failed, falling back to text hint')
    }

    content.type = 'text'
    content.data = { text: '[图片发送失败]' }
  }

  async ensureBufferOrPath(
    content: ImageContent | VideoContent | AudioContent | FileContent,
    options?: { forceDownload?: boolean, prefer?: 'buffer' | 'path' | 'url', ext?: string, filename?: string, prefix?: string },
  ): Promise<Uint8Array | string | undefined> {
    const forceDownload = options?.forceDownload
    const prefer = options?.prefer || 'buffer'
    const media = resolveMediaFeature(this.mediaSource)
    this.logger.debug(`[ensureBufferOrPath] Start - content.type: ${content.type}, forceDownload: ${forceDownload}, prefer: ${prefer}`)
    this.logger.debug(`[ensureBufferOrPath] content.data keys: ${Object.keys(content.data).join(', ')}`)

    if (content.data.file) {
      this.logger.debug(`[ensureBufferOrPath] content.data.file type: ${typeof content.data.file}, isBuffer: ${content.data.file instanceof Uint8Array}`)

      if (content.data.file instanceof Uint8Array)
        return content.data.file
      if (typeof content.data.file === 'string') {
        if (!forceDownload && !/^https?:\/\//.test(content.data.file)) {
          try {
            this.logger.debug(`Processing media:\n${JSON.stringify(content, null, 2)}`)
            await this.fileIO.access(content.data.file)
            this.logger.debug(`Media file exists locally: ${content.data.file}`)
            return content.data.file
          }
          catch {
            this.logger.debug(`Local media file not found or accessible, falling back to download: ${content.data.file}`)
          }
        }
        this.logger.debug(`[ensureBufferOrPath] Attempting URL download from: ${content.data.file}`)
        try {
          const result = media
            ? await media.downloadMedia(content.data.file)
            : new Uint8Array(await (await fetch(content.data.file)).arrayBuffer())
          this.logger.debug(`[ensureBufferOrPath] URL download result: ${result ? `buffer(${result.length})` : 'undefined'}`)
          return result
        }
        catch (e) {
          this.logger.warn(e, 'Failed to download media by url')
        }
      }
      this.logger.debug(`[ensureBufferOrPath] Attempting TG object download. file object keys: ${Object.keys(content.data.file).join(', ')}`)
      try {
        const mediaObj = content.data.file as any
        this.logger.debug(`[ensureBufferOrPath] TG Media object structure: ${JSON.stringify(mediaObj, null, 2).substring(0, 500)}`)

        if (prefer === 'buffer') {
          const buffer = await this.instance.tgBot.downloadMedia(mediaObj)
          this.logger.debug(`Downloaded media buffer size: ${buffer?.length}`)

          if (!buffer || buffer.length === 0) {
            this.logger.warn('Downloaded buffer is empty, treating as failure')
            return undefined
          }
          return buffer as Uint8Array
        }

        const urlOrPath = await this.instance.tgBot.downloadMediaToTempFile(mediaObj, {
          prefix: options?.prefix,
          filename: options?.filename,
          ext: options?.ext,
          returnType: prefer === 'path' ? 'path' : 'url',
        })
        this.logger.debug(`[ensureBufferOrPath] TG download to temp success: ${urlOrPath}`)
        return urlOrPath
      }
      catch (e) {
        this.logger.error(e, 'Failed to download media from TG object:')
        this.logger.error(`[ensureBufferOrPath] TG download error details: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    if (content.data.url && media) {
      this.logger.debug(`[ensureBufferOrPath] Attempting download from content.data.url: ${content.data.url}`)
      try {
        const result = await media.downloadMedia(content.data.url)
        this.logger.debug(`[ensureBufferOrPath] URL download from data.url result: ${result ? `buffer(${result.length})` : 'undefined'}`)
        return result
      }
      catch (e) {
        this.logger.error(e, '[ensureBufferOrPath] Failed to download from data.url:')
      }
    }
    this.logger.warn('[ensureBufferOrPath] All download attempts failed, returning undefined')
    return undefined
  }

  async ensureFilePath(file: Uint8Array | string | undefined, ext?: string, forceLocal?: boolean) {
    if (!file)
      return undefined
    if (file instanceof Uint8Array) {
      const filename = `${Date.now()}-${Math.random().toString(36).substring(7)}${ext || ''}`
      const tempDir = joinPath(env.DATA_DIR, 'temp')
      await this.fileIO.mkdir(tempDir, { recursive: true })
      const tempPath = joinPath(tempDir, filename)
      await this.fileIO.write(tempPath, file)

      if (!forceLocal) {
        if (env.INTERNAL_WEB_ENDPOINT) {
          return `${env.INTERNAL_WEB_ENDPOINT}/temp/${filename}`
        }
        if (env.WEB_ENDPOINT) {
          return `${env.WEB_ENDPOINT}/temp/${filename}`
        }
        return `http://napgram-dev:8080/temp/${filename}`
      }
      return tempPath
    }
    return file
  }

  async prepareAudioSource(audioContent: AudioContent, processedFile?: Uint8Array | string) {
    const media = resolveMediaFeature(this.mediaSource)
    let source: Uint8Array | string | undefined = processedFile

    if (!source && typeof audioContent.data.file === 'string') {
      let candidate = audioContent.data.file
      if (candidate.endsWith('.amr')) {
        const wavPath = `${candidate}.wav`
        try {
          await this.fileIO.access(wavPath)
          candidate = wavPath
        }
        catch {
        }
      }
      if (await this.waitFileStable(candidate)) {
        source = candidate
      }
    }

    if (!source && audioContent.data.url && media) {
      const buf = await media.downloadMedia(audioContent.data.url)
      const tempPath = await this.ensureFilePath(buf, '.amr', true)
      source = tempPath || buf
    }

    if (source) {
      let buffer: Uint8Array | undefined
      if (source instanceof Uint8Array) {
        buffer = source
      }
      else {
        try {
          buffer = new Uint8Array(await this.fileIO.readBytes(source))
        }
        catch {
          buffer = undefined
        }
      }
      if (buffer) {
        const ft = await fileTypeFromBuffer(buffer)
        if (!ft && audioContent.data.url && media) {
          const buf = await media.downloadMedia(audioContent.data.url)
          const tempPath = await this.ensureFilePath(buf, '.amr', true)
          source = tempPath || buf
        }
      }
    }

    if (!source) {
      source = await this.ensureBufferOrPath(audioContent, { forceDownload: true, prefer: 'path', prefix: 'tg-audio' })
    }
    return source
  }

  private async waitFileStable(filePath: string, attempts = 3, intervalMs = 150) {
    if (!filePath)
      return false
    let lastSize = -1
    for (let i = 0; i < attempts; i++) {
      try {
        const stat = await this.fileIO.stat(filePath)
        if (stat.size > 0 && stat.size === lastSize) {
          return true
        }
        lastSize = stat.size
      }
      catch {
      }
      await new Promise(r => setTimeout(r, intervalMs))
    }
    try {
      await this.fileIO.access(filePath)
      return true
    }
    catch {
      return false
    }
  }

  async convertAudioToOgg(source: Uint8Array | string): Promise<{ voicePath?: string, fallbackPath?: string }> {
    const tempDir = joinPath(env.DATA_DIR, 'temp')
    await this.fileIO.mkdir(tempDir, { recursive: true })

    let inputPath: string
    let inputBuffer: Uint8Array

    if (typeof source === 'string') {
      inputPath = source
      inputBuffer = new Uint8Array(await this.fileIO.readBytes(inputPath))
    }
    else {
      inputBuffer = source
      inputPath = joinPath(tempDir, `audio-${Date.now()}-${Math.random().toString(16).slice(2)}.amr`)
      await this.fileIO.write(inputPath, source)
    }

    const outputPath = joinPath(tempDir, `audio-${Date.now()}-${Math.random().toString(16).slice(2)}.ogg`)

    try {
      if (inputBuffer.length >= 10 && bytesToUtf8(inputBuffer.subarray(0, 10)).includes('SILK_V3')) {
        await silk.decode(inputBuffer, outputPath)
        return { voicePath: outputPath }
      }
    }
    catch (e) {
      this.logger.warn(e, 'SILK decode failed (pre-ffmpeg):')
    }

    const tryConvert = async (inPath: string) => {
      await runFfmpegGated([
        '-y',
        '-i',
        inPath,
        '-c:a',
        'libopus',
        '-b:a',
        '32k',
        '-ar',
        '48000',
        '-ac',
        '1',
        outputPath,
      ])
      return outputPath
    }

    try {
      return { voicePath: await tryConvert(inputPath) }
    }
    catch (firstErr) {
      this.logger.warn(firstErr, 'ffmpeg convert audio failed, try wav fallback or send raw')
      if (typeof source === 'string') {
        const wavPath = `${inputPath}.wav`
        try {
          await this.fileIO.access(wavPath)
          return { voicePath: await tryConvert(wavPath) }
        }
        catch {
        }
      }
      try {
        await silk.decode(inputBuffer, outputPath)
        return { voicePath: outputPath }
      }
      catch (silkErr) {
        this.logger.warn(silkErr, 'Silk decode fallback failed')
      }
      return { fallbackPath: inputPath }
    }
  }
}
