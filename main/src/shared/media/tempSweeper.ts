import type { BunFileIO } from '@napgram/runtime-kit'
import type { MediaLogger } from './types.js'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { joinPath } from '../utils/path.js'

/**
 * 媒体临时文件的 TTL 清理器（按 mtime）。
 *
 * 背景（`research/reports/cmp-media-detail.md` #19）：两个方向都是「写一份带时间戳/随机的临时文件，
 * 交给对端读」，**全仓没有清理器**：
 *   - `converter.ts` 的 `saveUint8ArrayToTemp`：`DATA_DIR/temp` 与 NapCat 的 `temp` /
 *     `temp_napgram_share` 各落一份，名字里带 `Date.now()`+随机，永不重复也永不删除；
 *   - `publishMediaBytes`：`DATA_DIR/temp/<时间戳>-<随机><ext>`；
 *   - media-kit 的 `temp.createTempFile`：`DATA_DIR/temp/temp-<uuid>`（正常路径自己有 cleanup，
 *     但进程被 SIGKILL 时留下的那批没人收）；
 *   - `CACHE_DIR`：gif / 贴纸 png / 动图 mp4 产物，本来就只有「写」没有「淘汰」。
 * 结果是容器磁盘单调增长，直到写满（Q2TG 用 `tmp-promise` 的 `finally cleanup()` 管生命周期，
 * 我们这边什么都没有）。
 *
 * 设计约束（重要，别改成「顺手一起删」）：
 *   - **只按 mtime 判龄，只看普通文件**：目录（NapCat 的 `nt_data` 之类）一律跳过；
 *   - **`.part-*` 是 staged 半成品**（`cache.ts` 的 `store()`、`animation.ts` 的 mp4 缓存都是
 *     「先写 staging 再 rename」）：正在写的那份不能被删，所以给它 **2×TTL** 的宽限 ——
 *     新鲜的 `.part-*` 一律保留，只有明显已经死掉（进程崩在写一半）的才回收；
 *   - **单层扫描**，不递归：这几个目录都是平铺的，递归只会在 `nt_data` 里多删东西；
 *   - **缓存永远不是失败点**：任何一个目录/文件读不了、删不掉，只记日志并继续；
 *   - 不读进程 env：目录、TTL、fileIO、logger 全部由调用方注入（本目录的既有约定，
 *     见 `index.ts` 顶部那段依赖方向说明）。
 */

/** 默认 TTL：6 小时。比「一条消息的完整生命周期」长得多，正常转发不会被它打断。 */
export const TEMP_SWEEP_TTL_MS = 6 * 60 * 60 * 1000

/** 默认频率：每小时一次（启动时先跑一次）。 */
export const TEMP_SWEEP_INTERVAL_MS = 60 * 60 * 1000

/** staging 文件的标记：`<target>.part-<random>`（`cache.ts` 与 `animation.ts` 都用这个形状）。 */
const STAGING_MARKER = '.part-'

/** `.part-*` 的宽限倍数：还在写的那份必须留着，死掉的才回收。 */
const STAGING_GRACE_MULTIPLIER = 2

export interface TempSweepOptions {
  /** 要扫的目录；`undefined` / 空串会被过滤（env 缺项时不至于扫到 `/`）。 */
  dirs: Array<string | undefined | null>
  /** 超过这个年龄（毫秒）的普通文件删除。默认 6 小时。 */
  ttlMs?: number
  fileIO?: BunFileIO
  logger?: MediaLogger
  /** 时钟注入（测试用），默认 `Date.now`。 */
  now?: () => number
}

export interface TempSweepResult {
  /** 真正扫到的目录（去重、去掉空项之后）。 */
  dirs: string[]
  scanned: number
  deleted: number
  /** 删掉的文件总字节数。 */
  bytes: number
  /** 因为还在宽限期内而保留的 `.part-*` 数量。 */
  stagingKept: number
  /** 读/删失败的文件数。 */
  failed: number
}

const EMPTY_RESULT = (dirs: string[]): TempSweepResult => ({
  dirs,
  scanned: 0,
  deleted: 0,
  bytes: 0,
  stagingKept: 0,
  failed: 0,
})

function normalizeDirs(dirs: TempSweepOptions['dirs']): string[] {
  const seen = new Set<string>()
  for (const dir of dirs) {
    if (typeof dir !== 'string')
      continue
    const trimmed = dir.trim()
    if (!trimmed || trimmed === '/')
      continue
    seen.add(trimmed)
  }
  return [...seen]
}

/** `mtime` 在 mock / 不同实现里可能是 Date 也可能是毫秒数，两种都认。 */
function mtimeMs(stat: { mtime?: unknown }): number {
  const raw = stat?.mtime as unknown
  if (raw instanceof Date)
    return raw.getTime()
  if (typeof raw === 'number')
    return raw
  return Number.NaN
}

/**
 * 列目录下的**文件**名。优先 `readdirEntries`（自己带 isDirectory），
 * 没有就退回 `readdir` + `stat`（下面还会再判一次目录，两条路都安全）。
 */
async function listNames(fileIO: BunFileIO, dir: string): Promise<string[]> {
  const entries = (fileIO as Partial<BunFileIO>).readdirEntries
  if (typeof entries === 'function') {
    const list = await entries.call(fileIO, dir)
    return list.filter(entry => entry && !entry.isDirectory()).map(entry => entry.name)
  }
  return await fileIO.readdir(dir)
}

/** 删除一个文件：`unlink` 失败（Windows / 权限）再试 `remove({force})`，两条都失败才算 failed。 */
async function deleteFile(fileIO: BunFileIO, target: string): Promise<boolean> {
  try {
    await fileIO.unlink(target)
    return true
  }
  catch {
    try {
      await fileIO.remove(target, { force: true })
      return true
    }
    catch {
      return false
    }
  }
}

/** 人类可读的字节数，只用于日志。 */
export function formatSweptBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0)
    return '0B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${unit === 0 ? Math.round(value) : value.toFixed(1)}${units[unit]}`
}

/**
 * 扫一遍并删掉过期文件。**不抛错**：任何目录/文件出问题都只计数 + 记日志。
 */
export async function sweepTempDirs(options: TempSweepOptions): Promise<TempSweepResult> {
  const fileIO = options.fileIO ?? runtimeFileIO
  const ttlMs = options.ttlMs ?? TEMP_SWEEP_TTL_MS
  const stagingTtlMs = ttlMs * STAGING_GRACE_MULTIPLIER
  const now = (options.now ?? Date.now)()
  const dirs = normalizeDirs(options.dirs)
  const result = EMPTY_RESULT(dirs)

  for (const dir of dirs) {
    let names: string[]
    try {
      names = await listNames(fileIO, dir)
    }
    catch (err) {
      // 目录不存在是常态（NapCat 未挂载 / 生产环境的容器路径），debug 就够
      options.logger?.debug?.(err, `[temp-sweeper] skip ${dir} (unreadable)`)
      continue
    }

    for (const name of names) {
      const target = joinPath(dir, name)
      let stat: { size?: number, mtime?: unknown, isDirectory?: () => boolean }
      try {
        stat = await fileIO.stat(target)
      }
      catch {
        result.failed++
        continue
      }
      if (typeof stat.isDirectory === 'function' && stat.isDirectory())
        continue

      result.scanned++

      const age = now - mtimeMs(stat as { mtime?: unknown })
      // 读不到 mtime 就不删：宁可留下一个文件，也不能把刚写下的当过期清掉
      if (!Number.isFinite(age))
        continue

      const isStaging = name.includes(STAGING_MARKER)
      const limit = isStaging ? stagingTtlMs : ttlMs
      if (age <= limit) {
        if (isStaging)
          result.stagingKept++
        continue
      }

      if (!await deleteFile(fileIO, target)) {
        result.failed++
        continue
      }
      result.deleted++
      result.bytes += stat.size ?? 0
    }
  }

  return result
}

export interface TempSweeperHandle {
  /** 立刻跑一次（手动触发 / 停机前收尾用）。 */
  run: () => Promise<TempSweepResult>
  stop: () => void
}

export interface StartTempSweeperOptions extends TempSweepOptions {
  /** 间隔，默认 1 小时。 */
  intervalMs?: number
  /** 是否在启动时立刻跑一次，默认 true。 */
  runImmediately?: boolean
  /** 忽略「已有一个 sweeper 在跑」的幂等保护（测试用）。 */
  force?: boolean
}

/** 幂等保护：一个进程只需要一个 sweeper，重复 start 返回同一个 handle。 */
let activeSweeper: TempSweeperHandle | undefined

export function isTempSweeperRunning(): boolean {
  return activeSweeper !== undefined
}

/**
 * 启动 sweeper：**先跑一次**，之后每 `intervalMs`（默认 1 小时）跑一次。
 *
 * `setInterval` 的定时器 `unref()` 掉：退出流程不能被它拖住（`bootstrap.shutdown` 里
 * 「只要还有一个残留 timer 就退不出去」那条注释就是教训）。清理本身是 fire-and-forget，
 * 任何异常都在内部吞掉，绝不影响主流程。
 */
export function startTempSweeper(options: StartTempSweeperOptions): TempSweeperHandle {
  if (activeSweeper && !options.force)
    return activeSweeper

  const { logger } = options
  const intervalMs = options.intervalMs ?? TEMP_SWEEP_INTERVAL_MS

  const run = async (): Promise<TempSweepResult> => {
    const result = await sweepTempDirs(options)
    logger?.info?.(
      `[temp-sweeper] deleted ${result.deleted} file(s) / ${formatSweptBytes(result.bytes)} `
      + `(scanned=${result.scanned}, staging kept=${result.stagingKept}, failed=${result.failed}, dirs=${result.dirs.length})`,
    )
    return result
  }

  const invoke = () => {
    void run().catch((err) => {
      logger?.warn?.(err, '[temp-sweeper] sweep failed')
    })
  }

  if (options.runImmediately !== false)
    invoke()

  const timer = setInterval(invoke, intervalMs)
  // 不 unref 的话，容器停止时这个 timer 会让事件循环一直有活干
  ;(timer as unknown as { unref?: () => void }).unref?.()

  const handle: TempSweeperHandle = {
    run,
    stop: () => {
      clearInterval(timer)
      if (activeSweeper === handle)
        activeSweeper = undefined
    },
  }

  activeSweeper = handle
  return handle
}
