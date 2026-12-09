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
  debug: mock(() => {}),
  info: mock(() => {}),
  warn: mock(() => {}),
  error: mock(() => {}),
  trace: mock(() => {}),
}

let napLinkConfig: any
let lastNapLinkInstance: MockNapLink | undefined
let statusPayload: any = { online: true, good: true }
let statusError: Error | undefined
let connectError: Error | undefined
let connectImpl: (() => Promise<void>) | undefined
let connectCallCount = 0
/** 传输层的真实连接状态（NapLink `isConnected()` 的返回值）。 */
let transportConnected = false

class MockNapLink {
  private readonly listeners = new Map<string, Array<(...args: any[]) => void>>()

  constructor(config: any) {
    napLinkConfig = config
    lastNapLinkInstance = this
  }

  on(event: string, fn: (...args: any[]) => void) {
    const list = this.listeners.get(event) ?? []
    list.push(fn)
    this.listeners.set(event, list)
    return this
  }

  once(event: string, fn: (...args: any[]) => void) {
    return this.on(event, fn)
  }

  off() {
    return this
  }

  emit(event: string, ...args: any[]) {
    for (const fn of this.listeners.get(event) ?? []) {
      fn(...args)
    }
    return true
  }

  async getStatus() {
    if (statusError) {
      throw statusError
    }
    return statusPayload
  }

  async connect() {
    connectCallCount++
    if (connectImpl) {
      return await connectImpl()
    }
    if (connectError) {
      throw connectError
    }
    this.emit('connect')
  }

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

describe('napCatAdapter 持续重连日志降噪', () => {
  beforeEach(() => {
    silentLogger.debug.mockClear()
    silentLogger.info.mockClear()
    silentLogger.warn.mockClear()
    silentLogger.error.mockClear()
  })

  it('进入持续重连后将周期性连接失败降级为 debug，重连成功后自动恢复', () => {
    makeAdapter({ maxAttempts: 3, interval: 5_000 })
    const log = napLinkConfig.logging.logger

    // 首次快速重连期间：正常打 error，且清理 "WebSocket 错误 undefined"
    log.error('连接错误: WebSocket 错误 undefined', undefined)
    expect(silentLogger.error).toHaveBeenCalledTimes(1)
    expect(silentLogger.error).toHaveBeenCalledWith('连接错误: WebSocket 连接被拒绝或未就绪')

    // 达到重连上限转入持续重连：降为单行 warn（不打印 12 行堆栈）
    log.error('自动重连已达上限，转入持续重连模式', new Error('MaxReconnect'))
    expect(silentLogger.warn).toHaveBeenCalledWith('自动重连已达上限，转入持续重连模式')
    expect(silentLogger.error).toHaveBeenCalledTimes(1)

    // 后续每 60s 探活：全部走 debug，不刷 info/error
    silentLogger.debug.mockClear()
    silentLogger.info.mockClear()
    silentLogger.error.mockClear()
    log.info('连接到 ws://napcat2:3001')
    log.error('连接错误: WebSocket 错误 undefined', undefined)
    log.info('连接关闭 (code: 1006, reason: )')
    log.error('重连失败: WebSocket 错误 undefined', undefined)

    expect(silentLogger.info).not.toHaveBeenCalled()
    expect(silentLogger.error).not.toHaveBeenCalled()
    expect(silentLogger.debug).toHaveBeenCalledTimes(4)

    // 扫码恢复连接后：重置状态，未来断连重新正常打 error
    lastNapLinkInstance?.emit('connect')
    log.error('连接错误: WebSocket 错误 undefined', undefined)
    expect(silentLogger.error).toHaveBeenCalledTimes(1)
  })

  it('进入持续重连后再次调用 login() 不会永久挂死，失败时立即 reject，成功时立即恢复并复位状态', async () => {
    connectError = undefined
    const adapter = makeAdapter({ maxAttempts: 3, interval: 5_000 })
    const log = napLinkConfig.logging.logger

    // 模拟首次启动重连用尽，NapLink 发出一次性 connection:lost 并转入持续重连
    lastNapLinkInstance?.emit('connection:lost', { attempts: 3 })

    // 再次调用 login() 时 connect() 立即失败：必须立即 reject，而非永久等待永远不会再发的 connection:lost
    connectError = new Error('ConnectionError: WebSocket 连接被拒绝')
    await expect(adapter.login()).rejects.toThrow('WebSocket 连接被拒绝')

    // 扫码后端口打开：再次调用 login() 立即连上并复位 inSustainedReconnect
    connectError = undefined
    await expect(adapter.login()).resolves.toBeUndefined()

    silentLogger.error.mockClear()
    log.error('连接错误: WebSocket 错误 undefined', undefined)
    expect(silentLogger.error).toHaveBeenCalledTimes(1)
  })

  it('收到未知请求的响应: naplink_ 降级为 debug，不刷 warn', () => {
    makeAdapter({ maxAttempts: 3, interval: 5_000 })
    const log = napLinkConfig.logging.logger

    silentLogger.warn.mockClear()
    silentLogger.debug.mockClear()

    log.warn('收到未知请求的响应: naplink_123456', { extra: 1 })
    expect(silentLogger.warn).not.toHaveBeenCalled()
    expect(silentLogger.debug).toHaveBeenCalledWith('收到未知请求的响应: naplink_123456', { extra: 1 })

    log.warn('其他正常告警')
    expect(silentLogger.warn).toHaveBeenCalledWith('其他正常告警')
  })

  it('login() 并发单飞：同时发起两次 login() 只触发一次底层 connect()', async () => {
    connectCallCount = 0
    connectError = undefined
    let releaseConnect!: () => void
    connectImpl = () => new Promise<void>((resolve) => {
      releaseConnect = () => {
        lastNapLinkInstance?.emit('connect')
        resolve()
      }
    })

    const adapter = makeAdapter({ maxAttempts: 3, interval: 5_000 })
    const p1 = adapter.login()
    const p2 = adapter.login()

    expect(connectCallCount).toBe(1)
    releaseConnect()
    await Promise.all([p1, p2])
    expect(connectCallCount).toBe(1)

    connectImpl = undefined
  })

  it('服务端干净关闭（code 1000）未触发 NapLink 重连时，兜底定时器自动发起重连并在 teardownClient 时清理', async () => {
    connectCallCount = 0
    connectError = undefined
    connectImpl = undefined
    transportConnected = false

    const adapter = makeAdapter({ maxAttempts: 3, interval: 5_000 })
    const scheduledDelays: number[] = []
    let capturedCallback: (() => void) | undefined
    const origSetTimeout = globalThis.setTimeout
    const origClearTimeout = globalThis.clearTimeout
    let clearedCount = 0

    ;(globalThis as any).setTimeout = (fn: any, delay: number) => {
      scheduledDelays.push(delay)
      capturedCallback = fn
      return { unref: () => {} }
    }
    ;(globalThis as any).clearTimeout = () => {
      clearedCount++
    }

    try {
      // 模拟服务器关闭连接且 NapLink 没起 reconnectService
      lastNapLinkInstance?.emit('disconnect')
      expect(scheduledDelays).toEqual([5_000])
      expect(typeof capturedCallback).toBe('function')

      // 触发兜底回调 → 调用 client.connect()，连接成功后重置计数
      await capturedCallback!()
      expect(connectCallCount).toBe(1)

      // 再次断开，应从 5s 重新退避；主动 destroy 后清理定时器并不再重连
      lastNapLinkInstance?.emit('disconnect')
      expect(scheduledDelays).toEqual([5_000, 5_000])
      await adapter.destroy()
      expect(clearedCount).toBeGreaterThanOrEqual(1)

      // 主动关闭后再收到 disconnect 不再排期
      lastNapLinkInstance?.emit('disconnect')
      expect(scheduledDelays).toEqual([5_000, 5_000])
    }
    finally {
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
    }
  })
})
