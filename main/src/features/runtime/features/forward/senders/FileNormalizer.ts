import type { MessageContent } from '@napgram/message-kit'
import type { MediaFeatureSource } from './mediaSource.js'
import { concatBytes } from '../../../../../shared/utils/binary.js'
import { basename, joinPath, parsePath } from '../../../../../shared/utils/path.js'
import { convertWithFfmpeg } from '@napgram/media-kit'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { Transformer } from '@napi-rs/image'
import { fileTypeFromBuffer } from 'file-type'
import { getLogger } from '../../../capabilities/logging.js'
import { temp } from '../../../capabilities/temp.js'
import {
  fetchQqMedia,
  isQqMediaUrl,
  normalizeMediaUrl,
  QQ_MEDIA_DIRECT_TIMEOUT_MS,
} from '../../../../../shared/utils/qqMediaFetch.js'
import { napCatMediaPathCandidates } from '../../../../../shared/utils/napcatMedia.js'
import { resolveMediaFeature } from './mediaSource.js'
function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return Boolean(value && typeof (value as any)[Symbol.asyncIterator] === 'function')
}

export interface NormalizedFile {
  fileName: string
  data: Uint8Array
  fileMime?: string
}

/**
 * File normalization and handling utilities
 * Converts various file sources (Uint8Array, async iterable, URL, path) to normalized format
 */
export class FileNormalizer {
  private readonly logger = getLogger('FileNormalizer')

  constructor(private readonly mediaSource?: MediaFeatureSource, private readonly fileIO = runtimeFileIO) { }

  /**
   * HTTP(S) 下载兜底：MediaFeature 可能整个缺失或尚未注入（插件加载顺序）。
   * 缺失时直接 fetch，调用方自行 catch（与 normalizeInputFile 原有写法一致）。
   *
   * QQ 系 CDN（multimedia.nt.qq.com.cn / gchat.qpic.cn …）走 8s 直连并还原
   * `&amp;`：这些地址绕开 NapCat 才有意义，30s 慢通道只会把转发拖穿。
   */
  private async downloadHttp(url: string): Promise<Uint8Array> {
    const target = normalizeMediaUrl(url) ?? url
    const media = resolveMediaFeature(this.mediaSource)
    if (media && !isQqMediaUrl(target))
      return await media.downloadMedia(target)
    return await fetchQqMedia(target, {
      timeoutMs: QQ_MEDIA_DIRECT_TIMEOUT_MS,
      logger: this.logger as any,
      label: 'FileNormalizer',
    })
  }

  /**
   * Normalize input file from various sources to Uint8Array with metadata
   */
  async normalizeInputFile(src: any, fallbackName: string): Promise<NormalizedFile | undefined> {
    if (!src)
      return undefined

    let data: Uint8Array | undefined
    let fileName = basename(fallbackName || 'file') || 'file'
    let fileMime: string | undefined

    if ((src as any).data && (src as any).fileName) {
      fileName = basename((src as any).fileName || fileName)
      if ((src as any).data instanceof Uint8Array) {
        data = (src as any).data
      }
      else if (isAsyncIterable((src as any).data)) {
        data = await this.streamToBuffer((src as any).data as AsyncIterable<unknown>)
      }
    }
    else if (src instanceof Uint8Array) {
      data = src
    }
    else if (typeof src === 'string') {
      if (src.startsWith('/')) {
        ({ data, fileName } = await this.tryReadLocalWithFallback(src, fileName) || { data, fileName })
        if (!data)
          return undefined
      }
      else if (/^https?:\/\//.test(src)) {
        try {
          // MediaFeature is injected as a snapshot when the forward feature is
          // built; depending on plugin load order it can be missing, which used
          // to make every remote image fail with "Image source not available".
          data = await this.downloadHttp(src)
        }
        catch (err) {
          this.logger.warn(err, `Failed to download media from url (8s budget): ${src}`)
          return undefined
        }
      }
    }
    else if (isAsyncIterable(src)) {
      data = await this.streamToBuffer(src)
    }

    if (!data)
      return undefined

    try {
      const type = await fileTypeFromBuffer(data)
      if (type?.ext) {
        const base = parsePath(fileName).name || 'file'
        fileName = `${base}.${type.ext}`
      }
      fileMime = type?.mime
    }
    catch (err) {
      this.logger.debug(err, 'File type detection failed:')
    }

    return { fileName, data, fileMime }
  }

  /**
   * Handle local files and mtcute Media objects
   * Converts to Uint8Array if needed
   */
  async handleLocalOrMtcuteMedia(fileSrc: any, defaultExt: string, tgBotDownloader?: (media: any) => Promise<Uint8Array>) {
    if (typeof fileSrc === 'string' && fileSrc.startsWith('/')) {
      try {
        fileSrc = new Uint8Array(await this.fileIO.readBytes(fileSrc))
      }
      catch (e) {
        this.logger.warn(e, 'Failed to read local image file, keeping as path:')
      }
    }

    if (fileSrc && typeof fileSrc === 'object' && 'type' in fileSrc && !(fileSrc instanceof Uint8Array) && !isAsyncIterable(fileSrc)) {
      if (!tgBotDownloader) {
        this.logger.warn('Cannot download mtcute Media object: downloader not provided')
        return undefined
      }
      try {
        this.logger.debug(`Detected mtcute Media object (type=${fileSrc.type}), downloading...`)
        const buffer = await tgBotDownloader(fileSrc)
        if (buffer && buffer.length > 0) {
          fileSrc = buffer as Uint8Array
          this.logger.debug(`Downloaded media buffer size: ${buffer.length}`)
        }
        else {
          this.logger.warn('Downloaded buffer is empty')
          fileSrc = undefined
        }
      }
      catch (e) {
        this.logger.warn(e, 'Failed to download mtcute Media object:')
        fileSrc = undefined
      }
    }

    if (isAsyncIterable(fileSrc)) {
      fileSrc = { fileName: `media.${defaultExt}`, data: fileSrc }
    }
    else if (fileSrc instanceof Uint8Array) {
      let ext = defaultExt
      // jpg / gif 这类「扩展名决定对端怎么解析」的图片值得多探一次 magic：
      // gif 字节被命名成 media.jpg，对端就按静态图处理（或直接失败）。
      if (defaultExt === 'jpg' || defaultExt === 'gif') {
        try {
          const type = await fileTypeFromBuffer(fileSrc)
          ext = type?.ext || defaultExt
          this.logger.debug(`Detected image type: ${ext}, mime: ${type?.mime}`)
        }
        catch (err) {
          this.logger.debug(err, 'File type detection failed, keeping default extension:')
        }
      }
      fileSrc = { fileName: `media.${ext}`, data: fileSrc }
    }

    return fileSrc
  }

  /**
   * Resolve media input from MessageContent using MediaFeature
   */
  async resolveMediaInput(content: MessageContent, tgBotDownloader?: (media: any) => Promise<Uint8Array>): Promise<any> {
    // MediaFeature 在这里解析一次：插件并发 attach 时构造期快照可能是 undefined，
    // 但真正转发这条消息时它早已就绪。
    const media = resolveMediaFeature(this.mediaSource)
    // 契约新增的 'animation'（TG 动图 / 已落地的 gif）尚未并入 MessageContentType 联合，
    // 先用 string 承接再判定，避免 TS 对「无重叠字面量比较」报错。
    const contentType: string = content.type
    const contentData = content.data ?? {}

    // file / animation 不依赖 MediaFeature（只有 processImage/processVideo/processAudio
    // 这些媒体加工能力才依赖它），所以放在媒体网关之前：MediaFeature 缺失时它们照样
    // 能走 URL fetch 兜底 / tgBotDownloader，而不是把裸对象丢给下游。
    if (contentType === 'file') {
      let fileSrc: any
      const fileId = contentData.fileId || contentData.file_id
      const fileName = contentData.filename || 'file'
      const originalLocal = contentData.file

      // 优先本地可读路径（已挂载 temp 卷 / nt_data 卷时可命中）
      if (contentData.file && typeof contentData.file === 'string' && contentData.file.startsWith('/')) {
        for (const candidate of napCatMediaPathCandidates(contentData.file)) {
          try {
            await this.fileIO.access(candidate)
            fileSrc = candidate
            break
          }
          catch {
            // ignore, fallback to url/file_id below
          }
        }
      }

      // 优先远程 URL（NapCat raw_message 中的真实链接）
      if (!fileSrc && contentData.url) {
        if (/^https?:\/\//.test(contentData.url)) {
          try {
            fileSrc = await this.downloadHttp(contentData.url)
          }
          catch (err) {
            this.logger.warn(err, `Failed to download file via url=${contentData.url}, try next fallback`)
          }
        }
        else {
          fileSrc = contentData.url // 可能是本地路径
        }
      }

      // 次选：NapCat file_id 直取（get_file）
      if (!fileSrc && fileId && media?.fetchFileById) {
        const fetched = await media.fetchFileById(fileId)
        if (fetched) {
          fileSrc = fetched.buffer || fetched.path || fetched.url
        }
        else {
          this.logger.warn(`fetchFileById returned empty for fileId=${fileId}`)
        }
      }

      // 退回：file 字段（可能是本地路径）
      if (!fileSrc && contentData.file) {
        fileSrc = contentData.file
      }

      // 文件段也可能只剩 NapCat 文件码（`file` 是 get_file 的 key，容器内路径读不到）：
      // 用文件码再问一次 NapCat，别再直接判「文件不可用」。
      if (
        typeof fileSrc === 'string'
        && fileSrc
        && !fileSrc.startsWith('/')
        && !/^https?:\/\//i.test(fileSrc)
        && media?.fetchFileById
      ) {
        const fetched = await media.fetchFileById(fileSrc)
        if (fetched)
          fileSrc = fetched.buffer || fetched.path || fetched.url || fileSrc
      }

      // 本地路径不可读时，再尝试 NapCat get_file/file_id 兜底
      if (typeof fileSrc === 'string' && fileSrc.startsWith('/') && fileId && media?.fetchFileById) {
        try {
          await this.fileIO.access(fileSrc)
        }
        catch {
          this.logger.warn(`Local file missing, try fetchFileById. path=${fileSrc}, fileId=${fileId}`)
          const fetched = await media.fetchFileById(fileId)
          if (fetched) {
            fileSrc = fetched.buffer || fetched.path || fetched.url || fileSrc
          }
          else {
            this.logger.warn(`fetchFileById returned empty for fileId=${fileId}`)
          }
        }
      }

      // 如果远程/兜底依然失败，保留原始本地路径作为最后尝试
      if (!fileSrc && originalLocal) {
        fileSrc = originalLocal
      }

      // 包装流
      if (isAsyncIterable(fileSrc)) {
        fileSrc = { fileName, data: fileSrc }
      }

      return fileSrc
    }

    if (contentType === 'animation') {
      // 动图按 gif 归一：mtcute 对象走 tgBotDownloader，http 源走 fetch 兜底。
      return this.handleLocalOrMtcuteMedia(contentData.file ?? contentData.url, 'gif', tgBotDownloader)
    }

    if (!media)
      return contentData.file || contentData.url

    let fileSrc: any

    if (content.type === 'image') {
      fileSrc = await media.processImage(content as any)
      fileSrc = await this.handleLocalOrMtcuteMedia(fileSrc, 'jpg', tgBotDownloader)
    }
    else if (content.type === 'video') {
      fileSrc = await media.processVideo(content as any)
      fileSrc = await this.handleLocalOrMtcuteMedia(fileSrc, 'mp4', tgBotDownloader)
    }
    else if (content.type === 'audio') {
      fileSrc = await media.processAudio(content as any)
      fileSrc = await this.handleLocalOrMtcuteMedia(fileSrc, 'amr', tgBotDownloader)
    }
    else {
      fileSrc = contentData.file || contentData.url
    }

    return fileSrc
  }

  /**
   * Check if media is GIF format
   */
  isGifMedia(file: NormalizedFile): boolean {
    return file.fileMime === 'image/gif' || file.fileName.toLowerCase().endsWith('.gif')
  }

  /**
   * Ensure Telegram photo compatibility (webp -> png)
   */
  async ensureTelegramPhotoCompatible(file: NormalizedFile): Promise<NormalizedFile> {
    const isWebp = file.fileMime === 'image/webp' || file.fileName.toLowerCase().endsWith('.webp')
    if (!isWebp) {
      return file
    }

    try {
      const image = new Transformer(file.data)
      const buffer = await image.png()
      const base = parsePath(file.fileName).name || 'image'
      return {
        fileName: `${base}.png`,
        data: buffer,
        fileMime: 'image/png',
      }
    }
    catch (err) {
      this.logger.debug(err, 'Native WebP conversion failed, try ffmpeg:')
    }

    const base = parsePath(file.fileName).name || 'image'
    const input = await temp.createTempFile({ postfix: '.webp' })
    const output = await temp.createTempFile({ postfix: '.png' })
    try {
      await this.fileIO.write(input.path, file.data)
      await convertWithFfmpeg(input.path, output.path, 'png')
      const buffer = new Uint8Array(await this.fileIO.readBytes(output.path))
      if (buffer.length > 0) {
        return {
          fileName: `${base}.png`,
          data: buffer,
          fileMime: 'image/png',
        }
      }
    }
    catch (err) {
      this.logger.warn(err, 'ffmpeg webp convert failed, keep original:')
    }
    finally {
      await input.cleanup()
      await output.cleanup()
    }

    return file
  }

  /**
   * Convert stream to buffer
   */
  async streamToBuffer(stream: AsyncIterable<unknown>): Promise<Uint8Array> {
    const chunks: Uint8Array[] = []
    for await (const chunk of stream) {
      chunks.push(chunk instanceof Uint8Array ? chunk : typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk as ArrayBuffer))
    }
    return concatBytes(...chunks)
  }

  /**
   * 尝试读取本地文件，如果不存在则根据常见 NapCat 临时文件命名（去除 .数字 / (数字) 后缀）和同目录模糊匹配读取
   */
  private async tryReadLocalWithFallback(src: string, fallbackName: string): Promise<{ data: Uint8Array, fileName: string } | undefined> {
    const candidates: string[] = []
    // NapCat 容器内的路径（`/app/.config/QQ/<nt_qq_*>/nt_data/...`）要能按
    // `NAPCAT_NT_DATA_MOUNT` 换前缀读：只读挂载 nt_data 时这里直接命中。
    candidates.push(...napCatMediaPathCandidates(src))

    const parsed = parsePath(src)
    const baseNoCount = parsed.name.replace(/\s*\(\d+\)$/, '').replace(/\.\d+$/, '')
    if (baseNoCount !== parsed.name) {
      candidates.push(joinPath(parsed.dir, `${baseNoCount}${parsed.ext}`))
      candidates.push(joinPath(parsed.dir, baseNoCount))
    }

    // 去除多余的 .数字 结尾
    const strippedDot = parsed.name.replace(/\.\d+$/, '')
    if (strippedDot !== parsed.name) {
      candidates.push(joinPath(parsed.dir, `${strippedDot}${parsed.ext}`))
    }

    // 尝试候选列表
    for (const p of candidates) {
      if (!p)
        continue
      try {
        const buf = new Uint8Array(await this.fileIO.readBytes(p))
        return { data: buf, fileName: basename(p) || fallbackName }
      }
      catch {
        // continue
      }
    }

    // 最后尝试同目录模糊匹配：找到前缀相同的文件
    try {
      const files = await this.fileIO.readdir(parsed.dir)
      const match = files.find((f: string) => f.startsWith(baseNoCount))
      if (match) {
        const full = joinPath(parsed.dir, match)
        const buf = new Uint8Array(await this.fileIO.readBytes(full))
        return { data: buf, fileName: basename(full) || fallbackName }
      }
    }
    catch (e) {
      this.logger.warn(e, `Local media not accessible: ${src}`)
    }

    this.logger.warn(`Local media not accessible after fallback: ${src}`)
    return undefined
  }
}
