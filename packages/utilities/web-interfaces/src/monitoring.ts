import type { FastifyInstance } from 'fastify'
import { requirePermission } from '@napgram/auth-kit'
import {
  configCache,
  groupInfoCache,
  mediaCache,
  userInfoCache,
} from './web-cache.js'
import { performanceMonitor } from './web-deps.js'

export type MonitorHealthStatus = 'healthy' | 'degraded' | 'unhealthy'
export type MonitorSignalStatus = MonitorHealthStatus | 'insufficient_data'

export interface MonitorHealthSignal {
  /** 比率（0~1）；没有样本时为 null。 */
  value: number | null
  samples: number
  status: MonitorSignalStatus
}

export interface MonitorHealth {
  status: MonitorHealthStatus
  signals: {
    errorRate: MonitorHealthSignal
    cacheHitRate: MonitorHealthSignal
  }
  /** 没有任何统计来源、因此不参与整体判定的信号。 */
  insufficientData: string[]
}

export interface MonitorHealthInput {
  errorRate: number | null
  attempts: number
  cacheHitRate: number | null
  cacheSamples: number
}

const ERROR_RATE_DEGRADED = 0.05
const ERROR_RATE_UNHEALTHY = 0.1
const CACHE_HIT_RATE_DEGRADED = 0.5

function toPercent(rate: number | null): number | null {
  if (rate === null || !Number.isFinite(rate))
    return null
  return Number.parseFloat((rate * 100).toFixed(2))
}

interface MessageCountStats {
  totalMessages: number
  attempts?: number
  errorCount?: number
  errorRate: number | null
}

/**
 * 统一 errors / attempts 口径。
 *
 * 兼容尚未重建的 infra-kit：旧 stats 只有 errorRate（errors/successes），
 * 此时按旧公式反推失败次数，避免继续把 500% 写进接口。
 */
function resolveMessageMetrics(stats: MessageCountStats): {
  errorCount: number
  attempts: number
  errorRate: number | null
} {
  const successes = stats.totalMessages
  const hasRawCounts = stats.attempts !== undefined && stats.errorCount !== undefined
  const errorCount = stats.errorCount
    ?? (typeof stats.errorRate === 'number' && Number.isFinite(stats.errorRate)
      ? Math.max(0, Math.round(stats.errorRate * successes))
      : 0)
  const attempts = stats.attempts ?? (successes + errorCount)

  return {
    errorCount,
    attempts,
    errorRate: hasRawCounts ? stats.errorRate : (attempts > 0 ? errorCount / attempts : null),
  }
}

/**
 * 健康判定只使用“确实有样本”的信号。
 *
 * 背景：以前 `cacheHitRate < 0.5` 无条件参与判定，而 CacheManager 没有任何调用方，
 * cacheHitRate 恒为 0，导致 /api/monitor/health 长期被拉低甚至永远 unhealthy。
 * 无样本的信号现在标记为 insufficient_data，既不判健康也不判故障。
 */
export function evaluateMonitorHealth(input: MonitorHealthInput): MonitorHealth {
  const errorSignal: MonitorHealthSignal = input.attempts > 0 && input.errorRate !== null
    ? {
        value: input.errorRate,
        samples: input.attempts,
        status: input.errorRate > ERROR_RATE_UNHEALTHY
          ? 'unhealthy'
          : input.errorRate > ERROR_RATE_DEGRADED ? 'degraded' : 'healthy',
      }
    : { value: null, samples: input.attempts, status: 'insufficient_data' }

  const cacheSignal: MonitorHealthSignal = input.cacheSamples > 0 && input.cacheHitRate !== null
    ? {
        value: input.cacheHitRate,
        samples: input.cacheSamples,
        status: input.cacheHitRate < CACHE_HIT_RATE_DEGRADED ? 'degraded' : 'healthy',
      }
    : { value: null, samples: input.cacheSamples, status: 'insufficient_data' }

  let status: MonitorHealthStatus = 'healthy'
  if (errorSignal.status === 'unhealthy' || cacheSignal.status === 'unhealthy')
    status = 'unhealthy'
  else if (errorSignal.status === 'degraded' || cacheSignal.status === 'degraded')
    status = 'degraded'

  const insufficientData: string[] = []
  if (errorSignal.status === 'insufficient_data')
    insufficientData.push('errorRate')
  if (cacheSignal.status === 'insufficient_data')
    insufficientData.push('cacheHitRate')

  return {
    status,
    signals: {
      errorRate: errorSignal,
      cacheHitRate: cacheSignal,
    },
    insufficientData,
  }
}

/**
 * 监控和统计 API
 * 提供实时性能指标和缓存统计
 */
export default function setupMonitoring(app: FastifyInstance) {
  /**
   * GET /api/monitor/performance
   * 获取性能统计数据
   */
  app.get('/api/monitor/performance', {
    preHandler: requirePermission('monitoring:read'),
  }, async () => {
    const stats = performanceMonitor.getStats()
    const { errorCount, attempts, errorRate } = resolveMessageMetrics(stats)
    const cacheHitRate = stats.cacheHitRate ?? null
    const memoryRss = stats.memoryUsage?.rss ?? 0

    return {
      uptime: stats.uptime,
      uptimeMinutes: (stats.uptime / 1000 / 60).toFixed(2),
      totalMessages: stats.totalMessages,
      attempts,
      errorCount,
      messagesPerSecond: Number.parseFloat(stats.messagesPerSecond.toFixed(2)),
      avgLatency: Number.parseFloat(stats.avgLatency.toFixed(2)),
      p50Latency: Number.parseFloat(stats.p50Latency.toFixed(2)),
      p95Latency: Number.parseFloat(stats.p95Latency.toFixed(2)),
      p99Latency: Number.parseFloat(stats.p99Latency.toFixed(2)),
      // 百分比；无样本时为 null，避免把“没数据”写成 0%。
      errorRate: toPercent(errorRate),
      cacheHitRate: toPercent(cacheHitRate),
      cacheSamples: stats.cacheSamples ?? 0,
      memoryUsageMB: Number.parseFloat(stats.memoryUsageMB.toFixed(2)),
      memorySource: memoryRss > 0 ? 'rss' : 'unavailable',
    }
  })

  /**
   * GET /api/monitor/cache
   * 获取缓存统计数据
   */
  app.get('/api/monitor/cache', {
    preHandler: requirePermission('monitoring:read'),
  }, async () => {
    return {
      userCache: userInfoCache.getStats(),
      groupCache: groupInfoCache.getStats(),
      mediaCache: mediaCache.getStats(),
      configCache: configCache.getStats(),
    }
  })

  /**
   * GET /api/monitor/health
   * 健康检查端点
   */
  app.get('/api/monitor/health', {
    preHandler: requirePermission('monitoring:read'),
  }, async () => {
    const stats = performanceMonitor.getStats()
    const { errorCount, attempts, errorRate } = resolveMessageMetrics(stats)
    const cacheSamples = stats.cacheSamples ?? 0
    const cacheHitRate = stats.cacheHitRate ?? null
    const health = evaluateMonitorHealth({ errorRate, attempts, cacheHitRate, cacheSamples })

    return {
      status: health.status,
      timestamp: new Date().toISOString(),
      uptime: stats.uptime,
      insufficientData: health.insufficientData,
      signals: {
        errorRate: {
          value: toPercent(health.signals.errorRate.value),
          samples: health.signals.errorRate.samples,
          status: health.signals.errorRate.status,
        },
        cacheHitRate: {
          value: toPercent(health.signals.cacheHitRate.value),
          samples: health.signals.cacheHitRate.samples,
          status: health.signals.cacheHitRate.status,
        },
      },
      metrics: {
        messagesPerSecond: Number.parseFloat(stats.messagesPerSecond.toFixed(2)),
        totalMessages: stats.totalMessages,
        attempts,
        errorCount,
        errorRate: toPercent(health.signals.errorRate.value),
        cacheHitRate: toPercent(health.signals.cacheHitRate.value),
        avgLatency: Number.parseFloat(stats.avgLatency.toFixed(2)),
        memoryUsageMB: Number.parseFloat(stats.memoryUsageMB.toFixed(2)),
      },
    }
  })

  /**
   * POST /api/monitor/stats/print
   * 手动触发统计信息打印到日志
   */
  app.post('/api/monitor/stats/print', {
    preHandler: requirePermission('monitoring:read'),
  }, async () => {
    performanceMonitor.printStats()
    return { success: true, message: 'Stats printed to logs' }
  })
}
