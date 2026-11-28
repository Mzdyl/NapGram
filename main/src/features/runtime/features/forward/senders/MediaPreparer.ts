import type { AudioContent, FileContent, ImageContent, MessageContent, VideoContent } from '@napgram/message-kit'
import type { MediaCache } from '../../../../../shared/media/cache.js'
import type { TgMediaHost } from '../../../../../shared/media/types.js'
import type { MediaFeatureSource } from './mediaSource.js'
import type { MediaPrepareDeps } from './mediaPrepare/types.js'
import { publishMediaBytes, resolveTgMediaSource } from '../../../../../shared/media/index.js'
import { createMediaCache } from '../../../../../shared/media/cache.js'
import { env } from '../../../capabilities/env.js'
import { getLogger } from '../../../capabilities/logging.js'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { renderContent } from '../utils/render.js'
import { prepareMediaForQQ as runPrepareMediaForQQ } from './mediaPrepare/prepare.js'
import { resolveMediaFeature } from './mediaSource.js'

/**
 * TG → QQ 方向的媒体「准备」门面。
 *
 * 拆开后的三块职责各有归属，本文件只剩**入口与两个 IO 方法**：
 *   - 动图 → gif（含降级链）… `./mediaPrepare/animation.ts`
 *   - 通用 prepare 流程 ………… `./mediaPrepare/prepare.ts`
 *   - 语音（silk / ogg）………… `shared/media/audio.ts`（底包能力，不该留在 senders）
 *   - 缓存（键规则 / 命中 / in-flight）… `shared/media/cache.ts`（与 gif 缓存同一套）
 *
 * `ensureBufferOrPath` / `ensureFilePath` 留在这里，是因为它们既是「TG 侧取字节」和
 * 「落盘发布」的唯一出口，也是测试的打桩点 —— 流程必须经过实例调它们。
 */
export class ForwardMediaPreparer {
  private readonly logger = getLogger('ForwardFeature')
  private gifCacheInstance?: MediaCache

  constructor(
    // 只用到 instance.tgBot：收窄后本文件不再 import Instance，
    // 也就不用绕经 `runtime-types → domain/Instance → features/runtime(barrel) →
    // ForwardFeature → senders/MediaPreparer` 这个类型环。
    private readonly instance: TgMediaHost,
    private readonly mediaSource?: MediaFeatureSource,
    private readonly contentRenderer: (content: MessageContent) => string = renderContent,
    private readonly fileIO = runtimeFileIO,
  ) { }

  /** 动图缓存：目录 `CACHE_DIR`、键 `tg-gif-<fileId>`、产物 `<key>.gif`（与 `convert.video2gif` 同一落点）。 */
  private get gifCache(): MediaCache {
    return this.gifCacheInstance ??= createMediaCache({
      dir: env.CACHE_DIR,
      fileIO: this.fileIO,
      logger: this.logger as any,
    })
  }

  /**
   * 为 QQ 侧填充媒体字节或 URL，提升兼容性。
   *
   * `io` 每次调用时重新绑定一次（箭头函数在调用点解析实例方法），否则测试对
   * `ensureBufferOrPath` / `ensureFilePath` 的 `spyOn` 打不到流程内部。
   */
  async prepareMediaForQQ(msg: Parameters<typeof runPrepareMediaForQQ>[0]) {
    await runPrepareMediaForQQ(msg, this.deps())
  }

  private deps(): MediaPrepareDeps {
    return {
      io: {
        ensureBufferOrPath: (content, options) => this.ensureBufferOrPath(content, options),
        ensureFilePath: (file, ext, forceLocal, cacheKey) => this.ensureFilePath(file, ext, forceLocal, cacheKey),
      },
      fileIO: this.fileIO,
      logger: this.logger as any,
      tgBot: this.instance.tgBot,
      mediaSource: this.mediaSource,
      contentRenderer: this.contentRenderer,
      gifCache: this.gifCache,
    }
  }

  /**
   * TG → QQ 方向取字节的**唯一入口**转出。
   *
   * 实现在 `shared/media/tgSource.ts`（原样搬走的分支顺序与日志）。`slowChannel` 等于
   * 原来的 `Boolean(media)`：网关在不在决定 URL 下载走 30s 慢通道还是裸 fetch，
   * 这个差异必须保留 —— 少了它，插件加载顺序一变就会多出 22s 等待。
   */
  async ensureBufferOrPath(
    content: ImageContent | VideoContent | AudioContent | FileContent,
    options?: { forceDownload?: boolean, prefer?: 'buffer' | 'path' | 'url', ext?: string, filename?: string, prefix?: string },
  ): Promise<Uint8Array | string | undefined> {
    const media = resolveMediaFeature(this.mediaSource)
    return await resolveTgMediaSource(content as any, { ...options, slowChannel: Boolean(media) }, {
      tgBot: this.instance.tgBot,
      fileIO: this.fileIO,
      logger: this.logger as any,
      // 网关在时仍由它下载（`MediaFeature.downloadMedia` 本身就是底包那份实现）；
      // 网关不在时底包退回裸 fetch —— 与改造前逐字一致。
      download: media ? (url: string) => media.downloadMedia(url) : undefined,
    })
  }

  /**
   * 落盘到 `DATA_DIR/temp` 并（默认）返回 NapCat 可访问的 URL。
   *
   * 实现在 `shared/media/tempFile.ts` 的 `publishMediaBytes`；env 值仍从这里注入，
   * 底包本身不读进程 env。`cacheKey` 给出来时，同一份字节重复发布会复用同一个
   * 文件名/URL（键规则见 `shared/media/cache.ts`），不给则保持每次一个新时间戳名。
   */
  async ensureFilePath(
    file: Uint8Array | string | undefined,
    ext?: string,
    forceLocal?: boolean,
    cacheKey?: string,
  ) {
    return await publishMediaBytes(file, {
      ext,
      forceLocal,
      cacheKey,
      dataDir: env.DATA_DIR,
      internalWebEndpoint: env.INTERNAL_WEB_ENDPOINT,
      webEndpoint: env.WEB_ENDPOINT,
      fileIO: this.fileIO,
    })
  }
}
