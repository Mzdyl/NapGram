import type { BunFileIO } from '@napgram/runtime-kit'
import type { MediaFetchLogger } from '../utils/qqMediaFetch.js'

/**
 * 媒体底包（`shared/media`）的类型面。
 *
 * 这里**只放类型与纯约定**，不 import `features/**` / `domain/**`，也不 import
 * `capabilities/**`：底包必须比业务层低，否则又会绕回
 * `MediaFeature → runtime-types → Instance → features/runtime → forward/senders → MediaFeature`
 * 那个类型环。
 */

/** 媒体类别：决定直连预算（图片/语音 8s，视频 20s）与降级链。 */
export type MediaKind = 'image' | 'video' | 'audio'

/** 底包接受的 logger 形状（`getLogger()` 的返回值天然满足）。不在这里取 logger。 */
export interface MediaLogger extends MediaFetchLogger {
  info?: (...args: any[]) => void
  error?: (...args: any[]) => void
}

/** 底包所有 IO 函数的共同依赖：文件读写 + 日志，都由调用方注入。 */
export interface MediaIoDeps {
  /** 默认 `runtimeFileIO`。 */
  fileIO?: BunFileIO
  logger?: MediaLogger
  /** 只用于日志定位（'MediaFeature' / 'FileNormalizer' …），不参与业务判断。 */
  label?: string
}

/**
 * NapCat / IQQClient 的结构形状。
 *
 * 取字节走的是「有哪个方法用哪个」的特性探测（`callApiWithOptions` → `getRecord` /
 * `getFile` → `callApi`），不同 adapter 覆盖程度不同，所以这里不做窄类型。
 */
export type NapCatMediaClient = Record<string, any>

/** URL → 字节的下载器（线上是 `MediaFeature.downloadMedia`，即底包同一份实现）。 */
export interface MediaDownloader {
  (url: string): Promise<Uint8Array>
}

/** NapCat `get_file` 的可用产物：字节 / 直链 / 容器内路径，三者任一即可。 */
export interface NapCatFileResult {
  buffer?: Uint8Array
  url?: string
  path?: string
}

/** 一方向上的取字节结果：字节（优先）或本进程可读的路径。 */
export type MediaSource = Uint8Array | string

/**
 * `MediaFeature` 的结构接口 —— **senders 不再 import `MediaFeature` 这个类**。
 *
 * 只要它能下载 / 按 file_id 取 / 加工三类媒体就满足；`MediaFeature` 因为方法签名
 * 一致而天然实现它。这样 `forward/senders` 与 `features/MediaFeature` 之间只剩
 * 「一个接口」，没有类级别的相互引用。
 */
export interface MediaGateway {
  downloadMedia: (url: string) => Promise<Uint8Array>
  fetchFileById: (fileId: string) => Promise<NapCatFileResult>
  processImage: (content: any) => Promise<MediaSource>
  processVideo: (content: any) => Promise<MediaSource>
  processAudio: (content: any) => Promise<MediaSource>
}

/**
 * 网关的注入形态。
 *
 * `core-media` 与 `core-forward` 各自订阅 `instance-status`，事件总线是**并发**派发
 * 的，所以 core-forward 完全可能先于 `instance.mediaFeature = feature` 执行。构造期
 * 把 `instance.mediaFeature` 当快照传下去，依赖点就会永久拿到 undefined —— 因此只接受
 * 「取值函数」，在真正用到时再解析一次。
 */
export type MediaFeatureSource = MediaGateway | (() => MediaGateway | undefined)

/**
 * `MediaFeature` 构造参数里对实例的最小要求。
 *
 * 它当前**一个字段都不用**（取字节全靠 `qqClient` + `fileIO`），但历史上签名收的是
 * `Instance`，也是类型环的入口（`Instance` 又 import 回 `MediaFeature`）。收窄成
 * 「有 id 即可」后，`features → domain` 的那条 import 就没了。
 */
export interface MediaFeatureHost {
  readonly id?: number | string
}

/** TG 侧媒体下载器（`Telegram` 客户端的结构子集）。 */
export interface TgMediaDownloader {
  downloadMedia: (media: any) => Promise<Uint8Array>
  downloadMediaToTempFile: (media: any, options?: {
    prefix?: string
    filename?: string
    ext?: string
    returnType?: 'url' | 'path'
  }) => Promise<string>
}

/** TG→QQ 方向只需要 `tgBot`；收窄后 `ForwardMediaPreparer` 不再 import `Instance`。 */
export interface TgMediaHost {
  readonly tgBot: TgMediaDownloader
}

/** `ensureFilePath` 的落盘位置参数（由调用方从 env 注入，底包不读 env）。 */
export interface PublishMediaOptions {
  ext?: string
  forceLocal?: boolean
  /**
   * 统一缓存键（`shared/media/cache.ts` 的 `mediaCacheKey`）。
   *
   * 给出时同一份字节重复发布复用同一个文件名/URL；不给则保持历史行为
   * （每次一个新时间戳名 —— `render.ts` 等调用方依赖这一点，别改）。
   */
  cacheKey?: string
  /** `env.DATA_DIR` */
  dataDir: string
  /** `env.INTERNAL_WEB_ENDPOINT` */
  internalWebEndpoint?: string
  /** `env.WEB_ENDPOINT` */
  webEndpoint?: string
  fileIO?: BunFileIO
}

/** 临时文件创建器（`capabilities/temp` 的 `createTempFile`），注入以便测试替换。 */
export interface TempFileCreator {
  (options?: { postfix?: string, prefix?: string }): Promise<{ path: string, cleanup?: () => Promise<void> }>
}
