import { describe, expect, it } from 'bun:test'
import {
  AUTH_CONNECT_MAX_ATTEMPTS,
  classifyConnectError,
  describeConnectError,
  isAuthConnectError,
  isPermanentConnectError,
  nextConnectRetryDelay,
  nextRuntimeReconnectDelay,
  redactWsUrl,
  RUNTIME_RECONNECT_BACKOFF,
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

describe('connection-retry 认证类失败', () => {
  it('401 / Unauthorized / token 不匹配 / 握手被拒都归类为 auth', () => {
    for (const message of [
      'Unexpected response code: 401',
      'status=401',
      'Unauthorized',
      'HTTP 403 Forbidden',
      'NapCat 鉴权失败',
      'WebSocket 握手被拒',
      'handshake error',
      'access token 不匹配',
      'invalid token',
      '连接已关闭: (code: 1008)',
    ]) {
      expect(classifyConnectError(new Error(message))).toBe('auth')
      expect(isAuthConnectError(new Error(message))).toBe(true)
      // 认证类不是"配置类"，但同样不该无限重试
      expect(isPermanentConnectError(new Error(message))).toBe(false)
    }
  })

  it('从 cause / NapLink details 里也能读到 401（只看 message 会漏）', () => {
    const wsEvent = { type: 'error', message: 'Expected 101 status code, got 401', code: 1006 }
    const error = Object.assign(new Error('WebSocket 错误'), {
      code: 'E_CONNECTION',
      details: wsEvent,
    })

    expect(classifyConnectError(error)).toBe('auth')
    expect(describeConnectError(error)).toContain('401')
    expect(describeConnectError(error)).toContain('code=1006')
  })

  it('瞬时错误不会被误判成认证错误（裸 token 二字不算）', () => {
    expect(classifyConnectError(new Error('ConnectionError: WebSocket 错误'))).toBe('transient')
    expect(classifyConnectError(new Error('连接超时 (15000ms)'))).toBe('transient')
    expect(classifyConnectError(new Error('ws://napcat:3000?access_token=*** 连接失败'))).toBe('transient')
    expect(classifyConnectError(new Error('NapCat WebSocket 地址未配置'))).toBe('config')
    expect(classifyConnectError(new Error('botToken 未指定'))).toBe('config')
  })

  it('认证类最多试 2 次', () => {
    expect(AUTH_CONNECT_MAX_ATTEMPTS).toBe(2)
  })

  it('日志里的 ws 地址要抹掉 token', () => {
    expect(redactWsUrl('ws://napcat:3000/?access_token=secret')).toBe('ws://napcat:3000/?access_token=***')
    expect(redactWsUrl('ws://napcat:3000')).toBe('ws://napcat:3000')
    expect(redactWsUrl('')).toBe('(未配置)')
  })
})

describe('connection-retry 运行期指数退避', () => {
  it('5s → 10s → 20s → 40s → 60s 封顶（不再是固定 5 秒）', () => {
    expect(RUNTIME_RECONNECT_BACKOFF).toEqual({ initialMs: 5_000, maxMs: 60_000, multiplier: 2 })
    expect(nextRuntimeReconnectDelay(1)).toBe(5_000)
    expect(nextRuntimeReconnectDelay(2)).toBe(10_000)
    expect(nextRuntimeReconnectDelay(3)).toBe(20_000)
    expect(nextRuntimeReconnectDelay(4)).toBe(40_000)
    expect(nextRuntimeReconnectDelay(5)).toBe(60_000)
    // 之后一直封顶 60s，不会回落成 5s 的刷屏循环
    expect(nextRuntimeReconnectDelay(6)).toBe(60_000)
    expect(nextRuntimeReconnectDelay(50)).toBe(60_000)
  })
})
