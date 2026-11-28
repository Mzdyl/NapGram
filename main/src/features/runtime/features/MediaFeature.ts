import type { AudioContent, ImageContent, VideoContent } from '@napgram/message-kit'
import type { Instance, IQQClient, Telegram } from '../runtime-types.js'

import { Transformer } from '@napi-rs/image'
import { fileTypeFromBuffer } from 'file-type'
import { getLogger } from '../capabilities/logging.js'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { temp } from '../capabilities/temp.js'
import {
  describeMediaSource,
  errorMessage,
  fetchQqMedia,
  isQqMediaUrl,
  MediaFetchError,
  normalizeMediaUrl,
  QQ_MEDIA_DIRECT_TIMEOUT_MS,
  QQ_MEDIA_NAPCAT_TIMEOUT_MS,
  QQ_MEDIA_VIDEO_TIMEOUT_MS,
  resolveNapCatFileId,
  withTimeout,
} from '../../../shared/utils/qqMediaFetch.js'
import {
  bytesFromBase64,
  describeNapCatResponse,
  looksLikeStillImage,
  mediaFileCodeCandidates,
  napCatMediaPathCandidates,
  pickBase64FromResponse,
} from '../../../shared/utils/napcatMedia.js'

const logger = getLogger('MediaFeature')

/**
 * 媒体处理功能
 * Phase 3: 处理图片、视频、音频等媒体文件
 */
export class MediaFeature {
  constructor(
    private readonly instance: Instance,
    private readonly tgBot: Telegram,
    private readonly qqClient: IQQClient,
    private readonly fileIO = runtimeFileIO,
  ) {
    logger.info('MediaFeature ✓ 初始化完成')
  }

  /**
   * 下载媒体文件
   */
  async downloadMedia(url: string): Promise<Uint8Array> {
    try {
      logger.debug(`Downloading media from: ${url}`)

      // Handle local file paths
      if (url.startsWith('/')) {
        try {
          const stat = await this.fileIO.stat(url)
          if (stat.size === 0 && url.endsWith('.amr')) {
            const wavPath = `${url}.wav`
            try {
              const wavStat = await this.fileIO.stat(wavPath)
              if (wavStat.size > 0) {
                return new Uint8Array(await this.fileIO.readBytes(wavPath))
              }
            }
            catch {
              // ignore
            }
          }
          return new Uint8Array(await this.fileIO.readBytes(url))
        }
        catch (error) {
          logger.warn(`Local file not accessible: ${url}`, error)
          // Fallback to fetch if it's somehow a URL starting with / (unlikely but safe)
          // Actually, if it starts with /, fetch will fail. So just throw.
          throw error
        }
      }

      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 30000)

      try {
        const response = await fetch(url, {
          signal: controller.signal,
        })

        if (!response.ok) {
          throw new Error(`Download failed: ${response.status} ${response.statusText}`)
        }

        const arrayBuffer = await response.arrayBuffer()
        return new Uint8Array(arrayBuffer)
      }
      finally {
        clearTimeout(timeoutId)
      }
    }
    catch (error) {
      logger.error('Failed to download media:', error)
      throw error
    }
  }

  /**
   * 通过 NapCat file_id 获取文件（兜底：naplink get_file / download_file）。
   *
   * 铁律：`get_file` 在 NapCat 侧会走 `downloadRichMedia`，NTEvent 卡死时单次要
   * 33s、Naplink 还会重试 3 次（≈2 分钟）。这里强制 8s 预算 + 只调用 1 次，
   * 超时就当失败交给调用方发占位，绝不让转发链路陪着卡。
   */
  async fetchFileById(fileId: string): Promise<{ buffer?: Uint8Array, url?: string, path?: string }> {
    const normalizedId = fileId.replace(/^\//, '')
    const qq: any = this.qqClient as any
    try {
      let res: any = null
      if (typeof qq.getFile === 'function') {
        res = await withTimeout(
          Promise.resolve(qq.getFile(normalizedId, { timeoutMs: QQ_MEDIA_NAPCAT_TIMEOUT_MS, retries: 0 })),
          QQ_MEDIA_NAPCAT_TIMEOUT_MS,
          `get_file(${normalizedId})`,
        )
      }
      else if (typeof qq.callApi === 'function') {
        res = await withTimeout(
          Promise.resolve(qq.callApi('get_file', { file: normalizedId })).catch(() => null),
          QQ_MEDIA_NAPCAT_TIMEOUT_MS,
          `get_file(${normalizedId})`,
        )
      }

      if (res) {
        const fileUrl = res.url || res.file
        if (fileUrl) {
          // http 直链：优先直接下载；失败再尝试 download_file（要求传入 url，而不是 file_id）
          if (/^https?:\/\//.test(fileUrl)) {
            try {
              return { buffer: await this.downloadDirect(fileUrl), url: fileUrl }
            }
            catch (error) {
              const downloaded
                = typeof qq.downloadFile === 'function'
                  ? await qq.downloadFile(fileUrl, 3).catch(() => null)
                  : typeof qq.callApi === 'function'
                    ? await qq.callApi('download_file', { url: fileUrl, thread_count: 3 }).catch(() => null)
                    : null
              const local = downloaded?.file || downloaded?.path
              if (local && typeof local === 'string') {
                try {
                  return { buffer: new Uint8Array(await this.fileIO.readBytes(local)), path: local }
                }
                catch {
                  // ignore
                }
              }
              throw error
            }
          }

          // 本地路径
          if (typeof fileUrl === 'string' && fileUrl.startsWith('/')) {
            try {
              return { buffer: new Uint8Array(await this.fileIO.readBytes(fileUrl)), path: fileUrl }
            }
            catch {
              // fallthrough
            }
          }
        }

        if (res.data && res.data instanceof Uint8Array) {
          return { buffer: res.data }
        }
      }

      // 最后兜底：NapCat 流式下载（不依赖外部 URL 可达）
      if (typeof qq.downloadFileStreamToFile === 'function') {
        const streamed = await qq
          .downloadFileStreamToFile(normalizedId, { chunkSize: 64 * 1024 })
          .catch(() => null)
        const local = streamed?.path
        if (local && typeof local === 'string') {
          try {
            return { buffer: new Uint8Array(await this.fileIO.readBytes(local)), path: local }
          }
          catch {
            // ignore
          }
        }
      }
    }
    catch (err) {
      logger.warn(err, `Failed to fetch file by id=${fileId}`)
    }
    return {}
  }

  /**
   * 直连下载：QQ 系 CDN 走 8s 直连（403 补 Referer 再试一次），
   * 其它地址（TG 一侧的临时文件 URL）保持原来的 30s 慢通道。
   */
  private async downloadDirect(url: string): Promise<Uint8Array> {
    if (!isQqMediaUrl(url))
      return await this.downloadMedia(url)
    return await fetchQqMedia(url, {
      timeoutMs: QQ_MEDIA_DIRECT_TIMEOUT_MS,
      logger: logger as any,
      label: 'MediaFeature',
    })
  }

  /**
   * QQ → TG 的媒体取字节顺序（图片 / 视频 / 语音共用）：
   *   ① 段内公网直链 → fetch（8s），成功即完全绕过 NapCat
   *   ② NapCat 与 NapGram 共卷/挂载时可读的本地路径（容器内前缀会换成挂载点再试）
   *   ③ 语音 / 视频：按 NapCat 文件码要本体
   *      语音 `get_record`（带 `out_format=mp3`，NapCat 一定回 base64）
   *      视频 `get_file`（CDN 直链 / base64 / 容器内真实视频路径）
   *      图片 `get_file`（8s 超时、只试 1 次）
   *   ④ 放弃：抛 MediaFetchError，由上层发可见占位 + warn（绝不静默丢图）
   *
   * 为什么语音 / 视频要单独走 ③：NapCat 的语音段**只有**容器内 `.amr` 路径（没有直链），
   * 视频段在拿不到 CDN 时给的是 `nt_data/Video/<月>/Thumb/<hash>_0.png` —— 缩略图，
   * 不是视频本体。两者都必须拿段里的文件码回问 NapCat。
   */
  private async resolveIncomingMedia(
    content: { data?: Record<string, any> } & Record<string, any>,
    kind: 'image' | 'video' | 'audio',
  ): Promise<Uint8Array | string> {
    const data = (content.data ?? {}) as Record<string, any>
    const startedAt = Date.now()
    const failures: string[] = []

    if (data.file instanceof Uint8Array && data.file.length > 0)
      return data.file

    // 视频体积比图片大一个量级，直连预算放宽到 20s（图片/语音仍是 8s）
    const directTimeoutMs = kind === 'video' ? QQ_MEDIA_VIDEO_TIMEOUT_MS : QQ_MEDIA_DIRECT_TIMEOUT_MS

    // ① 段内公网直链（NapCat 容器内的 file 路径与本进程无关，直链才是通用解）
    const directUrl = normalizeMediaUrl(data.url) ?? normalizeMediaUrl(data.file) ?? normalizeMediaUrl(data.path)
    if (directUrl) {
      try {
        const buffer = await fetchQqMedia(directUrl, {
          timeoutMs: directTimeoutMs,
          logger: logger as any,
          label: kind,
        })
        return buffer
      }
      catch (error) {
        failures.push(`direct: ${errorMessage(error)}`)
        logger.warn(
          `[${kind}] direct download failed after ${Date.now() - startedAt}ms (${describeMediaSource(data)}), falling back to NapCat get_file`,
        )
      }
    }

    // NapCat 录音会生成 .amr 与 .amr.wav，优先用可读的 wav
    // （挂载兜底时 url 里是 NapCat 的容器内路径，也要一起试）
    if (kind === 'audio') {
      for (const candidate of [data.file, data.url]) {
        if (typeof candidate !== 'string' || !candidate.endsWith('.amr'))
          continue
        const wavPath = `${candidate}.wav`
        try {
          await this.fileIO.access(wavPath)
          return wavPath
        }
        catch {
          // try the next candidate
        }
      }
    }

    // ② 本地可读路径：先原样读，再按 `NAPCAT_NT_DATA_MOUNT` 换前缀读
    //    （NapCat 与 NapGram 共卷时命中；未挂载时这里必然失败，直接进 ③）
    for (const candidate of [data.file, data.url, data.path]) {
      if (typeof candidate !== 'string' || !candidate.startsWith('/'))
        continue
      const readable = await this.findReadableNapCatPath(candidate)
      if (readable)
        return readable
      failures.push(`local: ${candidate} unreadable (mount nt_data at NAPCAT_NT_DATA_MOUNT?)`)
    }

    // ③ 语音 / 视频：段里只有 NapCat 容器内的路径或缩略图，本体得回问 NapCat
    if (kind === 'audio' || kind === 'video') {
      const codes = mediaFileCodeCandidates(data, kind)
      if (codes.length === 0)
        failures.push('segment carries no NapCat file code')
      for (const code of codes) {
        const source = await this.fetchMediaByCode(kind, code, failures)
        if (source)
          return source
      }
    }
    else {
      // ③ NapCat get_file（8s、1 次）
      const fileId = resolveNapCatFileId(data)
      if (fileId && fileId !== directUrl) {
        const fetched = await this.fetchFileById(fileId)
        if (fetched.buffer && fetched.buffer.length > 0)
          return fetched.buffer
        if (fetched.path)
          return fetched.path
        if (fetched.url) {
          try {
            return await this.downloadDirect(fetched.url)
          }
          catch (error) {
            failures.push(`napcat-url: ${errorMessage(error)}`)
          }
        }
        failures.push(`napcat get_file(${fileId}): no usable source`)
      }
    }

    const elapsedMs = Date.now() - startedAt
    const target = directUrl ?? resolveNapCatFileId(data) ?? describeMediaSource(data)
    const reason = failures.join(' | ') || 'no source'
    logger.warn(
      `[${kind}] media source unavailable after ${elapsedMs}ms: ${target} (${reason})`,
    )
    // 真实原因必须一路带到 MediaFetchError 上：上层日志只会打这一行
    throw new MediaFetchError(`No ${kind} source available: ${target} (${reason})`, { url: target, elapsedMs })
  }

  /** 原路径 + 挂载点换前缀，第一个可读的就返回。 */
  private async findReadableNapCatPath(path: string): Promise<string | undefined> {
    for (const candidate of napCatMediaPathCandidates(path)) {
      try {
        await this.fileIO.access(candidate)
        return candidate
      }
      catch {
        // try next candidate
      }
    }
    return undefined
  }

  /**
   * 按 NapCat 文件码取语音 / 视频本体。
   *
   * 语音：`get_record(file, out_format='mp3')` —— NapCat 4.5.20 的 `GetRecord` 在有
   * `out_format` 时会 silk 解码 + ffmpeg 转码，并**无条件**把结果放进 `base64`
   * （不需要开 `enableLocalFile2Url`）。拿到 mp3 字节后由 AudioConverter 转 ogg/opus。
   * 视频：`get_file(file)` —— 返回 CDN 直链 / （开了 enableLocalFile2Url 时的）base64 /
   * 容器内真实视频路径（可配合 nt_data 只读挂载读出来）。**绝不把缩略图当本体**。
   */
  private async fetchMediaByCode(
    kind: 'audio' | 'video',
    code: string,
    failures: string[],
  ): Promise<Uint8Array | string | undefined> {
    const attempts = kind === 'audio'
      ? [
          { method: 'get_record', params: { file: code, out_format: 'mp3' }, label: `get_record(${code}, mp3)` },
          { method: 'get_record', params: { file: code }, label: `get_record(${code})` },
          { method: 'get_file', params: { file: code }, label: `get_file(${code})` },
        ]
      : [
          { method: 'get_file', params: { file: code }, label: `get_file(${code})` },
          { method: 'get_record', params: { file: code }, label: `get_record(${code})` },
        ]

    for (const attempt of attempts) {
      let response: any
      try {
        response = await this.callNapCatApi(attempt.method, attempt.params, attempt.label)
      }
      catch (error) {
        failures.push(`${attempt.label}: ${errorMessage(error)}`)
        continue
      }

      const source = await this.sourceFromNapCatResponse(response, kind, attempt.label, failures)
      if (source)
        return source
    }
    return undefined
  }

  /** 一次带 8s 预算的 NapCat 媒体调用；抛错保留 NapCat 的原始原因。 */
  private async callNapCatApi(method: string, params: Record<string, any>, label: string): Promise<any> {
    const qq: any = this.qqClient as any
    const budget = { timeoutMs: QQ_MEDIA_NAPCAT_TIMEOUT_MS, retries: 0 }

    if (typeof qq.callApiWithOptions === 'function')
      return await withTimeout(Promise.resolve(qq.callApiWithOptions(method, params, budget)), budget.timeoutMs, label)

    if (method === 'get_record' && typeof qq.getRecord === 'function')
      return await withTimeout(Promise.resolve(qq.getRecord(params.file, params.out_format, budget)), budget.timeoutMs, label)

    if (method === 'get_file' && typeof qq.getFile === 'function') {
      // get_file 在 NapCatAdapter 里会吞错返回 null，这里把「空响应」也变成一次失败记录
      const response = await withTimeout(Promise.resolve(qq.getFile(params.file, budget)), budget.timeoutMs, label)
      if (!response)
        throw new Error('get_file returned null')
      return response
    }

    if (typeof qq.callApi === 'function')
      return await withTimeout(Promise.resolve(qq.callApi(method, params)), budget.timeoutMs, label)

    throw new Error(`qq client has no ${method} channel`)
  }

  /** NapCat 回包 → 字节或可读路径；每种失败都往 failures 里留一句真实原因。 */
  private async sourceFromNapCatResponse(
    response: any,
    kind: 'audio' | 'video',
    label: string,
    failures: string[],
  ): Promise<Uint8Array | string | undefined> {
    // 有些封装会把回包再包一层 { status, retcode, data }
    const payload = (response && typeof response === 'object' && response.data && typeof response.data === 'object')
      ? response.data
      : response

    if (!payload || typeof payload !== 'object') {
      failures.push(`${label}: empty response`)
      return undefined
    }

    const base64 = pickBase64FromResponse(payload)
    if (base64) {
      const bytes = bytesFromBase64(base64)
      if (bytes && bytes.length > 0) {
        // 视频拿到的若是静帧（PNG/JPEG），那是缩略图不是本体，宁可报错也不发出去
        if (kind === 'video' && looksLikeStillImage(bytes)) {
          failures.push(`${label}: NapCat returned a still image (thumbnail), not the video body`)
        }
        else {
          logger.info(`[${kind}] ${label} → ${bytes.length} bytes (base64)`)
          return bytes
        }
      }
      else {
        failures.push(`${label}: undecodable base64 (${base64.length} chars)`)
      }
    }

    const httpUrl = normalizeMediaUrl(payload.url)
    if (httpUrl) {
      try {
        const buffer = await this.downloadDirect(httpUrl)
        logger.info(`[${kind}] ${label} → ${buffer.length} bytes (url ${httpUrl.slice(0, 80)})`)
        return buffer
      }
      catch (error) {
        failures.push(`${label} url: ${errorMessage(error)}`)
      }
    }

    for (const key of ['file', 'path', 'url'] as const) {
      const value = (payload as any)[key]
      if (typeof value !== 'string' || !value.startsWith('/'))
        continue
      // 缩略图目录/命名不进视频候选：`.../Thumb/xxx_0.png` 不是视频本体
      if (kind === 'video' && (/\/Thumb\//i.test(value) || /_\d+\.(?:png|jpe?g|webp)$/i.test(value))) {
        failures.push(`${label}: ${key}=${value} is a thumbnail, not the video body`)
        continue
      }
      const readable = await this.findReadableNapCatPath(value)
      if (readable) {
        logger.info(`[${kind}] ${label} → local ${readable}`)
        return readable
      }
      failures.push(
        `${label}: ${key}=${value} not readable from this container `
        + `(mount NapCat nt_data at NAPCAT_NT_DATA_MOUNT to use it)`,
      )
    }

    failures.push(`${label}: no base64/http/readable path in response (${describeNapCatResponse(payload)})`)
    return undefined
  }

  /**
   * 处理图片（直连优先，见 resolveIncomingMedia）
   */
  async processImage(content: ImageContent): Promise<Uint8Array | string> {
    return await this.resolveIncomingMedia(content as any, 'image')
  }

  /**
   * 处理视频（直连优先，见 resolveIncomingMedia）
   */
  async processVideo(content: VideoContent): Promise<Uint8Array | string> {
    return await this.resolveIncomingMedia(content as any, 'video')
  }

  /**
   * 处理音频（直连优先，见 resolveIncomingMedia）
   */
  async processAudio(content: AudioContent): Promise<Uint8Array | string> {
    return await this.resolveIncomingMedia(content as any, 'audio')
  }

  /**
   * 创建临时文件
   */
  async createTempFileFromUint8Array(buffer: Uint8Array, extension: string = '.tmp') {
    const tempFile = await temp.createTempFile({ postfix: extension })
    await this.fileIO.write(tempFile.path, buffer)
    return tempFile
  }

  /**
   * 获取媒体文件大小
   */
  getMediaSize(buffer: Uint8Array): number {
    return buffer.length
  }

  /**
   * 检查媒体大小是否超限
   */
  isMediaTooLarge(buffer: Uint8Array, maxSize: number = 20 * 1024 * 1024): boolean {
    return buffer.length > maxSize
  }

  /**
   * 压缩图片（如果需要）
   */
  async compressImage(buffer: Uint8Array, maxSize: number = 5 * 1024 * 1024): Promise<Uint8Array> {
    try {
      // 如果文件已经小于限制，直接返回
      if (buffer.length <= maxSize) {
        return buffer
      }

      logger.info(`Compressing image: ${buffer.length} bytes > ${maxSize} bytes`)

      // 使用 file-type 检测类型
      const type = await fileTypeFromBuffer(buffer)
      const mime = type?.mime || 'image/jpeg'

      // Native Transformer supports the formats that can be compressed here.
      if (!['image/jpeg', 'image/png', 'image/bmp', 'image/tiff', 'image/webp'].includes(mime)) {
        logger.warn(`Unsupported/Unnecessary image format for compression: ${mime}`)
        return buffer
      }

      const image = new Transformer(buffer)
      const metadata = image.metadataSync()

      // Limit the longest edge to 1920 while preserving the source ratio.
      let width = metadata.width
      let height = metadata.height
      const MAX_DIMENSION = 1920
      if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
        if (width > height) {
          height = Math.round(height * (MAX_DIMENSION / width))
          width = MAX_DIMENSION
        }
        else {
          width = Math.round(width * (MAX_DIMENSION / height))
          height = MAX_DIMENSION
        }
        logger.info(`Resizing image to ${width}x${height}`)
        image.resize(width, height)
      }

      const format: 'jpeg' | 'png' = mime === 'image/png' ? 'png' : 'jpeg'
      let quality = 80
      const encode = async () => format === 'jpeg' ? image.jpeg(quality) : image.png()
      let compressedUint8Array = await encode()

      // PNG has no lossy quality loop; JPEG quality is reduced until the target is met.
      if (format === 'jpeg') {
        while (compressedUint8Array.length > maxSize && quality > 20) {
          quality -= 20
          logger.debug(`Image still too large (${compressedUint8Array.length}), trying quality ${quality}`)
          compressedUint8Array = await encode()
        }
      }

      if (compressedUint8Array.length > maxSize) {
        logger.warn(`Failed to compress image below ${maxSize} bytes even at quality ${quality}. Current: ${compressedUint8Array.length}`)
      }

      logger.info(`Compression result: ${buffer.length} -> ${compressedUint8Array.length} bytes (Quality: ${quality}, Format: ${format})`)
      return compressedUint8Array
    }
    catch (error) {
      logger.error('Image compression failed:', error)
      // 压缩失败返回原图
      return buffer
    }
  }

  /**
   * 清理资源
   */
  destroy() {
    logger.info('MediaFeature destroyed')
  }
}
