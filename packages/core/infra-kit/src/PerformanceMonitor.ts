import { getLogger } from '@napgram/logger-kit'

interface BunHeapSnapshot {
  nodes: number[]
}

interface BunPerformanceRuntime {
  env: Record<string, string | undefined>
  generateHeapSnapshot: () => BunHeapSnapshot
}

interface ProcessMemoryUsage {
  rss?: number
  heapUsed?: number
}

const detectedBunRuntime = (globalThis as typeof globalThis & { Bun?: BunPerformanceRuntime }).Bun
if (!detectedBunRuntime) {
  throw new Error('Bun runtime is required for PerformanceMonitor')
}
const bunRuntime: BunPerformanceRuntime = detectedBunRuntime

export interface MemoryUsageSnapshot {
  rss: number
  heapUsed: number
  sampledAt: number
}

/**
 * 旧实现把 Bun 堆快照里的 heapUsed 当作进程内存占用，实测只有 RSS 的约 1/29，
 * 运维面板因此长期低报 memoryUsageMB。内存口径统一改成 process.memoryUsage().rss。
 */
function readProcessMemoryUsage(): { rss: number, heapUsed: number } | null {
  const runtimeProcess = (globalThis as { process?: { memoryUsage?: () => ProcessMemoryUsage } }).process
  if (typeof runtimeProcess?.memoryUsage !== 'function')
    return null

  try {
    const usage = runtimeProcess.memoryUsage()
    if (typeof usage.rss !== 'number' || !Number.isFinite(usage.rss) || usage.rss <= 0)
      return null

    return {
      rss: usage.rss,
      heapUsed: typeof usage.heapUsed === 'number' && Number.isFinite(usage.heapUsed) ? usage.heapUsed : 0,
    }
  }
  catch {
    return null
  }
}

function getHeapUsedFromSnapshot(): number {
  const nodes = bunRuntime.generateHeapSnapshot().nodes
  let heapUsed = 0
  for (let index = 3; index < nodes.length; index += 6) {
    heapUsed += nodes[index] ?? 0
  }
  return heapUsed
}

function getMemoryUsage(): MemoryUsageSnapshot {
  const sampledAt = Date.now()
  const processUsage = readProcessMemoryUsage()
  if (processUsage)
    return { ...processUsage, sampledAt }

  // 非标准运行时兜底：至少保留堆快照读数，RSS 标记为不可用（0）。
  return { rss: 0, heapUsed: getHeapUsedFromSnapshot(), sampledAt }
}

const logger = getLogger('PerformanceMonitor')

export interface PerformanceMetrics {
  messageProcessed: number
  messageLatency: number[]
  errorCount: number
  cacheHits: number
  cacheMisses: number
  memoryUsage: MemoryUsageSnapshot
  startTime: number
}

export interface PerformanceStats {
  uptime: number
  /** 成功投递的消息数（保持历史语义）。 */
  totalMessages: number
  /** 处理尝试总数 = 成功 + 失败。errorRate 的分母。 */
  attempts: number
  errorCount: number
  messagesPerSecond: number
  avgLatency: number
  p50Latency: number
  p95Latency: number
  p99Latency: number
  /** 失败 / 尝试总数；没有样本时为 null，避免把“无数据”显示成 0%。 */
  errorRate: number | null
  /** 命中 / (命中 + 未命中)；没有缓存样本时为 null。 */
  cacheHitRate: number | null
  cacheSamples: number
  memoryUsageMB: number
  memoryUsage: MemoryUsageSnapshot
}

export function formatPercent(rate: number | null, digits = 2): string {
  if (rate === null || !Number.isFinite(rate))
    return 'n/a'
  return `${(rate * 100).toFixed(digits)}%`
}

export class PerformanceMonitor {
  private metrics: PerformanceMetrics = {
    messageProcessed: 0,
    messageLatency: [],
    errorCount: 0,
    cacheHits: 0,
    cacheMisses: 0,
    memoryUsage: getMemoryUsage(),
    startTime: Date.now(),
  }

  private maxLatencyRecords = 1000

  recordMessage(latency: number) {
    this.metrics.messageProcessed++
    this.metrics.messageLatency.push(latency)

    if (this.metrics.messageLatency.length > this.maxLatencyRecords) {
      this.metrics.messageLatency.shift()
    }
  }

  recordError() {
    this.metrics.errorCount++
  }

  recordCacheHit() {
    this.metrics.cacheHits++
  }

  recordCacheMiss() {
    this.metrics.cacheMisses++
  }

  updateMemoryUsage() {
    this.metrics.memoryUsage = getMemoryUsage()
  }

  getStats(): PerformanceStats {
    const uptime = Date.now() - this.metrics.startTime
    const uptimeSeconds = uptime / 1000
    const successes = this.metrics.messageProcessed
    const errors = this.metrics.errorCount
    const attempts = successes + errors
    const cacheSamples = this.metrics.cacheHits + this.metrics.cacheMisses
    const memoryUsage = { ...this.metrics.memoryUsage }

    return {
      uptime,
      totalMessages: successes,
      attempts,
      errorCount: errors,
      messagesPerSecond: uptimeSeconds > 0 ? successes / uptimeSeconds : 0,
      avgLatency: this.average(this.metrics.messageLatency),
      p50Latency: this.percentile(this.metrics.messageLatency, 50),
      p95Latency: this.percentile(this.metrics.messageLatency, 95),
      p99Latency: this.percentile(this.metrics.messageLatency, 99),
      // 分母只能是“尝试”，不能用“成功”。旧公式 errors/successes 会算出 233%、500%。
      errorRate: attempts > 0 ? errors / attempts : null,
      cacheHitRate: cacheSamples > 0 ? this.metrics.cacheHits / cacheSamples : null,
      cacheSamples,
      memoryUsageMB: memoryUsage.rss / 1024 / 1024,
      memoryUsage,
    }
  }

  printStats() {
    const stats = this.getStats()
    const uptimeMinutes = stats.uptime / 1000 / 60

    logger.debug('=== Performance Statistics ===')
    logger.debug(`Uptime: ${uptimeMinutes.toFixed(2)} minutes`)
    logger.debug(`Messages: success=${stats.totalMessages}, errors=${stats.errorCount}, attempts=${stats.attempts}`)
    logger.debug(`Messages/sec: ${stats.messagesPerSecond.toFixed(2)}`)
    logger.debug(`Avg Latency: ${stats.avgLatency.toFixed(2)}ms`)
    logger.debug(`P95 Latency: ${stats.p95Latency.toFixed(2)}ms`)
    logger.debug(`P99 Latency: ${stats.p99Latency.toFixed(2)}ms`)
    logger.debug(`Error Rate: ${formatPercent(stats.errorRate)} (errors/attempts)`)
    logger.debug(`Cache Hit Rate: ${formatPercent(stats.cacheHitRate)}`)
    logger.debug(`Memory Usage: ${stats.memoryUsageMB.toFixed(2)}MB (rss)`)
    logger.debug('==============================')
  }

  reset() {
    this.metrics = {
      messageProcessed: 0,
      messageLatency: [],
      errorCount: 0,
      cacheHits: 0,
      cacheMisses: 0,
      memoryUsage: getMemoryUsage(),
      startTime: Date.now(),
    }
    logger.info('Performance metrics reset')
  }

  private average(arr: number[]): number {
    if (arr.length === 0)
      return 0
    return arr.reduce((a, b) => a + b, 0) / arr.length
  }

  private percentile(arr: number[], p: number): number {
    if (arr.length === 0)
      return 0

    const sorted = [...arr].sort((a, b) => a - b)
    const index = Math.ceil((p / 100) * sorted.length) - 1
    return sorted[Math.max(0, index)]
  }
}

export const performanceMonitor = new PerformanceMonitor()

export const startMonitoring = () => {
  setInterval(() => {
    performanceMonitor.updateMemoryUsage()
    performanceMonitor.printStats()
  }, 300000)
}

if (bunRuntime.env.NODE_ENV !== 'test') {
  startMonitoring()
}
