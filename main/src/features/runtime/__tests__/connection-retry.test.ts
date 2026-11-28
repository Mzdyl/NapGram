import { describe, expect, it } from 'bun:test'
import {
  describeConnectError,
  isPermanentConnectError,
  nextConnectRetryDelay,
  STARTUP_CONNECT_RETRY,
  STARTUP_RECONNECT_INTERVAL_MS,
} from '../connection-retry.js'

describe('connection-retry 启动重试策略', () => {
  it('默认是 5 次尝试 + 3/6/12/24s 退避，总预算约 2 分钟', () => {
    expect(STARTUP_CONNECT_RETRY.maxAttempts).toBe(5)
    expect(STARTUP_CONNECT_RETRY.delaysMs).toEqual([3_000, 6_000, 12_000, 24_000])
    expect(STARTUP_RECONNECT_INTERVAL_MS).toBe(60_000)
  })

  it('按第几次失败取退避间隔，超出调度表时沿用最后一个', () => {
    const delays = [3_000, 6_000, 12_000, 24_000]
    expect(nextConnectRetryDelay(1, delays)).toBe(3_000)
    expect(nextConnectRetryDelay(2, delays)).toBe(6_000)
    expect(nextConnectRetryDelay(3, delays)).toBe(12_000)
    expect(nextConnectRetryDelay(4, delays)).toBe(24_000)
    expect(nextConnectRetryDelay(9, delays)).toBe(24_000)
    expect(nextConnectRetryDelay(1, [])).toBe(0)
  })

  it('把异常压成一行可读文本', () => {
    expect(describeConnectError(new Error('WebSocket 错误'))).toBe('WebSocket 错误')
    expect(describeConnectError({ message: 'boom' })).toBe('boom')
    expect(describeConnectError('plain')).toBe('plain')
    expect(describeConnectError(undefined)).toBe('')
  })

  it('配置类错误不重试，网络类错误重试', () => {
    expect(isPermanentConnectError(new Error('NapCat WebSocket 地址未配置'))).toBe(true)
    expect(isPermanentConnectError(new Error('botToken 未指定'))).toBe(true)
    expect(isPermanentConnectError(new Error('ConnectionError: WebSocket 错误'))).toBe(false)
    expect(isPermanentConnectError(new Error('连接超时 (15000ms)'))).toBe(false)
  })
})
