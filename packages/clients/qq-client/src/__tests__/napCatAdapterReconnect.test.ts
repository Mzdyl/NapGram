import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { configureQQClient } from '../deps.js'

/**
 * NapCatAdapter 的重连退避与账号状态探测（源码级测试，走 `src` 而不是 `dist`）。
 *
 * 两个线上问题：
 *  ① 旧的 `backoff: { initial: interval, max: interval, multiplier: 1 }` 把 NapLink 的
 *     指数退避压平了——NapCat 挂掉之后就是"每 5 秒刷一条 warn，永不退避"；
 *  ② 没有任何 API 能一次拿到"QQ 账号还在不在"的完整状态（`isOnline()` 只有一个布尔）。
 *     `getStatus()` 是健康巡检的数据来源，必须把 OneBot 的 `{ online, good }` 归一化清楚。
 */

const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  trace: () => {},
}

let napLinkConfig: any
let statusPayload: any = { online: true, good: true }
let statusError: Error | undefined
/** 传输层的真实连接状态（NapLink `isConnected()` 的返回值）。 */
let transportConnected = false

class MockNapLink {
  constructor(config: any) {
    napLinkConfig = config
  }

  on() {
    return this
  }

  once() {
    return this
  }

  off() {
    return this
  }

  emit() {
    return true
  }

  async getStatus() {
    if (statusError) {
      throw statusError
    }
    return statusPayload
  }

  async connect() {}

  disconnect() {}

  isConnected() {
    return transportConnected
  }
}

mock.module('@naplink/naplink', () => ({ NapLink: MockNapLink }))

configureQQClient({
  messageConverter: {
    fromNapCat: ((message: any) => message) as any,
    toNapCat: ((message: any) => message) as any,
  },
  loggerFactory: () => silentLogger,
})

const { NapCatAdapter, normalizeAccountStatus } = await import('../NapCatAdapter.js')

function makeAdapter(reconnect: any) {
  return new NapCatAdapter({ type: 'napcat', wsUrl: 'ws://127.0.0.1:1', reconnect } as any)
}

describe('napCatAdapter 重连退避', () => {
  beforeEach(() => {
    napLinkConfig = undefined
    statusPayload = { online: true, good: true }
    statusError = undefined
  })

  it('5s 起步、指数翻倍、60s 封顶（不再被压平成固定 5s）', () => {
    makeAdapter({ maxAttempts: 3, interval: 5_000 })

    expect(napLinkConfig.reconnect).toEqual({
      enabled: true,
      maxAttempts: 3,
      backoff: { initial: 5_000, max: 60_000, multiplier: 2 },
    })
  })

  it('reconnect: true 也用同一套指数退避', () => {
    makeAdapter(true)

    expect(napLinkConfig.reconnect).toEqual({
      enabled: true,
      backoff: { initial: 5_000, max: 60_000, multiplier: 2 },
    })
  })

  it('首次间隔比 60s 还大时，上限不会低于首次（否则退避会变 0）', () => {
    makeAdapter({ maxAttempts: 2, interval: 90_000 })

    expect(napLinkConfig.reconnect.backoff).toEqual({ initial: 90_000, max: 90_000, multiplier: 2 })
  })

  it('非法 / 缺省 interval 回落到 5s', () => {
    makeAdapter({ maxAttempts: 2 })
    expect(napLinkConfig.reconnect.backoff.initial).toBe(5_000)

    makeAdapter({ maxAttempts: 2, interval: 0 })
    expect(napLinkConfig.reconnect.backoff.initial).toBe(5_000)
  })

  it('reconnect: false 仍然彻底关掉重连', () => {
    makeAdapter(false)
    expect(napLinkConfig.reconnect).toEqual({ enabled: false, maxAttempts: 0 })
  })
})

describe('napCatAdapter 连接状态（发送路径的前置判断）', () => {
  beforeEach(() => {
    transportConnected = false
    statusError = undefined
  })

  it('isConnected() 直读传输层，不发 RPC（断线时 isOnline 要等到超时）', () => {
    const adapter = makeAdapter(false)

    expect(adapter.isConnected()).toBe(false)

    transportConnected = true
    expect(adapter.isConnected()).toBe(true)
    // 全程没打过 get_status：断线时它只能等到 30s 超时，发送路径等不起
    expect(statusError).toBeUndefined()
  })

  it('传输层没实现 isConnected 时保守返回 false，绝不抛错', () => {
    const adapter = makeAdapter(false)
    ;(adapter as any).client = {}
    expect(adapter.isConnected()).toBe(false)
  })
})

describe('napCatAdapter 账号状态探测', () => {
  beforeEach(() => {
    statusPayload = { online: true, good: true }
    statusError = undefined
  })

  it('getStatus() 把 OneBot 的 { online, good } 归一化', async () => {
    const adapter = makeAdapter(false)

    const online = await adapter.getStatus()
    expect(online.online).toBe(true)
    expect(online.good).toBe(true)
    expect(online.detail).toBe('online=true, good=true')

    // 账号被踢 / 冻结：WS 还连着，但 online=false
    statusPayload = { online: false, good: false }
    const offline = await adapter.getStatus()
    expect(offline.online).toBe(false)
    expect(offline.good).toBe(false)
    expect(offline.detail).toBe('online=false, good=false')
  })

  it('带 { status, retcode, data } 外壳的回包也能读', async () => {
    const adapter = makeAdapter(false)
    statusPayload = { status: 'ok', retcode: 0, data: { online: false, good: false } }

    const status = await adapter.getStatus()
    expect(status.online).toBe(false)
    expect(status.detail).toBe('online=false, good=false')
  })

  it('回包形态不认识时按离线处理（宁可误报，不要漏报账号掉线）', async () => {
    const adapter = makeAdapter(false)
    statusPayload = { unexpected: true }

    const status = await adapter.getStatus()
    expect(status.online).toBe(false)
    expect(status.detail).toContain('online')
  })

  it('isOnline() 复用 getStatus()，探测异常按离线返回', async () => {
    const adapter = makeAdapter(false)
    expect(await adapter.isOnline()).toBe(true)

    statusPayload = { online: false }
    expect(await adapter.isOnline()).toBe(false)

    statusError = new Error('socket hang up')
    expect(await adapter.isOnline()).toBe(false)
  })

  it('normalizeAccountStatus 直接吃原始布尔', () => {
    expect(normalizeAccountStatus(true)).toMatchObject({ online: true, detail: 'online=true' })
    expect(normalizeAccountStatus(false)).toMatchObject({ online: false, detail: 'online=false' })
  })
})
