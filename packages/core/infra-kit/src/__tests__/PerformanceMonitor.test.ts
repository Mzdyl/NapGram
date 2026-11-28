import { beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * 回归背景：
 *  ① 旧公式 errorRate = errors / successes，5 次失败 + 1 次成功会输出 500%；
 *  ② 没有样本时输出 0.00%，全挂反而看起来零错误；
 *  ③ memoryUsageMB 取的是 Bun 堆快照 heapUsed，只有 RSS 的约 1/29。
 */

const debugLogs: string[] = []
const debug = mock((...args: unknown[]) => {
  debugLogs.push(args.map(arg => String(arg)).join(' '))
})

mock.module('@napgram/logger-kit', () => ({
  getLogger: () => ({
    trace: () => {},
    debug,
    info: () => {},
    warn: () => {},
    error: () => {},
  }),
}))

const { PerformanceMonitor, formatPercent } = await import('../PerformanceMonitor')

function createMonitor() {
  return new PerformanceMonitor()
}

describe('PerformanceMonitor errorRate', () => {
  beforeEach(() => {
    debugLogs.length = 0
  })

  it('0 条消息：没有样本，errorRate 为 null 而不是 0', () => {
    const stats = createMonitor().getStats()

    expect(stats.totalMessages).toBe(0)
    expect(stats.errorCount).toBe(0)
    expect(stats.attempts).toBe(0)
    expect(stats.errorRate).toBeNull()
    expect(formatPercent(stats.errorRate)).toBe('n/a')
  })

  it('全部成功：errorRate 为 0%', () => {
    const monitor = createMonitor()
    monitor.recordMessage(10)
    monitor.recordMessage(20)
    monitor.recordMessage(30)

    const stats = monitor.getStats()
    expect(stats.attempts).toBe(3)
    expect(stats.errorCount).toBe(0)
    expect(stats.errorRate).toBe(0)
    expect(formatPercent(stats.errorRate)).toBe('0.00%')
  })

  it('全部失败：errorRate 为 100%，不是 Infinity', () => {
    const monitor = createMonitor()
    monitor.recordError()
    monitor.recordError()

    const stats = monitor.getStats()
    expect(stats.totalMessages).toBe(0)
    expect(stats.attempts).toBe(2)
    expect(stats.errorRate).toBe(1)
    expect(Number.isFinite(stats.errorRate as number)).toBe(true)
    expect(formatPercent(stats.errorRate)).toBe('100.00%')
  })

  it('成功失败各占一半：errorRate 为 50%', () => {
    const monitor = createMonitor()
    monitor.recordMessage(5)
    monitor.recordMessage(5)
    monitor.recordError()
    monitor.recordError()

    expect(monitor.getStats().errorRate).toBe(0.5)
  })

  it('回归：失败数大于成功数时上限为 100%，不再出现 233% / 500%', () => {
    const monitor = createMonitor()
    monitor.recordMessage(12)
    for (let i = 0; i < 5; i++)
      monitor.recordError()

    const stats = monitor.getStats()
    expect(stats.attempts).toBe(6)
    expect(stats.errorRate).toBeCloseTo(5 / 6, 10)
    expect(stats.errorRate as number).toBeLessThanOrEqual(1)
    expect(formatPercent(stats.errorRate)).toBe('83.33%')
  })

  it('printStats 同时输出原始计数和 errors/attempts 口径', () => {
    const monitor = createMonitor()
    monitor.recordMessage(12)
    for (let i = 0; i < 5; i++)
      monitor.recordError()

    monitor.printStats()

    expect(debugLogs.some(line => line.includes('Messages: success=1, errors=5, attempts=6'))).toBe(true)
    expect(debugLogs.some(line => line.includes('Error Rate: 83.33% (errors/attempts)'))).toBe(true)
  })

  it('printStats 在无样本时打印 n/a', () => {
    createMonitor().printStats()

    expect(debugLogs.some(line => line.includes('Error Rate: n/a (errors/attempts)'))).toBe(true)
  })
})

describe('PerformanceMonitor cacheHitRate', () => {
  it('没有任何缓存样本时为 null', () => {
    const stats = createMonitor().getStats()

    expect(stats.cacheSamples).toBe(0)
    expect(stats.cacheHitRate).toBeNull()
    expect(formatPercent(stats.cacheHitRate)).toBe('n/a')
  })

  it('有样本时按命中 / (命中 + 未命中) 计算', () => {
    const monitor = createMonitor()
    monitor.recordCacheHit()
    monitor.recordCacheHit()
    monitor.recordCacheMiss()
    monitor.recordCacheMiss()

    const stats = monitor.getStats()
    expect(stats.cacheSamples).toBe(4)
    expect(stats.cacheHitRate).toBe(0.5)
  })
})

describe('PerformanceMonitor memoryUsageMB', () => {
  it('使用 process.memoryUsage().rss，而不是堆快照 heapUsed', () => {
    const rssBefore = process.memoryUsage().rss
    const stats = createMonitor().getStats()

    expect(stats.memoryUsage.rss).toBeGreaterThan(0)
    expect(stats.memoryUsage.sampledAt).toBeLessThanOrEqual(Date.now())
    expect(stats.memoryUsageMB).toBeCloseTo(stats.memoryUsage.rss / 1024 / 1024, 6)
    // 旧实现低报约 29 倍；这里要求与真实 RSS 同量级（0.8x ~ 2x）。
    expect(stats.memoryUsageMB).toBeGreaterThan((rssBefore / 1024 / 1024) * 0.8)
    expect(stats.memoryUsageMB).toBeLessThan((rssBefore / 1024 / 1024) * 2)
  })

  it('updateMemoryUsage 刷新 RSS 采样', () => {
    const monitor = createMonitor()
    const before = monitor.getStats().memoryUsage.sampledAt
    monitor.updateMemoryUsage()
    const after = monitor.getStats().memoryUsage

    expect(after.sampledAt).toBeGreaterThanOrEqual(before)
    expect(after.rss).toBeGreaterThan(0)
  })
})
