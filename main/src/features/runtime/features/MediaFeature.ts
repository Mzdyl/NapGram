import type { AudioContent, ImageContent, VideoContent } from '@napgram/message-kit'
import type { IQQClient } from '@napgram/qq-client'
import type { MediaFeatureHost } from '../../../shared/media/types.js'
import type Telegram from '@napgram/telegram-client'
import { Transformer } from '@napi-rs/image'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { getLogger } from '../capabilities/logging.js'
import { temp } from '../capabilities/temp.js'
import {
  detectMediaType,
  downloadMediaBytes,
  fetchNapCatFileById,
  resolveQqMedia,
  writeTempBytes,
} from '../../../shared/media/index.js'

const logger = getLogger('MediaFeature')

/**
 * 媒体处理功能 —— **QQ → TG 方向的对外门面**。
 *
 * Phase 1（结构收敛）后的职责只剩三件：
 *   ① 把实例依赖（`qqClient` / `fileIO`）组装成底包要的形状；
 *   ② 把 `processImage|Video|Audio` 转给唯一入口 `resolveQqMedia`；
 *   ③ 保留历史公共方法签名（`downloadMedia` / `fetchFileById` / `compressImage` …），
 *      行为逐字不变 —— 旧调用点与测试都不用改。
 *
 * 取字节的实现已经全部搬到 `shared/media/**`（HTTP 直连 / 临时文件 / NapCat 取字节 /
 * 格式探测）。这里**不再**出现 `get_file` / `get_record` / `fetch(` / 超时预算，
 * 也就不可能再出现「两套实现、修一套漏一套」。
 *
 * 依赖方向：本文件不 import `runtime-types` / `domain/**` / `forward/**`。
 * 原本的构造参数是 `Instance`，而 `Instance` 又 import 回本文件，构成
 * `MediaFeature → runtime-types → domain/Instance → features/runtime(barrel) →
 * forward/ForwardFeature → forward/senders/mediaSource → MediaFeature` 的类型环。
 * 本文件一个字段都不用实例，于是收窄成 `MediaFeatureHost`（有 id 即可）。
 */
export class MediaFeature {
  constructor(
    private readonly instance: MediaFeatureHost,
    private readonly tgBot: Telegram,
    private readonly qqClient: IQQClient,
    private readonly fileIO = runtimeFileIO,
  ) {
    logger.info('MediaFeature ✓ 初始化完成')
  }

  /** NapCat 客户端（底包只做特性探测，不做窄类型）。 */
  private get client(): Record<string, any> {
    return this.qqClient as any
  }

  /**
   * 下载媒体文件（TG 侧临时文件 URL / 本地路径，30s 预算）。
   *
   * 实现在 `shared/media/download.ts`，与 `FileNormalizer` / `ForwardMediaPreparer`
   * 共用同一份；QQ 系 CDN 请走 `downloadMediaDirect`（8s + Referer 重试）。
   */
  async downloadMedia(url: string): Promise<Uint8Array> {
    return await downloadMediaBytes(url, { fileIO: this.fileIO, logger, label: 'MediaFeature' })
  }

  /**
   * 通过 NapCat file_id 获取文件（兜底：naplink get_file / download_file）。
   *
   * 铁律：`get_file` 在 NapCat 侧会走 `downloadRichMedia`，NTEvent 卡死时单次要
   * 33s、Naplink 还会重试 3 次（≈2 分钟）。底包里强制 8s 预算 + 只调用 1 次，
   * 超时就当失败交给调用方发占位，绝不让转发链路陪着卡。
   */
  async fetchFileById(fileId: string): Promise<{ buffer?: Uint8Array, url?: string, path?: string }> {
    return await fetchNapCatFileById(this.client, fileId, {
      fileIO: this.fileIO,
      logger,
      label: 'MediaFeature',
    })
  }

  /**
   * 处理图片（QQ → TG 唯一入口，见 `resolveQqMedia`）。
   */
  async processImage(content: ImageContent): Promise<Uint8Array | string> {
    return await this.resolveIncomingMedia(content as any, 'image')
  }

  /**
   * 处理视频（QQ → TG 唯一入口，见 `resolveQqMedia`）。
   */
  async processVideo(content: VideoContent): Promise<Uint8Array | string> {
    return await this.resolveIncomingMedia(content as any, 'video')
  }

  /**
   * 处理音频（QQ → TG 唯一入口，见 `resolveQqMedia`）。
   */
  async processAudio(content: AudioContent): Promise<Uint8Array | string> {
    return await this.resolveIncomingMedia(content as any, 'audio')
  }

  private async resolveIncomingMedia(
    content: { data?: Record<string, any> } & Record<string, any>,
    kind: 'image' | 'video' | 'audio',
  ): Promise<Uint8Array | string> {
    return await resolveQqMedia(content, kind, {
      client: this.client,
      fileIO: this.fileIO,
      logger,
      label: 'MediaFeature',
    })
  }

  /**
   * 创建临时文件
   */
  async createTempFileFromUint8Array(buffer: Uint8Array, extension: string = '.tmp') {
    return await writeTempBytes(buffer, extension, {
      createTempFile: temp.createTempFile,
      fileIO: this.fileIO,
    })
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
      const type = await detectMediaType(buffer)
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
