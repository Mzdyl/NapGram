import { beforeEach, describe, expect, it, mock } from 'bun:test'
import Fastify from 'fastify'

/**
 * 回归背景：
 *  /api/monitor/health 里 `cacheHitRate < 0.5` 恒真（CacheManager 没有调用方，
 *  cacheHitRate 永远是 0），健康检查因此长期被判为 degraded/unhealthy。
 *  ① 无缓存样本时该信号标 insufficient_data，不拉低整体状态；
 *  ② errorRate 用 errors/attempts，0 分母输出 null 而不是 0%。
 */

const defaultStats = {
  uptime: 60_000,
  totalMessages: 0,
  attempts: 0,
  errorCount: 0,
  messagesPerSecond: 0,
  avgLatency: 10,
  p50Latency: 10,
  p95Latency: 20,
  p99Latency: 30,
  errorRate: null as number | null,
  cacheHitRate: null as number | null,
  cacheSamples: 0,
  memoryUsageMB: 163,
  memoryUsage: { rss: 163 * 1024 * 1024, heapUsed: 0, sampledAt: Date.now() },
}

let currentStats: typeof defaultStats = { ...defaultStats }

mock.module('@napgram/auth-kit', () => ({
  requirePermission: () => async () => {},
}))

mock.module('../web-deps.js', () => ({
  performanceMonitor: {
    getStats: () => currentStats,
    printStats: () => {},
  },
}))

const monitoringModule = await import('../monitoring.js')
const setupMonitoring = monitoringModule.default
const { evaluateMonitorHealth } = monitoringModule

function useStats(overrides: Partial<typeof defaultStats>) {
  currentStats = { ...defaultStats, ...overrides }
}

async function request(url: string): Promise<any> {
  const app = Fastify()
  await setupMonitoring(app as any)
  const response = await app.inject({ method: 'GET', url })
  await app.close()
  return response.json()
}

describe('evaluateMonitorHealth', () => {
  it('缓存没有样本时标记 insufficient_data，不参与判定', () => {
    const health = evaluateMonitorHealth({
      errorRate: 0,
      attempts: 10,
      cacheHitRate: null,
      cacheSamples: 0,
    })

    expect(health.status).toBe('healthy')
    expect(health.signals.cacheHitRate.status).toBe('insufficient_data')
    expect(health.signals.cacheHitRate.value).toBeNull()
    expect(health.insufficientData).toContain('cacheHitRate')
  })

  it('缓存没有样本、错误率 6% 时为 degraded（而不是 unhealthy）', () => {
    const health = evaluateMonitorHealth({
      errorRate: 0.06,
      attempts: 100,
      cacheHitRate: null,
      cacheSamples: 0,
    })

    expect(health.status).toBe('degraded')
    expect(health.signals.errorRate.status).toBe('degraded')
  })

  it('缓存有真实样本且命中率低时才因缓存降级', () => {
    const health = evaluateMonitorHealth({
      errorRate: 0,
      attempts: 100,
      cacheHitRate: 0.2,
      cacheSamples: 50,
    })

    expect(health.status).toBe('degraded')
    expect(health.signals.cacheHitRate.status).toBe('degraded')
  })
})

describe('GET /api/monitor/health', () => {
  beforeEach(() => {
    currentStats = { ...defaultStats }
  })

  it('缓存无样本 + 零错误 → healthy，并声明 insufficientData', async () => {
    useStats({ attempts: 100, totalMessages: 100, errorCount: 0, errorRate: 0 })

    const body = await request('/api/monitor/health')

    expect(body.status).toBe('healthy')
    expect(body.insufficientData).toEqual(['cacheHitRate'])
    expect(body.signals.cacheHitRate.status).toBe('insufficient_data')
    expect(body.signals.errorRate.status).toBe('healthy')
  })

  it('缓存无样本 + 20% 错误 → unhealthy（真实错误信号仍然生效）', async () => {
    useStats({ attempts: 100, totalMessages: 80, errorCount: 20, errorRate: 0.2 })

    const body = await request('/api/monitor/health')

    expect(body.status).toBe('unhealthy')
    expect(body.signals.errorRate.status).toBe('unhealthy')
    expect(body.signals.cacheHitRate.status).toBe('insufficient_data')
  })

  it('health.metrics 暴露正确的内存与计数', async () => {
    useStats({ attempts: 10, totalMessages: 9, errorCount: 1, errorRate: 0.1, memoryUsageMB: 163.42 })

    const body = await request('/api/monitor/health')

    expect(body.status).toBe('degraded')
    expect(body.metrics.memoryUsageMB).toBe(163.42)
    expect(body.metrics.attempts).toBe(10)
    expect(body.metrics.errorCount).toBe(1)
    // 10% 落在 degraded 区间（>5%），unhealthy 需要严格大于 10%。
    expect(body.metrics.errorRate).toBe(10)
  })
})

describe('GET /api/monitor/performance', () => {
  beforeEach(() => {
    currentStats = { ...defaultStats }
  })

  it('errorRate 使用 errors/attempts，不再出现 500%', async () => {
    useStats({
      totalMessages: 1,
      attempts: 6,
      errorCount: 5,
      errorRate: 5 / 6,
      cacheHitRate: 0.5,
      cacheSamples: 2,
      memoryUsageMB: 163.2,
    })

    const body = await request('/api/monitor/performance')

    expect(body.errorRate).toBe(83.33)
    expect(body.attempts).toBe(6)
    expect(body.errorCount).toBe(5)
    expect(body.totalMessages).toBe(1)
    expect(body.cacheHitRate).toBe(50)
    expect(body.memoryUsageMB).toBe(163.2)
    expect(body.memorySource).toBe('rss')
  })

  it('没有样本时 errorRate / cacheHitRate 为 null 而不是 0', async () => {
    const body = await request('/api/monitor/performance')

    expect(body.attempts).toBe(0)
    expect(body.errorRate).toBeNull()
    expect(body.cacheHitRate).toBeNull()
    expect(body.cacheSamples).toBe(0)
  })

  it('兼容旧版 infra-kit stats：从 errorRate 反推 errors/attempts，不再输出 500%', async () => {
    currentStats = {
      uptime: 60_000,
      totalMessages: 1,
      errorRate: 5, // 旧公式：5 次失败 / 1 次成功 = 500%
      cacheHitRate: 0,
      messagesPerSecond: 0.1,
      avgLatency: 10,
      p50Latency: 10,
      p95Latency: 20,
      p99Latency: 30,
      memoryUsageMB: 5.64,
    } as any

    const body = await request('/api/monitor/performance')

    expect(body.errorRate).toBe(83.33)
    expect(body.attempts).toBe(6)
    expect(body.errorCount).toBe(5)
  })
})
