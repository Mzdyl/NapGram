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
   * 返回 undefined 表示没有可落盘的东西（与改动前的发布语义一致）。
   */
  store: (key: string, ext: string | undefined, produce: () => Promise<Uint8Array | string | undefined>) => Promise<string | undefined>
}

export interface MediaCacheOptions {
  dir: string
  fileIO?: BunFileIO
  logger?: MediaLogger
}

export function createMediaCache(options: MediaCacheOptions): MediaCache {
  const fileIO: BunFileIO = options.fileIO ?? runtimeFileIO
  const { dir, logger } = options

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
        await fileIO.write(staging, input)
        try {
          await fileIO.rename(staging, target)
        }
        catch (err) {
          logger?.warn?.(err, `[media-cache] rename failed for ${target}, keeping the staged file as is`)
          return staging
        }
        return target
      })()

      inFlightWrites.set(target, job)
      try {
        return await job
      }
      finally {
        inFlightWrites.delete(target)
      }
    },
  }
}
