import type { BunFileIO } from '@napgram/runtime-kit'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import {
  formatSweptBytes,
  isTempSweeperRunning,
  startTempSweeper,
  sweepTempDirs,
  TEMP_SWEEP_INTERVAL_MS,
  TEMP_SWEEP_TTL_MS,
} from '../tempSweeper.js'

/**
 * sweeper 的契约（`research/reports/cmp-media-detail.md` #19 的修法）：
 *   - 按 mtime 判龄，超过 TTL 的**普通文件**删除；
 *   - 新文件（以及 `.part-*` staging）一律保留；
 *   - 目录、读不到 mtime 的东西都不动；
 *   - 启动时先跑一次，之后按 interval 跑，`stop()` 之后不再跑。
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
  it('默认 TTL 是 6 小时、默认频率是 1 小时', () => {
    expect(TEMP_SWEEP_TTL_MS).toBe(6 * HOUR)
    expect(TEMP_SWEEP_INTERVAL_MS).toBe(HOUR)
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

describe('startTempSweeper（启动跑一次 + 定时跑）', () => {
  let handle: ReturnType<typeof startTempSweeper> | undefined

  afterEach(() => {
    handle?.stop()
    handle = undefined
  })

  it('启动时立刻跑一次，然后按 interval 继续跑；stop() 之后停下', async () => {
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
    // 启动那次是异步的：等它落地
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

  it('重复 start 返回同一个 handle（一个进程只需要一个 sweeper）', () => {
    const now = Date.now()
    const io = fakeFileIO({})
    const base = { dirs: ['/cache'], fileIO: io, intervalMs: HOUR, runImmediately: false, now: () => now }

    handle = startTempSweeper({ ...base, force: true })
    const second = startTempSweeper(base)
    expect(second).toBe(handle)
  })
})
