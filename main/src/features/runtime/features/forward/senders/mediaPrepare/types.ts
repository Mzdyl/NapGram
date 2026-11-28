import type { BunFileIO } from '@napgram/runtime-kit'
import type { MessageContent } from '@napgram/message-kit'
import type { MediaCache } from '../../../../../../shared/media/cache.js'
import type { MediaLogger, TgMediaDownloader } from '../../../../../../shared/media/types.js'
import type { MediaFeatureSource } from '../mediaSource.js'

/**
 * `MediaPreparer` 拆出来的 prepare 流程与动图流程共用的依赖面。
 *
 * `io` 只暴露 `ForwardMediaPreparer` 的两个公开方法（`ensureBufferOrPath` /
 * `ensureFilePath`）：它们既是「TG 侧取字节」和「落盘发布」的唯一入口，也是测试
 * 打桩的地方 —— 所以流程里必须**经过实例**调它们，而不是直接调底包函数。
 */
export interface MediaPrepareIo {
  ensureBufferOrPath: (
    content: any,
    options?: {
      forceDownload?: boolean
      prefer?: 'buffer' | 'path' | 'url'
      ext?: string
      filename?: string
      prefix?: string
    },
  ) => Promise<Uint8Array | string | undefined>
  ensureFilePath: (
    file: Uint8Array | string | undefined,
    ext?: string,
    forceLocal?: boolean,
    cacheKey?: string,
  ) => Promise<string | undefined>
}

export interface MediaPrepareDeps {
  io: MediaPrepareIo
  fileIO: BunFileIO
  logger: MediaLogger
  /** `instance.tgBot`：动图源是 mtcute 对象时只能由它下载。 */
  tgBot: TgMediaDownloader
  /** 取值函数或实例：core-media / core-forward 的 attach 是并发跑的。 */
  mediaSource?: MediaFeatureSource
  /** 整段失败时的占位文案来源（与改造前同一个 renderer）。 */
  contentRenderer: (content: MessageContent) => string
  /** `CACHE_DIR` 上的那份缓存（键规则见 `shared/media/cache.ts`）。 */
  gifCache: MediaCache
}
