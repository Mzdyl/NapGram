import { beforeEach, describe, expect, it, mock } from 'bun:test'
import Fastify from 'fastify'
import registerInstanceRoutes from '../instances.js'

/**
 * 覆盖 per-instance userbot 的二维码登录：
 *  ① POST /login/qr 返回 tg://login?token=... 的 qrUrl
 *  ② 状态机 waiting-qr → waiting-password
 *  ③ 2FA 密码提交后 ready，并拉起 userbot（无 2FA 时直接 ready）
 *  ④ 二维码过期后 mtcute 回调新 url，状态端点返回最新一份
 */

const QR_TOKEN_ONE = 'tg://login?token=TOKEN_ONE'
const QR_TOKEN_TWO = 'tg://login?token=TOKEN_TWO'
const EXPIRES_ONE = new Date('2026-01-01T00:02:00.000Z')
const EXPIRES_TWO = new Date('2026-01-01T00:04:00.000Z')

const connectWithQrMock = mock()
const factoryConnectMock = mock()
const startUserBotMock = mock(async () => true)
const syncInstanceMock = mock(async () => {})

mock.module('@napgram/auth-kit', () => ({
  requirePermission: () => async () => {},
}))

mock.module('../runtime-context.js', () => ({
  createInstanceRuntimeContext: () => ({
    getInstance: () => undefined,
    listInstances: () => [],
    describeInstance: (instance: any) => instance,
    syncInstance: syncInstanceMock,
    reloadForwardMap: async () => {},
    startUserBot: startUserBotMock,
    stopUserBot: async () => true,
  }),
}))

const dbState: {
  instanceRow: any
  insertedSessions: any[]
  updatedInstance: any
} = {
  instanceRow: null,
  insertedSessions: [],
  updatedInstance: null,
}

mock.module('../web-deps.js', () => {
  class ApiResponse {
    static success(data?: unknown, message?: string) {
      return { success: true as const, data, message }
    }

    static error(message: string, error?: unknown) {
      return { success: false as const, message, error }
    }
  }

  return {
    ApiResponse,
    db: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => (dbState.instanceRow ? [dbState.instanceRow] : []),
          }),
        }),
      }),
      insert: () => ({
        values: (values: any) => ({
          returning: async () => {
            dbState.insertedSessions.push(values)
            return [{ id: 99 }]
          },
        }),
      }),
      update: () => ({
        set: (values: any) => ({
          where: async () => {
            dbState.updatedInstance = values
            return []
          },
        }),
      }),
    },
    schema: { instance: { id: 'instance.id' }, session: { id: 'session.id' } },
    env: {},
    eq: (left: any, right: any) => ({ left, right }),
    inArray: (left: any, right: any) => ({ left, right }),
    desc: (value: any) => value,
    count: (value: any) => value,
    getSystemOwners: () => ({}),
  }
})

mock.module('@napgram/telegram-client', () => ({
  default: { connectWithQr: connectWithQrMock },
  telegramClientFactory: { connect: factoryConnectMock },
}))

const INSTANCE_ID = 1

const createApp = async () => {
  const app = Fastify()
  await registerInstanceRoutes(app)
  await app.ready()
  return app
}

const readStatus = async (app: any) => {
  const response = await app.inject({
    method: 'GET',
    url: `/api/admin/instances/${INSTANCE_ID}/userbot/login/status`,
  })
  return { statusCode: response.statusCode, body: JSON.parse(response.payload) }
}

const waitForStatus = async (app: any, expected: string, attempts = 100) => {
  for (let i = 0; i < attempts; i++) {
    const { body } = await readStatus(app)
    if (body.status === expected) {
      return body
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`login status never became ${expected}`)
}

describe('userbot QR login routes', () => {
  beforeEach(() => {
    connectWithQrMock.mockReset()
    factoryConnectMock.mockReset()
    startUserBotMock.mockReset()
    startUserBotMock.mockImplementation(async () => true)
    syncInstanceMock.mockReset()
    syncInstanceMock.mockImplementation(async () => {})
    dbState.instanceRow = { id: INSTANCE_ID, workMode: 'personal', userSessionId: 7 }
    dbState.insertedSessions = []
    dbState.updatedInstance = null
  })

  it('① 返回 qrUrl 与过期时间', async () => {
    connectWithQrMock.mockImplementation((options: any) => {
      options.qrCodeHandler(QR_TOKEN_ONE, EXPIRES_ONE)
      return new Promise(() => {})
    })

    const app = await createApp()
    const response = await app.inject({
      method: 'POST',
      url: `/api/admin/instances/${INSTANCE_ID}/userbot/login/qr`,
    })

    const body = JSON.parse(response.payload)
    expect(response.statusCode).toBe(200)
    expect(body.success).toBe(true)
    expect(body.status).toBe('waiting-qr')
    expect(body.mode).toBe('qr')
    expect(body.qrUrl).toBe(QR_TOKEN_ONE)
    expect(body.qrExpiresAt).toBe(EXPIRES_ONE.toISOString())
    expect(connectWithQrMock).toHaveBeenCalledTimes(1)
    expect(connectWithQrMock.mock.calls[0][0].sessionId).toBe(7)

    await app.close()
  })

  it('② 状态从 waiting-qr 流转到 waiting-password', async () => {
    let releasePassword = () => {}
    const passwordGate = new Promise<void>((resolve) => {
      releasePassword = resolve
    })

    connectWithQrMock.mockImplementation((options: any) => {
      options.qrCodeHandler(QR_TOKEN_ONE, EXPIRES_ONE)
      return (async () => {
        await passwordGate
        await options.password()
        return { sessionId: options.sessionId }
      })()
    })

    const app = await createApp()
    await app.inject({
      method: 'POST',
      url: `/api/admin/instances/${INSTANCE_ID}/userbot/login/qr`,
    })

    expect((await readStatus(app)).body.status).toBe('waiting-qr')

    releasePassword()
    const waitingPassword = await waitForStatus(app, 'waiting-password')
    expect(waitingPassword.qrUrl).toBe(QR_TOKEN_ONE)
    expect(waitingPassword.mode).toBe('qr')

    await app.close()
  })

  it('③ 提交 2FA 密码后 ready 并拉起 userbot', async () => {
    connectWithQrMock.mockImplementation((options: any) => {
      options.qrCodeHandler(QR_TOKEN_ONE, EXPIRES_ONE)
      return (async () => {
        const password = await options.password()
        return { sessionId: options.sessionId, password }
      })()
    })

    const app = await createApp()
    await app.inject({
      method: 'POST',
      url: `/api/admin/instances/${INSTANCE_ID}/userbot/login/qr`,
    })

    await waitForStatus(app, 'waiting-password')

    const response = await app.inject({
      method: 'POST',
      url: `/api/admin/instances/${INSTANCE_ID}/userbot/login/password`,
      payload: { password: 's3cret' },
    })

    const body = JSON.parse(response.payload)
    expect(response.statusCode).toBe(200)
    expect(body.success).toBe(true)
    expect(body.status).toBe('ready')
    expect(syncInstanceMock).toHaveBeenCalledWith(INSTANCE_ID, { userSessionId: 7 })

    const finalStatus = await readStatus(app)
    expect(finalStatus.body.status).toBe('ready')

    await app.close()
  }, 15_000)

  it('③b 账号无 2FA 时扫描后直接 ready', async () => {
    connectWithQrMock.mockImplementation((options: any) => {
      options.qrCodeHandler(QR_TOKEN_ONE, EXPIRES_ONE)
      return Promise.resolve({ sessionId: options.sessionId })
    })

    const app = await createApp()
    await app.inject({
      method: 'POST',
      url: `/api/admin/instances/${INSTANCE_ID}/userbot/login/qr`,
    })

    const status = await waitForStatus(app, 'ready')
    expect(status.qrUrl).toBe(QR_TOKEN_ONE)
    expect(syncInstanceMock).toHaveBeenCalledWith(INSTANCE_ID, { userSessionId: 7 })

    await app.close()
  })

  it('④ 二维码过期后返回刷新出的最新 url', async () => {
    connectWithQrMock.mockImplementation((options: any) => {
      options.qrCodeHandler(QR_TOKEN_ONE, EXPIRES_ONE)
      return (async () => {
        // 模拟 token 过期，mtcute 回调新的二维码
        await new Promise(resolve => setTimeout(resolve, 400))
        options.qrCodeHandler(QR_TOKEN_TWO, EXPIRES_TWO)
        await new Promise(() => {})
      })()
    })

    const app = await createApp()
    const first = JSON.parse((await app.inject({
      method: 'POST',
      url: `/api/admin/instances/${INSTANCE_ID}/userbot/login/qr`,
    })).payload)
    expect(first.qrUrl).toBe(QR_TOKEN_ONE)

    let latest = first
    for (let i = 0; i < 100 && latest.qrUrl !== QR_TOKEN_TWO; i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
      latest = (await readStatus(app)).body
    }

    expect(latest.status).toBe('waiting-qr')
    expect(latest.qrUrl).toBe(QR_TOKEN_TWO)
    expect(latest.qrExpiresAt).toBe(EXPIRES_TWO.toISOString())

    await app.close()
  })

  it('手机号登录路径保持原样（waiting-code → 成功后清理状态）', async () => {
    factoryConnectMock.mockImplementation(async () => ({ sessionId: 7 }))

    const app = await createApp()
    const login = await app.inject({
      method: 'POST',
      url: `/api/admin/instances/${INSTANCE_ID}/userbot/login`,
      payload: { phone: '+10000000000' },
    })
    expect(JSON.parse(login.payload).status).toBe('waiting-code')

    for (let i = 0; i < 100 && syncInstanceMock.mock.calls.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(syncInstanceMock).toHaveBeenCalledWith(INSTANCE_ID, { userSessionId: 7 })

    // 既有手机号流程成功后仍会删除 pendingLogins → status 回到 idle
    const status = (await readStatus(app)).body
    expect(status.status).toBe('idle')
    expect(status.qrUrl).toBeNull()

    await app.close()
  })

  it('⑤ 重新请求二维码会中断上一次登录并返回新码', async () => {
    const abortedSignals: AbortSignal[] = []

    connectWithQrMock.mockImplementationOnce((options: any) => {
      abortedSignals.push(options.abortSignal)
      options.qrCodeHandler(QR_TOKEN_ONE, EXPIRES_ONE)
      return new Promise(() => {})
    })
    connectWithQrMock.mockImplementationOnce((options: any) => {
      options.qrCodeHandler(QR_TOKEN_TWO, EXPIRES_TWO)
      return new Promise(() => {})
    })

    const app = await createApp()
    const first = JSON.parse((await app.inject({
      method: 'POST',
      url: `/api/admin/instances/${INSTANCE_ID}/userbot/login/qr`,
    })).payload)
    expect(first.qrUrl).toBe(QR_TOKEN_ONE)

    const second = JSON.parse((await app.inject({
      method: 'POST',
      url: `/api/admin/instances/${INSTANCE_ID}/userbot/login/qr`,
    })).payload)

    expect(connectWithQrMock).toHaveBeenCalledTimes(2)
    expect(abortedSignals[0].aborted).toBe(true)
    expect(second.status).toBe('waiting-qr')
    expect(second.qrUrl).toBe(QR_TOKEN_TWO)
    expect((await readStatus(app)).body.qrUrl).toBe(QR_TOKEN_TWO)

    await app.close()
  })

  it('非 personal 实例拒绝二维码登录', async () => {
    dbState.instanceRow = { id: INSTANCE_ID, workMode: 'public', userSessionId: null }

    const app = await createApp()
    const response = await app.inject({
      method: 'POST',
      url: `/api/admin/instances/${INSTANCE_ID}/userbot/login/qr`,
    })

    expect(response.statusCode).toBe(400)
    expect(JSON.parse(response.payload).success).toBe(false)
    expect(connectWithQrMock).not.toHaveBeenCalled()

    await app.close()
  })
})
