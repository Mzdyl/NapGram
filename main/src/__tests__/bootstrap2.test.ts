import { performanceMonitor } from '@napgram/infra-kit'
import { describe, expect, it, jest, mock } from 'bun:test'
import { getTelemetryErrorMessage, isTransientConnectionError, maskProxyUrl, maskTokenValue, startWindowedPerformanceLog } from '../bootstrap.js'

mock.module('@napgram/infra-kit', async () => {
  return {
    performanceMonitor: {
      getStats: mock().mockReturnValue({
        totalMessages: 100,
        attempts: 120,
        errorCount: 5,
        errorRate: 5 / 120,
        cacheHitRate: null,
        cacheSamples: 0,
        memoryUsageMB: 163,
      }),
    },
  }
})

describe('bootstrap utils', () => {
  it('maskProxyUrl masks passwords', () => {
    expect(maskProxyUrl('http://user:pass@host.com/')).toBe('http://user:***@host.com/')
    expect(maskProxyUrl('http://host.com/')).toBe('http://host.com/')
    expect(maskProxyUrl('//invalid-url-user:pass@host.com/')).toBe('//invalid-url-user:***@host.com/')
  })

  it('maskTokenValue keeps only a prefix plus the length', () => {
    const token = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    expect(maskTokenValue(token)).toBe('01234567… (length=64)')
    expect(maskTokenValue(token)).not.toContain(token)
    expect(maskTokenValue('short')).toBe('sh… (length=5)')
    expect(maskTokenValue('')).toBe('(empty)')
  })

  it('getTelemetryErrorMessage normalizes errors and message-like values', () => {
    expect(getTelemetryErrorMessage(new TypeError('Value 1'))).toBe('TypeError: Value 1')
    expect(getTelemetryErrorMessage({ message: 'Value 2' })).toBe('Value 2')
    expect(getTelemetryErrorMessage(undefined)).toBe('')
  })

  it('isTransientConnectionError identifies correct errors', () => {
    expect(isTransientConnectionError('ConnectionError: WebSocket 错误')).toBe(true)
    expect(isTransientConnectionError('ConnectionClosedError: connect()')).toBe(true)
    expect(isTransientConnectionError('ConnectionError: 连接超时')).toBe(true)
    expect(isTransientConnectionError('WebSocket error: disconnected')).toBe(true)
    expect(isTransientConnectionError('Some other error')).toBe(false)
  })

  it('startWindowedPerformanceLog works', () => {
    jest.useFakeTimers()
    const log = { debug: mock(), warn: mock() }
    startWindowedPerformanceLog(log as any)

    jest.advanceTimersByTime(60_000)
    expect(log.debug).toHaveBeenCalled()
    expect(performanceMonitor.getStats).toHaveBeenCalled()

    // 原始计数与 errors/attempts 口径同时输出。
    const firstLine = String((log.debug as any).mock.calls[0][0])
    expect(firstLine).toContain('messages=100')
    expect(firstLine).toContain('errors=5')
    expect(firstLine).toContain('attempts=120')
    expect(firstLine).toContain('errorRate=4.17%')
    expect(firstLine).toContain('total=120')

    // 第二个窗口没有新增样本：错误率显示 n/a，而不是伪造的 0.00%。
    jest.advanceTimersByTime(60_000)
    const secondLine = String((log.debug as any).mock.calls[1][0])
    expect(secondLine).toContain('attempts=0')
    expect(secondLine).toContain('errorRate=n/a')

    // Test error branch
    performanceMonitor.getStats.mockImplementationOnce(() => {
      throw new Error('Test')
    })
    jest.advanceTimersByTime(60_000)
    expect(log.warn).toHaveBeenCalled()

    jest.useRealTimers()
  })
})
