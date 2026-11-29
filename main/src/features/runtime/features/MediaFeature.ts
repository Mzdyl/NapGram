import type { AudioContent, ImageContent, VideoContent } from '@napgram/message-kit'
import type { IQQClient } from '@napgram/qq-client'
import type { MediaFeatureHost } from '../../../shared/media/types.js'
import type Telegram from '@napgram/telegram-client'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { getLogger } from '../capabilities/logging.js'
import {
  downloadMediaBytes,
  fetchNapCatFileById,
  resolveQqMedia,
} from '../../../shared/media/index.js'

const logger = getLogger('MediaFeature')

/**
 * 媒体处理功能 —— **QQ → TG 方向的对外门面**。
 *
 * Phase 1（结构收敛）后的职责只剩三件：
 *   ① 把实例依赖（`qqClient` / `fileIO`）组装成底包要的形状；
 *   ② 把 `processImage|Video|Audio` 转给唯一入口 `resolveQqMedia`；
 *   ③ 保留历史公共方法签名（`downloadMedia` / `fetchFileById` / `getMediaSize` …），
 *      行为逐字不变 —— 旧调用点与测试都不用改。
 *
 * Phase 3 删掉了 `compressImage`（5MB/1920/q80）：全仓 0 处调用，只有测试在跑。
 * TG 服务端已对 photo 做过重压缩（最长边 2560、体积上限 10MB），QQ→TG 方向再解码
 * 重编码只会增加延迟；超 10MB 的图由 `TelegramSender` 的 photo 预检直接走 document。
 * `getMediaSize` / `isMediaTooLarge` 是纯本地判断，保留。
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
   * 清理资源
   */
  destroy() {
    logger.info('MediaFeature destroyed')
  }
}
