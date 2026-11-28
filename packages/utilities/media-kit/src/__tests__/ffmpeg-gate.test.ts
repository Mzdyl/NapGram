import { beforeEach, describe, expect, it } from 'bun:test'
import {
  DEFAULT_FFMPEG_CONCURRENCY,
  getFfmpegConcurrencyLimit,
  getFfmpegGateStats,
  parseConcurrencyLimit,
  resetFfmpegGateForTests,
  runFfmpegGated,
  setFfmpegConcurrencyLimit,
  withFfmpegSlot,
} from '../encoding/ffmpeg-gate.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const startedAt = Date.now()
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs)
      throw new Error('waitFor timed out')
    await Bun.sleep(1)
  }
}

describe('ffmpeg 并发闸门', () => {
  beforeEach(() => {
    resetFfmpegGateForTests()
  })

  it('默认并发上限是 2', () => {
    expect(DEFAULT_FFMPEG_CONCURRENCY).toBe(2)
    expect(getFfmpegConcurrencyLimit()).toBe(2)
  })

  it('3 个任务同时进来时，最多只有 2 个在跑，第 3 个排队等槽位', async () => {
    const gates = [deferred(), deferred(), deferred()]
    const started: number[] = []
    let running = 0
    let peak = 0

    const runs = gates.map((gate, index) => withFfmpegSlot(async () => {
      started.push(index)
      running++
      peak = Math.max(peak, running)
      await gate.promise
      running--
      return index
    }))

    // 前两个立刻拿到槽位，第三个必须排队
    await waitFor(() => started.length === 2)
    expect(started).toEqual([0, 1])
    expect(getFfmpegGateStats()).toMatchObject({ limit: 2, active: 2, queued: 1, peak: 2 })

    // 放掉一个 → 队首（第 3 个）接手同一个槽位
    gates[0]!.resolve()
    await expect(runs[0]!).resolves.toBe(0)
    await waitFor(() => started.length === 3)
    expect(started).toEqual([0, 1, 2])
    expect(getFfmpegGateStats()).toMatchObject({ active: 2, queued: 0 })

    gates[1]!.resolve()
    gates[2]!.resolve()
    await Promise.all(runs)

    expect(peak).toBe(2)
    expect(getFfmpegGateStats()).toMatchObject({ active: 0, queued: 0, peak: 2 })
  })

  it('配额调到 1 时任务严格串行', async () => {
    setFfmpegConcurrencyLimit(1)
    const gates = [deferred(), deferred()]
    const started: number[] = []
    let running = 0
    let peak = 0

    const runs = gates.map((gate, index) => withFfmpegSlot(async () => {
      started.push(index)
      running++
      peak = Math.max(peak, running)
      await gate.promise
      running--
    }))

    await waitFor(() => started.length === 1)
    expect(started).toEqual([0])
    expect(getFfmpegGateStats()).toMatchObject({ limit: 1, active: 1, queued: 1 })

    gates[0]!.resolve()
    await runs[0]
    await waitFor(() => started.length === 2)
    gates[1]!.resolve()
    await runs[1]

    expect(peak).toBe(1)
  })

  it('任务抛错时照样归还槽位，不会把闸门锁死', async () => {
    await expect(withFfmpegSlot(async () => {
      throw new Error('ffmpeg exited 1')
    })).rejects.toThrow('ffmpeg exited 1')

    expect(getFfmpegGateStats()).toMatchObject({ active: 0, queued: 0 })
    await expect(withFfmpegSlot(async () => 'next task runs')).resolves.toBe('next task runs')
  })

  it('runFfmpegGated 透传 argv，并经过闸门', async () => {
    const calls: string[][] = []
    const result = await runFfmpegGated(['-y', '-i', 'in.gif', '-f', 'mp4', 'out.mp4'], {
      spawn: async (args) => {
        calls.push(args)
        return { command: ['ffmpeg', ...args], stdout: 'out', stderr: '', exitCode: 0 }
      },
    })

    expect(calls).toEqual([['-y', '-i', 'in.gif', '-f', 'mp4', 'out.mp4']])
    expect(result.stdout).toBe('out')
    expect(getFfmpegGateStats()).toMatchObject({ active: 0, queued: 0 })
  })

  it('parseConcurrencyLimit 归一化脏值', () => {
    expect(parseConcurrencyLimit(undefined)).toBe(2)
    expect(parseConcurrencyLimit('')).toBe(2)
    expect(parseConcurrencyLimit('abc')).toBe(2)
    expect(parseConcurrencyLimit('0')).toBe(2)
    expect(parseConcurrencyLimit('-3')).toBe(2)
    expect(parseConcurrencyLimit('2.9')).toBe(2)
    expect(parseConcurrencyLimit('4')).toBe(4)
    expect(parseConcurrencyLimit(99)).toBe(16)
  })
})
