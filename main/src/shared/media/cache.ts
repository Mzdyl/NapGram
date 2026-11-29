import type { BunFileIO, SingleFlight } from '@napgram/runtime-kit'
import type { MediaLogger } from './types.js'
import * as runtimeKit from '@napgram/runtime-kit'
import { basename, joinPath } from '../utils/path.js'

/**
 * 媒体缓存 —— 两条流水线共用的**唯一一份**实现（键规则 + 命中判断 + in-flight 合并）。
 *
 * 改造前是两套互不相干的「缓存」：
 *   - `convert.cachedGifPath(key)`：`CACHE_DIR/<key>.gif`，键在外面（`MediaPreparer.gifCacheKey`）
 *     按 TG 的稳定 fileId 拼，只有 gif 用得上；
 *   - 发布临时文件（`publishMediaBytes`）：`DATA_DIR/temp/<Date.now()>-<random><ext>`，
 *     根本没有键 —— 同一条媒体重投递一次就多写一份、URL 也不一样。
 *
 * 现在两处共用这里的键规则与存储实现，只是**目录不同**（这个差异不能抹平）：
 *   - gif 产物落在 `CACHE_DIR`：`convert.video2gif` 就是往那儿写的，NapCat 侧按路径读；
 *   - 发布产物落在 `DATA_DIR/temp`：要被 Web 静态目录以 `/temp/<文件名>` 提供。
 *
 * ## in-flight 只有一张表（这次合并的重点）
 *
 * 表在 `@napgram/runtime-kit` 的 `outputWriteFlight`，键是**最终落盘路径**。这里登记
 * 写入产物，`@napgram/media-kit` 的 `convert.cachedConvert` 登记转码产物 —— 两边是同一个
 * Map 实例。以前各有一张表（这边的 `inFlightWrites`、那边的 `inFlightConversions`），
 * 而**两者的键空间是同一个文件路径空间**，最典型的就是 `CACHE_DIR/tg-gif-<fileId>.gif`：
 * `MediaCache.pathFor('tg-gif-<fileId>', '.gif')` 与 `convert.video2gif('tg-gif-<fileId>')`
 * 算出来的是同一个文件。两张互不相识的表意味着两路可以同时对同一个文件跑生产
 * （ffmpeg 直写目标文件 → 互相截断，拿到半个 gif），或者一边已经写好、另一边还在转。
 *
 * ## CACHE_DIR 上的键空间（谁写哪个前缀，一目了然）
 *
 *   tg-gif-<fileId>.gif          `MediaPreparer.gifCache`（本文件）**与** `convert.video2gif`
 *                                （`mediaPrepare/animation.ts`）—— 同一路径，共用一张表
 *   qq-sticker-<id>.webp         `TelegramSender.stickerCache`（`createMediaBytesCache`）
 *   qq-gif-<id>.mp4              `@napgram/media-kit` 的 `encoding/animation.ts`（自己查自己写）
 *   tg-sticker-<fileId>.{gif,png}
 *   tgs-sticker-<ts>.gif          `@napgram/media-kit` 的 `convert.*`（键由 message-kit /
 *   video-sticker-<ts>.gif        web-interfaces 给，同一套 `<key><ext>` 落盘规则）
 *   avatar_<userId>.jpg
 *   tg-image-/tg-video-/…        `publishMediaBytes`，落在 `DATA_DIR/temp`（不同目录，不撞）
 *
 * 新增键一律带类别前缀；跨目录/跨前缀不需要合并，**跨前缀也不要指望「不会撞」** ——
 * 撞不撞由最终路径决定，不由前缀决定。
 */

/** 键里的 id 长度上限：文件名上限 255，留出 kind 前缀与扩展名的余量。 */
const MAX_ID_LENGTH = 120
/**
 * 会被拼进 `/temp/<文件名>` 的字符不能留：`/` 会变成目录，`?` `#` `%` 会让 URL 断掉。
 * TG 的 fileId 是数字/十六进制/base64url，正常情况下一个都不会命中 —— 所以老键仍然是
 * 老字符串（`tg-gif-<id>`），已经转过的 gif 继续命中。
 */
const UNSAFE_ID_CHARS = /[\\/?#%\s]/g

/**
 * `produce()` 的默认超时：60 秒。
 *
 * 共享表只在生产**落地**时才清表项 —— `produce` 永不 resolve 时这一路永不落地，键就被
 * 锁死（后续同键请求全部挂在同一个卡死的 Promise 上，连带占住内存）。所以落盘这一侧
 * 必须给生产一道超时护栏（表本身不设上限：转码跑几分钟是正常耗时，见 `outputWriteFlight`）。
 */
const DEFAULT_PRODUCE_TIMEOUT_MS = 60_000

/**
 * 取进程内唯一那张表。
 *
 * 用名字空间读而不是解构导入：单测里 `mock.module('@napgram/runtime-kit', …)` 常常只给
 * `runtimeFileIO`（`MediaFeature` / senders 那一批窄 mock），解构导入会在 import 期就拿到
 * undefined。取不到表时**退化为「不合并」**——宁可少合并，也不在这里悄悄长回第二张私有表。
 */
function outputFlight(): SingleFlight | undefined {
  const candidate = (runtimeKit as { outputWriteFlight?: SingleFlight }).outputWriteFlight
  return typeof candidate?.run === 'function' ? candidate : undefined
}

/** 超时按名字判断：mock 换掉模块时 `instanceof` 会拿到 undefined。 */
function isProduceTimeout(err: unknown): boolean {
  return (err as { name?: string } | undefined)?.name === 'SingleFlightTimeoutError'
}

/**
 * 统一键规则：`<kind>-<id>`。
 *
 * `kind` 就是产物类别（`tg-gif` / `tg-image` / `tg-video` / `tg-audio` / `tg-silk` / `tg-file`），
 * 同一条 TG 媒体在两个缓存里拿到的是同一个 id，只是前缀不同。
 */
export function mediaCacheKey(kind: string, id: string): string {
  const safeId = String(id).replace(UNSAFE_ID_CHARS, '_').slice(0, MAX_ID_LENGTH)
  return safeId ? `${kind}-${safeId}` : kind
}

/**
 * 从 TG 媒体对象上取稳定 id（`fileId` / `uniqueFileId` / `id` …）。
 *
 * mtcute 的 `Video` 上这些是 getter（算错会抛），所以「取 id」必须自己吞异常：
 * 拿不到稳定 id 就退化成一次性键（不缓存），绝不能让取键把整条动图送进降级链。
 */
export function tgMediaStableId(raw: any, logger?: MediaLogger, label = 'gif'): string | undefined {
  let stableId: unknown
  try {
    stableId = raw?.fileId ?? raw?.uniqueFileId ?? raw?.fileUniqueId ?? raw?.id ?? raw?.file?.id
  }
  catch (err) {
    logger?.debug?.(err, `[${label}] failed to read a stable file id, falling back to a one-shot cache key`)
    return undefined
  }
  return stableId !== undefined && stableId !== null && String(stableId).length > 0
    ? String(stableId)
    : undefined
}

/** `tgMediaStableId` + `mediaCacheKey`：拿不到稳定 id 时返回 undefined（= 不缓存）。 */
export function tgMediaCacheKey(
  kind: string,
  raw: any,
  logger?: MediaLogger,
  label?: string,
): string | undefined {
  if (!raw || typeof raw !== 'object')
    return undefined
  const id = tgMediaStableId(raw, logger, label)
  return id ? mediaCacheKey(kind, id) : undefined
}

/**
 * **QQ 方向**的稳定键。
 *
 * QQ→TG 的源不是 mtcute 媒体对象，而是 NapCat 给的一串，形状有三种：
 *   1. 纯文件名（表情包 / 本地缓存命中）：`elem.file` 就是 md5/uuid，本身就是内容身份 ——
 *      直接 `basename`（Q2TG 的 `convert.webp(elem.file, …)` 就是这么取键的）；
 *   2. 本地路径：`/app/.config/QQ/NapCat/temp/<name>` → 取 basename；
 *   3. URL：**不能取 basename**。QQ 的图片 URL 长这样
 *      `https://gchat.qpic.cn/gchatpic_new/0/0-0-<MD5>/0?term=2`
 *      （basename 恒为 `0`，所有图片会撞到同一个键 → 发错图）或者
 *      `https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=<id>&spec=0&rkey=<会过期>`
 *      （身份在 query 的 `fileid`，`rkey` 每次都不一样）。所以 URL 的身份取
 *      「host + pathname + fileid」，把 `term` / `rkey` 这类访问参数**摘掉**：
 *      同一张图重复转发拿到同一个键，不同图不会撞键。
 *
 * 传进来的如果是 mtcute 对象（TG→QQ 方向），退回 `tgMediaCacheKey` 的 fileId 规则；
 * 两边都拿不到稳定 id 就返回 undefined —— 调用方按「不缓存」处理，绝不让取键变成失败点。
 */
export function qqMediaCacheKey(
  kind: string,
  raw: unknown,
  logger?: MediaLogger,
  label?: string,
): string | undefined {
  if (typeof raw !== 'string')
    return tgMediaCacheKey(kind, raw, logger, label)

  const trimmed = raw.trim()
  if (!trimmed)
    return undefined

  if (!/^https?:\/\//i.test(trimmed)) {
    const name = basename(trimmed.split(/[?#]/, 1)[0] ?? '')
    return name ? mediaCacheKey(kind, name) : undefined
  }

  try {
    const url = new URL(trimmed)
    // `fileid` 是 QQ 下载链路的真实身份；`rkey` / `term` 是会过期或纯噪声的访问参数
    const fileId = url.searchParams.get('fileid') ?? url.searchParams.get('file_id') ?? ''
    const identity = `${url.host}${url.pathname}${fileId ? `_${fileId}` : ''}`
    const stable = identity.length > MAX_ID_LENGTH ? `${identity.slice(0, MAX_ID_LENGTH - 10)}_${shortHash(identity)}` : identity
    return mediaCacheKey(kind, stable)
  }
  catch (err) {
    logger?.debug?.(err, `[media-cache] cannot parse url as a cache id, not caching: ${trimmed}`)
    return undefined
  }
}

/** 超长身份的尾巴哈希（djb2，稳定性够用：只用来避免截断撞键，不做安全用途）。 */
function shortHash(value: string): string {
  let hash = 5381
  for (let i = 0; i < value.length; i++)
    hash = ((hash * 33) ^ value.charCodeAt(i)) >>> 0
  return hash.toString(36)
}

export interface MediaCache {
  readonly dir: string
  /** `dir/<key><ext>` —— 键怎么落成路径，只有这一处说了算。 */
  pathFor: (key: string, ext?: string) => string
  /** 命中就返回路径；不存在/读不了就当没有（缓存永远不是失败点）。 */
  lookup: (key: string, ext?: string) => Promise<string | undefined>
  /**
   * 按键落盘：命中直接返回；并发只跑一路；`produce` 给字节就写，给路径/URL 就原样返回。
   * 返回 undefined 表示没有可落盘的东西（与改动前的发布语义一致）——写入 / rename 失败、
   * 或 `produce` 超时（默认 60s）都算这一类：不抛错、不留 `.part-*`、也不把键钉死。
   */
  store: (key: string, ext: string | undefined, produce: () => Promise<Uint8Array | string | undefined>) => Promise<string | undefined>
}

export interface MediaCacheOptions {
  dir: string
  fileIO?: BunFileIO
  logger?: MediaLogger
  /** `produce()` 的超时（毫秒），默认 60 秒。超时按「没有可落盘的东西」处理并释放键。 */
  produceTimeoutMs?: number
}

export function createMediaCache(options: MediaCacheOptions): MediaCache {
  const fileIO: BunFileIO = options.fileIO ?? runtimeKit.runtimeFileIO
  const { dir, logger } = options
  const produceTimeoutMs = options.produceTimeoutMs ?? DEFAULT_PRODUCE_TIMEOUT_MS

  const pathFor = (key: string, ext?: string) => joinPath(dir, `${key}${ext ?? ''}`)

  /** 缓存永远不是失败点：exists 读不了就当未命中（不然一个 IO 抖动会变成转发失败）。 */
  const has = async (target: string): Promise<boolean> => {
    try {
      return await fileIO.exists(target)
    }
    catch (err) {
      logger?.debug?.(err, `[media-cache] exists() failed for ${target}, treating as a miss`)
      return false
    }
  }

  /**
   * 清掉 staging 半成品。清理本身失败只记日志：这时候真正的错误已经在往上走了，
   * 别让「删除失败」盖掉「写入失败」。
   */
  const discardStaging = async (staging: string): Promise<void> => {
    try {
      await fileIO.remove(staging, { force: true })
    }
    catch (err) {
      logger?.debug?.(err, `[media-cache] failed to remove the staged file ${staging}`)
    }
  }

  return {
    dir,
    pathFor,

    async lookup(key, ext) {
      const target = pathFor(key, ext)
      return await has(target) ? target : undefined
    },

    async store(key, ext, produce) {
      const target = pathFor(key, ext)

      /**
       * 这一路的完整工作：查命中 → 生产 → staging + rename。
       *
       * 命中/超时/写失败都按「没有可落盘的东西」返回 undefined（缓存永远不是失败点）。
       * 超时现在是共享表的责任（`timeoutMs`），它盖住整个 job：local 写盘也一并算在里面，
       * 但 60s 对一次本地 write+rename 是天文数字 —— 真正会挂住的只有 `produce`。
       */
      const job = async (): Promise<string | undefined> => {
        // 先看命中：命中就不该再产生任何副作用（不下载、不转码、不读源）
        if (await has(target))
          return target

        const input = await produce()
        if (!input)
          return undefined
        // 已经是本进程可读路径 / 可访问 URL：不复制、不落盘（与 publishMediaBytes 的旧语义一致）
        if (!(input instanceof Uint8Array))
          return input
        // 拿到「执行权」后再确认一次：上一路可能刚好在这一刻写完
        if (await has(target))
          return target

        await fileIO.mkdir(dir, { recursive: true })
        // 先写 staging 再 rename：否则进程在写入中途退出会留下一个「永远命中」的半个文件
        const staging = `${target}.part-${Math.random().toString(16).slice(2)}`

        try {
          await fileIO.write(staging, input)
        }
        catch (err) {
          // 写到一半失败会留下 `.part-*` 半成品：每发布一次漏一个文件，目录只涨不降。
          // 清掉再按「没有可落盘的东西」返回，绝不让残留留在缓存目录里。
          await discardStaging(staging)
          logger?.warn?.(err, `[media-cache] write failed for ${target}, discarded the staged file`)
          return undefined
        }

        try {
          await fileIO.rename(staging, target)
        }
        catch (err) {
          // 绝不能返回 staging：那是个 `.part-*` 临时名 —— 调用方会把它当缓存产物用
          // （Web 静态目录 / NapCat 侧按路径读都读不到），而且这个键永远不命中，
          // 每发布一次再多漏一个文件（正反馈）。清理后按失败处理。
          await discardStaging(staging)
          logger?.warn?.(err, `[media-cache] rename failed for ${target}, discarded the staged file`)
          return undefined
        }
        return target
      }

      const flight = outputFlight()
      // 只有「整个 runtime-kit 被测试 mock 掉」时才会没有表：退化为不合并，功能照旧
      if (!flight)
        return await job()

      try {
        return await flight.run(target, job, { timeoutMs: produceTimeoutMs })
      }
      catch (err) {
        // 超时只是这一路的终点：表项已由共享表删掉，键不锁死，后续同键请求能重新跑。
        if (!isProduceTimeout(err))
          throw err
        logger?.warn?.(
          `[media-cache] produce() timed out after ${produceTimeoutMs}ms for ${target}, releasing the key`,
        )
        return undefined
      }
    },
  }
}

/**
 * **字节级**缓存：与 `MediaCache` 同一个键规则、同一个目录、同一套 in-flight 合并，
 * 区别只在于调用方要的是字节而不是路径。
 *
 * 为什么需要它：有些产物最终是「写进对端消息体」的字节（TG 原生贴纸的 webp、
 * 动图转出来的 mp4），调用方拿到路径还得再读一遍；而 QQ→TG 这条链上真正贵的是
 * **编码**（`toTelegramStickerWebp` 的 sharp 解码 + 最多 6 次 webp 重编码、
 * `toTelegramAnimationMp4` 的 libx264），所以命中就该直接拿到字节、一次编码都不跑。
 */
export interface MediaBytesCache {
  readonly dir: string
  /** 命中就返回字节；不存在 / 读到空 / 读失败都当未命中（缓存永远不是失败点）。 */
  get: (key: string, ext?: string) => Promise<Uint8Array | undefined>
  /** 已经有字节时按键落盘（并发只写一路）。返回是否落盘成功。 */
  put: (key: string, ext: string | undefined, bytes: Uint8Array) => Promise<boolean>
}

export function createMediaBytesCache(options: MediaCacheOptions): MediaBytesCache {
  const cache = createMediaCache(options)
  const fileIO: BunFileIO = options.fileIO ?? runtimeKit.runtimeFileIO
  const { logger } = options

  /** 路径 → 字节。空文件当作未命中：那是一个写了一半的痕迹，不是可用的缓存。 */
  const readBytesOf = async (target: string): Promise<Uint8Array | undefined> => {
    try {
      const bytes = new Uint8Array(await fileIO.readBytes(target))
      return bytes.length > 0 ? bytes : undefined
    }
    catch (err) {
      logger?.debug?.(err, `[media-cache] failed to read ${target}, treating as a miss`)
      return undefined
    }
  }

  return {
    dir: cache.dir,

    async get(key, ext) {
      const target = await cache.lookup(key, ext)
      if (!target)
        return undefined
      return await readBytesOf(target)
    },

    async put(key, ext, bytes) {
      const target = await cache.store(key, ext, async () => bytes)
      return Boolean(target)
    },
  }
}
