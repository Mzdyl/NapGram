import type { BunFileIO } from '@napgram/runtime-kit'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import {
  formatSweptBytes,
  isTempSweeperRunning,
  startTempSweeper,
  STICKER_CACHE_TTL_MS,
  sweepTempDirs,
  TEMP_SWEEP_BATCH_DELAY_MS,
  TEMP_SWEEP_BATCH_SIZE,
  TEMP_SWEEP_INITIAL_DELAY_MS,
  TEMP_SWEEP_INTERVAL_MS,
  TEMP_SWEEP_MAX_DELETED_PER_RUN,
  TEMP_SWEEP_TTL_MS,
} from '../tempSweeper.js'

/**
 * sweeper 的契约（`research/reports/cmp-media-detail.md` #19 的修法）：
 *   - 按 mtime 判龄，超过 TTL 的**普通文件**删除；
 *   - 新文件（以及 `.part-*` staging）一律保留；
 *   - 目录、读不到 mtime 的东西都不动；
 *   - 首跑**延后**（`initialDelayMs`，启动路径给 10s），之后按 interval 跑，`stop()` 之后不再跑；
 *   - 删除分批（`batchSize` / `batchDelayMs`）且有单次上限（`maxDeletedPerRun`）：绝不为了
 *     一次清干净把磁盘 IO 占满（线上实证：首次全量清理把 NapCat 就绪从 +3.4s 拖到 +16s）。
 */

const HOUR = 60 * 60 * 1000

interface FakeEntry {
  size: number
  mtimeMs: number
  isDirectory?: boolean
}

/** 内存文件系统：`readdir` / `stat` / `unlink` 的语义与真实 fs 一致。 */
function fakeFileIO(initial: Record<string, FakeEntry>) {
  const entries = new Map<string, FakeEntry>(Object.entries(initial))
  const unlinked: string[] = []
  const io = {
    entries,
    unlinked,
    readdir: async (dir: string) => {
      const prefix = `${dir.replace(/\/$/, '')}/`
      const names = new Set<string>()
      for (const key of entries.keys()) {
        if (!key.startsWith(prefix))
          continue
        const rest = key.slice(prefix.length)
        if (rest.includes('/'))
          continue
        names.add(rest)
      }
      if (!names.size)
        throw new Error(`ENOENT ${dir}`)
      return [...names]
    },
    stat: async (path: string) => {
      const entry = entries.get(path)
      if (!entry)
        throw new Error(`ENOENT ${path}`)
      return {
        size: entry.size,
        mtime: new Date(entry.mtimeMs),
        mode: 0,
        isDirectory: () => entry.isDirectory === true,
        isFile: () => entry.isDirectory !== true,
      }
    },
    unlink: async (path: string) => {
      if (!entries.has(path))
        throw new Error(`ENOENT ${path}`)
      entries.delete(path)
      unlinked.push(path)
    },
    remove: async (path: string) => {
      entries.delete(path)
      unlinked.push(path)
    },
  }
  return io as typeof io & BunFileIO
}

const quietLogger = () => ({ debug: mock(), info: mock(), warn: mock(), error: mock() })

describe('sweepTempDirs（按 mtime 的 TTL 清理）', () => {
  it('默认 TTL 是 6 小时、默认频率是 1 小时、表情缓存 TTL 是 14 天', () => {
    expect(TEMP_SWEEP_TTL_MS).toBe(6 * HOUR)
    expect(TEMP_SWEEP_INTERVAL_MS).toBe(HOUR)
    expect(STICKER_CACHE_TTL_MS).toBe(14 * 24 * HOUR)
  })

  it('qq-gif-* / qq-sticker-* 成品缓存保留 14 天，普通临时文件仍按 6 小时清理', async () => {
    const now = Date.now()
    const io = fakeFileIO({
      '/cache/qq-gif-abc.mp4': { size: 6000, mtimeMs: now - 3 * 24 * HOUR },
      '/cache/qq-sticker-def.webp': { size: 2000, mtimeMs: now - 13 * 24 * HOUR },
      '/cache/qq-gif-expired.mp4': { size: 5000, mtimeMs: now - 15 * 24 * HOUR },
      '/cache/qq-sticker-stale.webp.part-123': { size: 100, mtimeMs: now - 13 * HOUR },
      '/cache/tmp-other.bin': { size: 4096, mtimeMs: now - 7 * HOUR },
    })

    const result = await sweepTempDirs({ dirs: ['/cache'], fileIO: io, now: () => now })

    expect(io.entries.has('/cache/qq-gif-abc.mp4')).toBe(true)
    expect(io.entries.has('/cache/qq-sticker-def.webp')).toBe(true)
    expect(io.entries.has('/cache/qq-gif-expired.mp4')).toBe(false)
    expect(io.entries.has('/cache/qq-sticker-stale.webp.part-123')).toBe(false)
    expect(io.entries.has('/cache/tmp-other.bin')).toBe(false)
    expect(result.stickerKept).toBe(2)
    expect(result.deleted).toBe(3)
  })

  it('① 超过 TTL 的老文件被删掉，删除字节数计入结果', async () => {
    const now = Date.now()
    const io = fakeFileIO({
      '/cache/old.gif': { size: 2048, mtimeMs: now - 7 * HOUR },
    })

    const result = await sweepTempDirs({ dirs: ['/cache'], fileIO: io, now: () => now })

    expect(io.entries.has('/cache/old.gif')).toBe(false)
    expect(result.deleted).toBe(1)
    expect(result.bytes).toBe(2048)
    expect(result.scanned).toBe(1)
    expect(result.failed).toBe(0)
  })

  it('② TTL 内的新文件保留（缓存刚写下来的不能被清）', async () => {
    const now = Date.now()
    const io = fakeFileIO({
      '/cache/fresh.gif': { size: 10, mtimeMs: now - 60_000 },
    })

    const result = await sweepTempDirs({ dirs: ['/cache'], fileIO: io, now: () => now })

    expect(io.entries.has('/cache/fresh.gif')).toBe(true)
    expect(result.deleted).toBe(0)
    expect(result.bytes).toBe(0)
  })

  it('③ `.part-*` staging 不删（哪怕是老文件），普通老文件照删', async () => {
    const now = Date.now()
    const io = fakeFileIO({
      '/cache/tg-gif-1.gif': { size: 100, mtimeMs: now - 8 * HOUR },
      '/cache/tg-gif-2.gif.part-abcdef': { size: 50, mtimeMs: now - 7 * HOUR },
    })

    const result = await sweepTempDirs({ dirs: ['/cache'], fileIO: io, now: () => now })

    expect(io.entries.has('/cache/tg-gif-2.gif.part-abcdef')).toBe(true)
    expect(io.entries.has('/cache/tg-gif-1.gif')).toBe(false)
    expect(result.deleted).toBe(1)
    expect(result.stagingKept).toBe(1)
  })

  it('④ 早已死掉的 `.part-*`（超过 2×TTL）才回收', async () => {
    const now = Date.now()
    const io = fakeFileIO({
      '/cache/x.mp4.part-dead': { size: 7, mtimeMs: now - 13 * HOUR },
    })

    const result = await sweepTempDirs({ dirs: ['/cache'], fileIO: io, now: () => now })

    expect(io.entries.has('/cache/x.mp4.part-dead')).toBe(false)
    expect(result.deleted).toBe(1)
  })

  it('目录与读不到 mtime 的条目不动，读不了的目录不抛错', async () => {
    const now = Date.now()
    const io = fakeFileIO({
      '/cache/sub': { size: 0, mtimeMs: now - 30 * HOUR, isDirectory: true },
    })

    const result = await sweepTempDirs({
      dirs: ['/cache', '/missing', undefined, '', '/'],
      fileIO: io,
      now: () => now,
    })

    expect(io.entries.has('/cache/sub')).toBe(true)
    expect(result.deleted).toBe(0)
    // 空项与根目录必须被过滤掉：`/` 永远不许扫
    expect(result.dirs).toEqual(['/cache', '/missing'])
  })

  it('删不掉的条目只计 failed，不影响其它文件', async () => {
    const now = Date.now()
    const io = fakeFileIO({
      '/cache/locked.bin': { size: 5, mtimeMs: now - 9 * HOUR },
      '/cache/ok.bin': { size: 6, mtimeMs: now - 9 * HOUR },
    })
    io.unlink = async (path: string) => {
      if (path === '/cache/locked.bin')
        throw new Error('EPERM')
      io.entries.delete(path)
    }
    io.remove = async () => {
      throw new Error('EPERM')
    }

    const result = await sweepTempDirs({ dirs: ['/cache'], fileIO: io, now: () => now })

    expect(result.failed).toBe(1)
    expect(result.deleted).toBe(1)
    expect(io.entries.has('/cache/locked.bin')).toBe(true)
  })

  it('formatSweptBytes 给日志用的可读体积', () => {
    expect(formatSweptBytes(0)).toBe('0B')
    expect(formatSweptBytes(512)).toBe('512B')
    expect(formatSweptBytes(2048)).toBe('2.0KB')
    expect(formatSweptBytes(5 * 1024 * 1024)).toBe('5.0MB')
  })
})

/** n 个早就过期的普通文件（默认名 `f0.bin`…）。 */
function staleFiles(count: number, now: number, size = 10): Record<string, FakeEntry> {
  const out: Record<string, FakeEntry> = {}
  for (let i = 0; i < count; i++)
    out[`/cache/f${i}.bin`] = { size, mtimeMs: now - 7 * HOUR }
  return out
}

describe('分批删除 + 单次上限（别一次占满磁盘 IO）', () => {
  it('默认参数：每批 200 个 / 之间 50ms / 单次最多 5000 个', () => {
    expect(TEMP_SWEEP_BATCH_SIZE).toBe(200)
    expect(TEMP_SWEEP_BATCH_DELAY_MS).toBe(50)
    expect(TEMP_SWEEP_MAX_DELETED_PER_RUN).toBe(5000)
    expect(TEMP_SWEEP_INITIAL_DELAY_MS).toBe(10 * 1000)
  })

  it('③ 每删满 batchSize 个就让出 batchDelayMs（最后一批不白等）', async () => {
    const now = Date.now()
    const io = fakeFileIO(staleFiles(5, now))
    const sleeps: number[] = []
    const deletedWhenSleeping: number[] = []

    const result = await sweepTempDirs({
      dirs: ['/cache'],
      fileIO: io,
      now: () => now,
      batchSize: 2,
      batchDelayMs: 50,
      sleep: async (ms) => {
        sleeps.push(ms)
        deletedWhenSleeping.push(io.unlinked.length)
      },
    })

    expect(result.deleted).toBe(5)
    // 5 个 / 每批 2 个 → 让出 2 次（删第 3 个、第 5 个之前），删完不收尾再等一次
    expect(sleeps).toEqual([50, 50])
    // 让出的时机：每次都已经正好删掉一批
    expect(deletedWhenSleeping).toEqual([2, 4])
    expect(io.entries.size).toBe(0)
  })

  it('batchSize / batchDelayMs / maxDeletedPerRun 非法时走默认值（不炸）', async () => {
    const now = Date.now()
    const io = fakeFileIO(staleFiles(3, now))
    const sleeps: number[] = []

    const result = await sweepTempDirs({
      dirs: ['/cache'],
      fileIO: io,
      now: () => now,
      batchSize: 0,
      batchDelayMs: -1,
      maxDeletedPerRun: Number.NaN,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })

    // 3 个文件撞不到默认的 200 / 5000，也就没有让出，但全部删掉
    expect(result.deleted).toBe(3)
    expect(result.truncated).toBe(false)
    expect(sleeps).toEqual([])
  })

  it('④ 单次最多删 maxDeletedPerRun 个：撞上限返回 truncated，剩下的留给下一轮', async () => {
    const now = Date.now()
    const io = fakeFileIO(staleFiles(10, now))
    const options = {
      dirs: ['/cache'],
      fileIO: io,
      now: () => now,
      maxDeletedPerRun: 4,
      sleep: async () => {},
    }

    const first = await sweepTempDirs(options)
    expect(first.deleted).toBe(4)
    expect(first.truncated).toBe(true)
    expect(first.scanned).toBe(4)
    expect(io.entries.size).toBe(6)

    const second = await sweepTempDirs(options)
    expect(second.deleted).toBe(4)
    expect(second.truncated).toBe(true)

    const third = await sweepTempDirs(options)
    expect(third.deleted).toBe(2)
    // 正好清完（没撞上限）就不算 truncated
    expect(third.truncated).toBe(false)
    expect(io.entries.size).toBe(0)
  })

  it('耗时进结果（日志那条 in Yms 的取值来源）', async () => {
    const base = Date.now()
    let calls = 0
    // 第 1 次调用取「现在」判龄，第 2 次调用取结束时的时间
    const clock = () => base + (calls++ === 0 ? 0 : 123)
    const io = fakeFileIO({ '/cache/old.gif': { size: 2048, mtimeMs: base - 7 * HOUR } })

    const result = await sweepTempDirs({ dirs: ['/cache'], fileIO: io, now: clock })

    expect(result.deleted).toBe(1)
    expect(result.elapsedMs).toBe(123)
  })
})

describe('startTempSweeper（首跑延后 + 定时跑）', () => {
  let handle: ReturnType<typeof startTempSweeper> | undefined

  afterEach(() => {
    handle?.stop()
    handle = undefined
  })

  it('默认（initialDelayMs=0）立刻跑一次，然后按 interval 继续跑；stop() 之后停下', async () => {
    const now = Date.now()
    const io = fakeFileIO({
      '/cache/old.gif': { size: 1, mtimeMs: now - 7 * HOUR },
    })
    const logger = quietLogger()

    handle = startTempSweeper({
      dirs: ['/cache'],
      fileIO: io,
      logger,
      intervalMs: 10,
      now: () => now,
    })

    expect(isTempSweeperRunning()).toBe(true)
    // 首跑是异步的：等它落地
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(io.entries.has('/cache/old.gif')).toBe(false)
    expect((logger.info as any).mock.calls.length).toBeGreaterThanOrEqual(1)

    // 定时那几次：再放一个老文件进去，等 interval 命中
    io.entries.set('/cache/old2.gif', { size: 2, mtimeMs: now - 8 * HOUR })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(io.entries.has('/cache/old2.gif')).toBe(false)

    handle.stop()
    handle = undefined
    expect(isTempSweeperRunning()).toBe(false)
  })

  it('① 启动路径（initialDelayMs>0）不在启动窗口里动手：延迟内一个文件都没碰', async () => {
    const now = Date.now()
    const io = fakeFileIO({
      '/cache/old.gif': { size: 1, mtimeMs: now - 7 * HOUR },
    })
    const logger = quietLogger()

    handle = startTempSweeper({
      dirs: ['/cache'],
      fileIO: io,
      logger,
      intervalMs: HOUR,
      initialDelayMs: 40,
      now: () => now,
      force: true,
    })

    expect(isTempSweeperRunning()).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 15))
    // 启动窗口里：文件还在、没有任何清理日志
    expect(io.entries.has('/cache/old.gif')).toBe(true)
    expect((logger.info as any).mock.calls.length).toBe(0)
    expect(io.unlinked).toEqual([])
    // 但首跑已经排上了（留在 debug 里，排查时能看见）
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('deferred'))
  })

  it('② 实例就绪、延迟到点后才跑，日志带耗时；stop() 之后不再跑', async () => {
    const now = Date.now()
    const io = fakeFileIO({
      '/cache/old.gif': { size: 1, mtimeMs: now - 7 * HOUR },
    })
    const logger = quietLogger()

    handle = startTempSweeper({
      dirs: ['/cache'],
      fileIO: io,
      logger,
      intervalMs: 10,
      initialDelayMs: 20,
      now: () => now,
      force: true,
    })

    await new Promise(resolve => setTimeout(resolve, 60))
    expect(io.entries.has('/cache/old.gif')).toBe(false)
    const messages = (logger.info as any).mock.calls.map((call: any[]) => String(call[0]))
    expect(messages.length).toBeGreaterThanOrEqual(1)
    // `[temp-sweeper] deleted N file(s) / X MB in Yms`
    expect(messages[0]).toMatch(/^\[temp-sweeper] deleted 1 file\(s\) \/ 1B in \d+ms \(/)

    handle.stop()
    handle = undefined
    expect(isTempSweeperRunning()).toBe(false)

    const callsAfterStop = (logger.info as any).mock.calls.length
    io.entries.set('/cache/old2.gif', { size: 2, mtimeMs: now - 8 * HOUR })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(io.entries.has('/cache/old2.gif')).toBe(true)
    expect((logger.info as any).mock.calls.length).toBe(callsAfterStop)
  })

  it('stop() 能取消还没到点的首跑（退出路径不留 sweep）', async () => {
    const now = Date.now()
    const io = fakeFileIO({
      '/cache/old.gif': { size: 1, mtimeMs: now - 7 * HOUR },
    })
    const logger = quietLogger()

    handle = startTempSweeper({
      dirs: ['/cache'],
      fileIO: io,
      logger,
      intervalMs: HOUR,
      initialDelayMs: 20,
      now: () => now,
      force: true,
    })
    handle.stop()
    handle = undefined

    await new Promise(resolve => setTimeout(resolve, 45))
    expect(io.entries.has('/cache/old.gif')).toBe(true)
    expect((logger.info as any).mock.calls.length).toBe(0)
  })

  it('重复 start 返回同一个 handle（一个进程只需要一个 sweeper）', () => {
    const now = Date.now()
    const io = fakeFileIO({})
    const base = { dirs: ['/cache'], fileIO: io, intervalMs: HOUR, runImmediately: false, now: () => now }

    handle = startTempSweeper({ ...base, force: true })
    const second = startTempSweeper(base)
    expect(second).toBe(handle)
  })
})
