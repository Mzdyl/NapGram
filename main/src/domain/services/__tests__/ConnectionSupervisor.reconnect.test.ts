import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { ConnectionSupervisor, type ConnectionSupervisorHost } from '../ConnectionSupervisor.js'

/**
 * 启动竞争回归测试。
 *
 * 线上现象：宿主重启后 NapCat 要 30s 才就绪，NapGram 的 WS 预算只有 ~15s，
 * 实例 1 被判死后 `runtimeStatus: stopped, hasQqClient: false`，15s 后 NapCat
 * 其实连上了，但没人接收这个"晚到的成功"。
 *
 * 三个场景对应任务要求：
 *  ① 首次连接失败 → 重试后成功 → 实例 running
 *  ② 全部重试失败 → failed，但实例不销毁，后台仍能把它重新拉起
 *  ③ 适配器后来连上了（online / connection:restored）→ 状态自动回到 running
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

interface FakeClient {
  login: ReturnType<typeof mock>
  isOnline: ReturnType<typeof mock>
  on: ReturnType<typeof mock>
  off: ReturnType<typeof mock>
  once: ReturnType<typeof mock>
  __handlers: Map<string, Array<(...args: any[]) => any>>
}

function makeFakeClient(): FakeClient {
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

async function emit(client: FakeClient, event: string, payload?: any) {
  for (const handler of client.__handlers.get(event) ?? []) {
    await handler(payload)
  }
}

function makeHost(overrides: Record<string, any> = {}): ConnectionSupervisorHost {
  return {
    id: 1,
    log: {
      debug: mock(),
      info: mock(),
      warn: mock(),
      error: mock(),
      trace: mock(),
    } as any,
    qq: { wsUrl: 'ws://napcat:3000' },
    isInit: false,
    isSetup: false,
    status: 'stopped',
    botSessionId: 9,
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

function statusCalls() {
  return eventPublisher.publishInstanceStatus.mock.calls.map((call: any[]) => call[0].status)
}

describe('connectionSupervisor 启动连接重试', () => {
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

  it('① 首次连接失败 → 重试后成功 → 实例 running', async () => {
    const client = makeFakeClient()
    const firstError = new Error('ConnectionError: WebSocket 错误')
    client.login.mockRejectedValueOnce(firstError).mockResolvedValue(undefined)
    qqFactory.create.mockResolvedValue(client)

    const host = makeHost()
    const sleeps: number[] = []
    supervisor = new ConnectionSupervisor(host, makeService(), {
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })

    await supervisor.login('token')

    expect(client.login).toHaveBeenCalledTimes(2)
    expect(sleeps).toEqual([3_000])
    expect(host.status).toBe('running')
    expect(host.isSetup).toBe(true)
    expect(host.qqClient).toBe(client)
    expect(supervisor.connectionPhase).toBe('connected')
    expect(statusCalls()).toContain('running')

    // 重试过程要打 info：第几次 + 间隔
    const infoMessages = host.log.info.mock.calls.map((call: any[]) => String(call[0]))
    expect(infoMessages.some(message => message.includes('第 1/5 次') && message.includes('3000ms'))).toBe(true)
    // 只有连上之后才启用媒体诊断
    expect(enableDiagnostics).toHaveBeenCalledWith(client, host.log)
  })

  it('② 全部重试失败 → failed 但实例存活，后台重连成功后自动 running', async () => {
    const client = makeFakeClient()
    const lastError = new Error('ConnectionError: 连接超时 (15000ms)')
    client.login.mockRejectedValue(lastError)
    qqFactory.create.mockResolvedValue(client)

    const host = makeHost()
    supervisor = new ConnectionSupervisor(host, makeService(), {
      sleep: async () => {},
      reconnectIntervalMs: 5,
    })

    await supervisor.login('token')

    // 5 次尝试全部失败：状态是 failed/error，但实例本身还活着
    expect(client.login).toHaveBeenCalledTimes(5)
    expect(host.status).toBe('error')
    expect(supervisor.connectionPhase).toBe('failed')
    expect(host.qqClient).toBe(client)
    expect(statusCalls()).toContain('error')
    const errorCalls = eventPublisher.publishInstanceStatus.mock.calls.map((call: any[]) => call[0])
    expect(errorCalls.some((payload: any) => payload.status === 'error' && String(payload.error?.message).includes('连接超时'))).toBe(true)

    // 最终失败打 error，带最后一次错误
    const errorMessages = host.log.error.mock.calls.map((call: any[]) => String(call[0]))
    expect(errorMessages.some(message => message.includes('重试全部失败') && message.includes('连接超时'))).toBe(true)

    // 后台继续重连：NapCat 这次起来了，实例被重新拉起
    client.login.mockResolvedValue(undefined)
    await new Promise(resolve => setTimeout(resolve, 60))

    expect(client.login.mock.calls.length).toBeGreaterThan(5)
    expect(host.status).toBe('running')
    expect(supervisor.connectionPhase).toBe('connected')
    expect(statusCalls().at(-1)).toBe('running')
  })

  it('③ 适配器后来连上了（online 事件）→ 状态同步回 running', async () => {
    const client = makeFakeClient()
    client.login.mockRejectedValue(new Error('ConnectionError: WebSocket 错误'))
    qqFactory.create.mockResolvedValue(client)

    const host = makeHost()
    supervisor = new ConnectionSupervisor(host, makeService(), {
      sleep: async () => {},
      connectRetry: { maxAttempts: 2, delaysMs: [1] },
      backgroundReconnect: false,
    })

    await supervisor.login('token')
    expect(host.status).toBe('error')
    expect(host.isSetup).toBe(false)

    // NapCat 过了 30s 才真正连上：适配器发出 online
    await emit(client, 'online')

    expect(host.status).toBe('running')
    expect(host.isSetup).toBe(true)
    expect(supervisor.connectionPhase).toBe('connected')
    expect(statusCalls().at(-1)).toBe('running')
  })

  it('③ connection:restored 也会把状态同步回 running', async () => {
    const client = makeFakeClient()
    client.login.mockRejectedValue(new Error('ConnectionError: WebSocket 错误'))
    qqFactory.create.mockResolvedValue(client)

    const host = makeHost()
    supervisor = new ConnectionSupervisor(host, makeService(), {
      sleep: async () => {},
      connectRetry: { maxAttempts: 1, delaysMs: [1] },
      backgroundReconnect: false,
    })

    await supervisor.login('token')
    expect(host.status).toBe('error')

    await emit(client, 'connection:restored', { timestamp: 123 })

    expect(host.status).toBe('running')
    expect(statusCalls().at(-1)).toBe('running')
  })

  it('配置类错误不重试，直接失败', async () => {
    const client = makeFakeClient()
    client.login.mockRejectedValue(new Error('NapCat WebSocket 地址未配置'))
    qqFactory.create.mockResolvedValue(client)

    const host = makeHost()
    supervisor = new ConnectionSupervisor(host, makeService(), {
      sleep: async () => {},
    })

    await expect(supervisor.login('token')).rejects.toThrow('未配置')
    expect(client.login).toHaveBeenCalledTimes(1)
  })

  it('NapCatAdapter 不启动竞争的 60s 后台重连循环，等待 NapLink 事件恢复', async () => {
    const client = makeFakeClient() as any
    client.clientType = 'napcat'
    client.login.mockRejectedValue(new Error('ConnectionError: 连接超时 (15000ms)'))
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

    // 等多个重连周期：不该额外调 client.login()
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(client.login).toHaveBeenCalledTimes(1)

    // NapLink 恢复后发 connection:restored → 回到 running
    await emit(client, 'connection:restored', { timestamp: 999 })
    expect(host.status).toBe('running')
    expect(supervisor.connectionPhase).toBe('connected')
  })

  it('NapCatAdapter 未显式覆盖 connectRetry 时：非认证失败只调用 1 次 login()，401 认证失败仍重试 2 次并停手', async () => {
    // 场景 A：非认证错误（NapCat 离线等扫码），不重复跑外层 3s/6s/12s/24s 重试
    const offlineClient = makeFakeClient() as any
    offlineClient.clientType = 'napcat'
    offlineClient.login.mockRejectedValue(new Error('ConnectionError: WebSocket 连接被拒绝'))
    qqFactory.create.mockResolvedValue(offlineClient)

    const sleeps: number[] = []
    const hostA = makeHost()
    supervisor = new ConnectionSupervisor(hostA, makeService(), {
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      reconnectIntervalMs: 5,
    })

    await supervisor.login('token')
    expect(offlineClient.login).toHaveBeenCalledTimes(1)
    expect(sleeps).toEqual([])
    expect(hostA.status).toBe('error')
    expect(supervisor.connectionPhase).toBe('failed')
    await supervisor.disposeRuntimeResources()

    // 场景 B：401 认证错误，即使对 napcat 也仍验证 AUTH_CONNECT_MAX_ATTEMPTS (2) 次并 logout 停手
    const authClient = makeFakeClient() as any
    authClient.clientType = 'napcat'
    authClient.logout = mock().mockResolvedValue(undefined)
    authClient.login.mockRejectedValue(Object.assign(new Error('WebSocket 错误'), {
      name: 'ConnectionError',
      code: 'E_CONNECTION',
      details: { code: 401, reason: 'Unauthorized' },
    }))
    qqFactory.create.mockResolvedValue(authClient)

    const authSleeps: number[] = []
    const hostB = makeHost()
    supervisor = new ConnectionSupervisor(hostB, makeService(), {
      sleep: async (ms) => {
        authSleeps.push(ms)
      },
      reconnectIntervalMs: 5,
    })

    await supervisor.login('token')
    expect(authClient.login).toHaveBeenCalledTimes(2)
    expect(authClient.logout).toHaveBeenCalledTimes(1)
    expect(authSleeps).toEqual([3_000])
    expect(hostB.status).toBe('error')
    expect(supervisor.connectionPhase).toBe('failed')
  })
})
