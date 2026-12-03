import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { ConnectionSupervisor, type ConnectionSupervisorHost } from '../ConnectionSupervisor.js'

/**
 * 401 / token 不匹配的回归测试。
 *
 * 线上现象：NapCat 重启后 token 变了（或 wsToken 配错），适配器握手被拒。旧实现
 * 只把 `未配置|未指定` 当永久错误，401 被当成瞬时错误 → 永远重试；加上
 * `NapCatAdapter` 把退避压平成固定 5s，就是"每 5 秒刷一条 warn，永不退避"。
 *
 * 这里锁住：
 *  ① 连续 401 → 试满 `AUTH_CONNECT_MAX_ATTEMPTS` 次就停，打一条"检查 wsToken"的 error，
 *     **不再安排后台重连**；
 *  ② 只失败一次的认证错误仍可重试成功（反向代理重启期间会发生）；
 *  ③ 后台重连撞上 401 也一样停手。
 */

const qqFactory = { create: mock() }
const tgFactory = {
  create: mock(),
  connect: mock(),
}
const forwardMapLoad = mock()
const bridgeQQEvents = mock()
const enableDiagnostics = mock()
const eventPublisher = {
  publishInstanceStatus: mock().mockResolvedValue(undefined),
  publishNotice: mock().mockResolvedValue(undefined),
}

mock.module('@napgram/env-kit', () => ({
  env: {
    TG_BOT_TOKEN: '',
    NAPCAT_WS_URL: '',
    DATA_DIR: '/tmp',
    CACHE_DIR: '/tmp/cache',
  },
}))

mock.module('@napgram/logger-kit', () => ({
  getLogger: mock(() => ({
    debug: mock(),
    info: mock(),
    warn: mock(),
    error: mock(),
    trace: mock(),
  })),
  telemetry: { captureException: mock() },
}))

mock.module('@napgram/message-kit', () => ({
  messageConverter: { setInstance: mock() },
}))

mock.module('@napgram/plugin-kit', () => ({
  getEventPublisher: mock(() => eventPublisher),
}))

mock.module('../../../infrastructure/clients/qq', () => ({
  qqClientFactory: qqFactory,
}))

mock.module('../../../infrastructure/clients/telegram', () => ({
  telegramClientFactory: tgFactory,
}))

mock.module('../../models/services/QQEventBridge.js', () => ({
  bridgeQQEvents,
}))

mock.module('../../models/services/QQMediaDiagnostics.js', () => ({
  enableQQMediaDownloadDiagnostics: enableDiagnostics,
}))

mock.module('@napgram/db-kit', () => ({
  ForwardMap: { load: forwardMapLoad },
}))

/** 401 的典型形态：NapLink 把它裹在 `details` 里，message 只有 "WebSocket 错误"。 */
function unauthorizedError() {
  return Object.assign(new Error('WebSocket 错误'), {
    name: 'ConnectionError',
    code: 'E_CONNECTION',
    details: { code: 401, reason: 'Unauthorized' },
  })
}

function makeFakeClient() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>()
  return {
    login: mock().mockResolvedValue(undefined),
    isOnline: mock().mockResolvedValue(true),
    on: mock((event: string, handler: (...args: any[]) => any) => {
      if (!handlers.has(event))
        handlers.set(event, [])
      handlers.get(event)!.push(handler)
    }),
    off: mock(),
    once: mock(),
    __handlers: handlers,
  } as any
}

function makeHost(overrides: Record<string, any> = {}): ConnectionSupervisorHost {
  return {
    id: 3,
    log: {
      debug: mock(),
      info: mock(),
      warn: mock(),
      error: mock(),
      trace: mock(),
    } as any,
    qq: { wsUrl: 'ws://napcat:3000/?access_token=secret' },
    isInit: false,
    isSetup: false,
    status: 'stopped',
    botSessionId: 9,
    owner: 100,
    flags: 0,
    hasConfiguredWorkMode: mock().mockReturnValue(true),
    startUserBot: mock().mockResolvedValue(undefined),
    stopUserBot: mock().mockResolvedValue(undefined),
    workMode: 'group',
    ...overrides,
  } as any
}

function makeService() {
  return {
    initIfNeeded: mock().mockResolvedValue(undefined),
    stop: mock().mockResolvedValue(undefined),
  } as any
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('connectionSupervisor 认证类失败', () => {
  let supervisor: ConnectionSupervisor | undefined

  beforeEach(() => {
    supervisor = undefined
    qqFactory.create.mockReset()
    tgFactory.create.mockReset()
    tgFactory.connect.mockReset()
    forwardMapLoad.mockReset().mockResolvedValue({})
    bridgeQQEvents.mockReset()
    enableDiagnostics.mockReset()
    eventPublisher.publishInstanceStatus.mockReset().mockResolvedValue(undefined)
    eventPublisher.publishNotice.mockReset().mockResolvedValue(undefined)
    tgFactory.connect.mockResolvedValue({ sessionId: 9 })
  })

  afterEach(async () => {
    await supervisor?.disposeRuntimeResources()
  })

  it('① 连续 401 → 只试 2 次就停，打一条检查 wsToken 的 error，不再后台重连', async () => {
    const client = makeFakeClient()
    client.logout = mock().mockResolvedValue(undefined)
    client.login.mockRejectedValue(unauthorizedError())
    qqFactory.create.mockResolvedValue(client)

    const host = makeHost()
    const sleeps: number[] = []
    supervisor = new ConnectionSupervisor(host, makeService(), {
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      reconnectIntervalMs: 5,
    })

    await supervisor.login('token')

    expect(client.login).toHaveBeenCalledTimes(2)
    expect(client.logout).toHaveBeenCalledTimes(1)
    // 只等一次 3s 重试第 2 次，然后停手：不会跑满 3/6/12/24 的 5 次调度
    expect(sleeps).toEqual([3_000])
    expect(host.status).toBe('error')
    expect(supervisor.connectionPhase).toBe('failed')

    const errorMessages = host.log.error.mock.calls.map((call: any[]) => String(call[0]))
    const authError = errorMessages.find(message => message.includes('认证失败'))
    expect(authError).toBeDefined()
    expect(authError).toContain('wsToken')
    // 日志里不能把 token 原样打出来
    expect(authError).toContain('access_token=***')
    expect(authError).not.toContain('secret')

    // 不再刷"每 5 秒一条 warn"：等一段时间也没有新的登录尝试
    await wait(40)
    expect(client.login).toHaveBeenCalledTimes(2)
    // 认证失败不启动账号巡检
    expect(supervisor.healthMonitor.started).toBe(false)
  })

  it('② 只失败一次的认证错误仍可重试成功（反向代理重启场景）', async () => {
    const client = makeFakeClient()
    client.login.mockRejectedValueOnce(unauthorizedError()).mockResolvedValue(undefined)
    qqFactory.create.mockResolvedValue(client)

    const host = makeHost()
    supervisor = new ConnectionSupervisor(host, makeService(), {
      sleep: async () => {},
    })

    await supervisor.login('token')

    expect(client.login).toHaveBeenCalledTimes(2)
    expect(host.status).toBe('running')
    expect(supervisor.connectionPhase).toBe('connected')
    expect(host.log.warn.mock.calls.map((call: any[]) => String(call[0])).some(
      message => message.includes('认证类') && message.includes('1/2'),
    )).toBe(true)
    // 连上之后账号巡检才开始
    expect(supervisor.healthMonitor.started).toBe(true)
  })

  it('③ 后台重连撞上 401 → 也只再试一次就停', async () => {
    const client = makeFakeClient()
    client.login.mockRejectedValue(new Error('连接超时 (15000ms)'))
    qqFactory.create.mockResolvedValue(client)

    const host = makeHost()
    supervisor = new ConnectionSupervisor(host, makeService(), {
      sleep: async () => {},
      connectRetry: { maxAttempts: 1, delaysMs: [1] },
      reconnectIntervalMs: 5,
    })

    await supervisor.login('token')
    expect(client.login).toHaveBeenCalledTimes(1)
    expect(host.status).toBe('error')

    // NapCat 起来了，但 token 变了对不上
    client.login.mockRejectedValue(unauthorizedError())
    await wait(60)
    const afterAuth = client.login.mock.calls.length
    expect(afterAuth).toBeGreaterThanOrEqual(2)

    // 认证失败累计到阈值后停止调度：再等一轮也不会继续加
    await wait(60)
    expect(client.login.mock.calls.length).toBe(afterAuth)
    expect(supervisor.connectionPhase).toBe('failed')
    expect(host.log.error.mock.calls.map((call: any[]) => String(call[0])).some(
      message => message.includes('认证失败') && message.includes('wsToken'),
    )).toBe(true)
  })
})
