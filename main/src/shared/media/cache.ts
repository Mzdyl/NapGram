import type { BunFileIO } from '@napgram/runtime-kit'
import type { MediaLogger } from './types.js'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { joinPath } from '../utils/path.js'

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
 * in-flight 与 `cachedConvert` 的**不冲突**：那边按「转换目标路径」合并 ffmpeg，
 * 这边按「落盘目标路径」合并写入，两者路径不同，谁也不占谁的键。转换仍然只由
 *       `convert.video2gif` 执行（它自己的去重照旧生效），这里只负责「查缓存 / 落盘」。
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
 * `store` 用一个模块级 in-flight 表按目标路径合并并发写入，但那张表只在 job **落地**
 * 时才清 —— `produce` 永不 resolve 时 job 永不落地，这个键就被永久锁死（后续同键请求
 * 全部挂在同一个卡死的 Promise 上，连带占住内存）。所以必须给 produce 一道超时护栏。
 */
const DEFAULT_PRODUCE_TIMEOUT_MS = 60_000

/** `produce()` 超时的哨兵：与「合法返回 undefined」区分开（返回 undefined 是正常语义）。 */
const PRODUCE_TIMED_OUT = Symbol('media-cache:produce-timeout')

/** 同一路径上正在进行的写入/发布：并发到达的第二个调用直接复用第一路的 Promise。 */
const inFlightWrites = new Map<string, Promise<string | undefined>>()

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
  const fileIO: BunFileIO = options.fileIO ?? runtimeFileIO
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

  /** `produce()` + 超时护栏。超时返回哨兵（不抛错：缓存永远不是失败点）。 */
  const produceWithTimeout = async (
    produce: () => Promise<Uint8Array | string | undefined>,
  ): Promise<Uint8Array | string | undefined | typeof PRODUCE_TIMED_OUT> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        produce(),
        new Promise<typeof PRODUCE_TIMED_OUT>((resolve) => {
          timer = setTimeout(() => resolve(PRODUCE_TIMED_OUT), produceTimeoutMs)
        }),
      ])
    }
    finally {
      if (timer !== undefined)
        clearTimeout(timer)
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
      const running = inFlightWrites.get(target)
      if (running)
        return await running

      const job = (async () => {
        // 先看命中：命中就不该再产生任何副作用（不下载、不转码、不读源）
        if (await has(target))
          return target

        const produced = await produceWithTimeout(produce)
        if (produced === PRODUCE_TIMED_OUT) {
          // `${target}.part-*` 是本次唯一可能留下的痕迹，但这里还没开始写，不需要清理。
          // 关键是别返回 staging / 别占住键：job 落地后 finally 会把 in-flight 记录删掉。
          logger?.warn?.(
            `[media-cache] produce() timed out after ${produceTimeoutMs}ms for ${target}, releasing the key`,
          )
          return undefined
        }
        const input = produced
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
      })()

      inFlightWrites.set(target, job)
      try {
        return await job
      }
      finally {
        // 无论成功、失败还是超时：这个键必须能被后续请求重新拿到（超时也不锁键）。
        inFlightWrites.delete(target)
      }
    },
  }
}
