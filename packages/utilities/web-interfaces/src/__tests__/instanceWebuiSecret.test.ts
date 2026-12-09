import { beforeEach, describe, expect, it, mock } from 'bun:test'
import Fastify from 'fastify'

const logAuditMock = mock(async () => {})

const state: {
  instances: any[]
  instanceRow: any
  qqBots: any[]
  insertedQqBots: any[]
  updatedQqBots: any[]
} = {
  instances: [],
  instanceRow: null,
  qqBots: [],
  insertedQqBots: [],
  updatedQqBots: [],
}

mock.module('@napgram/auth-kit', () => ({
  requirePermission: () => async (request: any) => {
    request.auth = { userId: 1 }
  },
  AuthService: { logAudit: logAuditMock },
}))

mock.module('../runtime-context.js', () => ({
  createInstanceRuntimeContext: () => ({
    getInstance: () => undefined,
    listInstances: () => [],
    describeInstance: (instance: any, extra?: Record<string, unknown>) => ({ ...instance, ...extra }),
    syncInstance: async () => {},
    reloadForwardMap: async () => {},
    startUserBot: async () => false,
    stopUserBot: async () => false,
  }),
}))

mock.module('../web-deps.js', () => {
  class ApiResponse {
    static success(data?: unknown, message?: string) {
      return { success: true as const, data, message }
    }

    static error(message: string, error?: unknown) {
      return { success: false as const, message, error }
    }

    static paginated(items: unknown[], total: number, page: number, pageSize: number) {
      return { success: true as const, items, total, page, pageSize }
    }
  }

  const table = (name: string) => ({
    __table: name,
    id: `${name}.id`,
    instanceId: `${name}.instanceId`,
    botSessionId: `${name}.botSessionId`,
    userSessionId: `${name}.userSessionId`,
  })

  const builder = (rows: () => any[]) => Object.assign(Promise.resolve().then(() => rows()), {
    limit: async () => rows(),
    returning: async () => rows(),
    groupBy: async () => rows(),
  })

  return {
    ApiResponse,
    runtimeFileIO: {
      stat: async () => { throw new Error('ENOENT') },
      unlink: async () => {},
    },
    db: {
      select: () => ({
        from: (t: any) => Object.assign(
          builder(() => (t.__table === 'instance' ? [{ value: state.instances.length }] : [])),
          { where: () => builder(() => []) },
        ),
      }),
      insert: (t: any) => ({
        values: (values: any) => ({
          returning: async () => {
            if (t.__table === 'qqBot') {
              const row = { id: 100 + state.insertedQqBots.length, ...values }
              state.insertedQqBots.push(values)
              return [row]
            }
            if (t.__table === 'instance') {
              return [{ id: 10, ...values }]
            }
            return [{ id: 1, ...values }]
          },
        }),
      }),
      update: (t: any) => ({
        set: (values: any) => ({
          where: () => Object.assign(
            Promise.resolve().then(() => {
              if (t.__table === 'qqBot') {
                state.updatedQqBots.push(values)
              }
            }),
            {
              returning: async () => {
                if (t.__table === 'instance') {
                  return [{ id: 10, owner: 123n, workMode: 'group', ...values }]
                }
                return []
              },
            },
          ),
        }),
      }),
      query: {
        instance: {
          findMany: async () => state.instances,
          findFirst: async () => state.instanceRow,
        },
        qqBot: {
          findMany: async () => state.qqBots,
        },
      },
    },
    schema: {
      instance: table('instance'),
      forwardPair: table('forwardPair'),
      session: table('session'),
      qqBot: table('qqBot'),
    },
    env: {},
    eq: (left: any, right: any) => ({ left, right }),
    inArray: (left: any, right: any) => ({ left, right }),
    or: (...conditions: any[]) => ({ conditions }),
    desc: (value: any) => value,
    count: () => 'count',
    getSystemOwners: () => ({}),
  }
})

const { default: instancesRoutes } = await import('../instances.js')

async function buildApp() {
  const app = Fastify()
  await app.register(instancesRoutes)
  await app.ready()
  return app
}

describe('instances API — webuiUrl / webuiToken persistence and secret masking', () => {
  beforeEach(() => {
    logAuditMock.mockClear()
    state.instances = []
    state.instanceRow = null
    state.qqBots = []
    state.insertedQqBots = []
    state.updatedQqBots = []
  })

  it('masks webuiToken and exposes hasWebuiToken on GET /api/admin/instances and GET /api/admin/instances/:id', async () => {
    const instWithToken = {
      id: 1,
      owner: 12345n,
      workMode: 'group',
      forwardPairs: [],
      qqBot: {
        id: 11,
        type: 'napcat',
        uin: 999n,
        wsUrl: 'ws://127.0.0.1:3001',
        wsToken: 'ws-secret',
        webuiUrl: 'http://127.0.0.1:6099',
        webuiToken: 'top-secret-token',
      },
    }
    const instWithoutToken = {
      id: 2,
      owner: 12345n,
      workMode: 'group',
      forwardPairs: [],
      qqBot: {
        id: 12,
        type: 'napcat',
        uin: 888n,
        wsUrl: 'ws://127.0.0.1:3002',
        webuiUrl: 'http://127.0.0.1:6098',
        webuiToken: '   ',
      },
    }
    state.instances = [instWithToken, instWithoutToken]
    state.instanceRow = instWithToken

    const app = await buildApp()

    const listRes = await app.inject({ method: 'GET', url: '/api/admin/instances' })
    expect(listRes.statusCode).toBe(200)
    const listBody = listRes.json()
    expect(listBody.items[0].qqBot.webuiUrl).toBe('http://127.0.0.1:6099')
    expect(listBody.items[0].qqBot.webuiToken).toBeNull()
    expect(listBody.items[0].qqBot.hasWebuiToken).toBe(true)
    expect(listBody.items[1].qqBot.webuiToken).toBeNull()
    expect(listBody.items[1].qqBot.hasWebuiToken).toBe(false)

    const detailRes = await app.inject({ method: 'GET', url: '/api/admin/instances/1' })
    expect(detailRes.statusCode).toBe(200)
    const detailBody = detailRes.json()
    expect(detailBody.data.qqBot.webuiUrl).toBe('http://127.0.0.1:6099')
    expect(detailBody.data.qqBot.webuiToken).toBeNull()
    expect(detailBody.data.qqBot.hasWebuiToken).toBe(true)

    await app.close()
  })

  it('persists webuiUrl and webuiToken on POST /api/admin/instances and POST /api/admin/qqbots', async () => {
    const app = await buildApp()

    const postInst = await app.inject({
      method: 'POST',
      url: '/api/admin/instances',
      payload: {
        owner: '12345',
        qqBot: {
          type: 'napcat',
          wsUrl: 'ws://127.0.0.1:3001',
          webuiUrl: 'http://127.0.0.1:6099',
          webuiToken: 'secret-1',
        },
      },
    })
    expect(postInst.statusCode).toBe(200)
    expect(state.insertedQqBots[0]).toMatchObject({
      webuiUrl: 'http://127.0.0.1:6099',
      webuiToken: 'secret-1',
    })

    const postBot = await app.inject({
      method: 'POST',
      url: '/api/admin/qqbots',
      payload: {
        type: 'napcat',
        wsUrl: 'ws://127.0.0.1:3001',
        webuiUrl: 'http://127.0.0.1:6099',
        webuiToken: 'secret-2',
      },
    })
    expect(postBot.statusCode).toBe(200)
    expect(state.insertedQqBots[1]).toMatchObject({
      webuiUrl: 'http://127.0.0.1:6099',
      webuiToken: 'secret-2',
    })
    const postBotBody = postBot.json()
    expect(postBotBody.data.webuiUrl).toBe('http://127.0.0.1:6099')
    expect(postBotBody.data.webuiToken).toBeNull()
    expect(postBotBody.data.hasWebuiToken).toBe(true)

    await app.close()
  })

  it('persists webuiUrl/webuiToken on PUT when provided and preserves them when omitted', async () => {
    state.instanceRow = { id: 10, qqBotId: 55 }
    const app = await buildApp()

    const putWithValues = await app.inject({
      method: 'PUT',
      url: '/api/admin/instances/10',
      payload: {
        qqBot: {
          type: 'napcat',
          wsUrl: 'ws://127.0.0.1:3001',
          webuiUrl: 'http://127.0.0.1:6099',
          webuiToken: 'new-secret',
        },
      },
    })
    expect(putWithValues.statusCode).toBe(200)
    expect(state.updatedQqBots[0]).toMatchObject({
      webuiUrl: 'http://127.0.0.1:6099',
      webuiToken: 'new-secret',
    })
    // Audit log should not contain plaintext webuiToken
    const auditDetails = (logAuditMock.mock.calls[0] as any[])[4]
    expect(auditDetails.qqBot.webuiToken).toBeNull()
    expect(auditDetails.qqBot.hasWebuiToken).toBe(true)

    const putWithoutToken = await app.inject({
      method: 'PUT',
      url: '/api/admin/instances/10',
      payload: {
        qqBot: {
          type: 'napcat',
          wsUrl: 'ws://127.0.0.1:3001',
          webuiToken: '',
        },
      },
    })
    expect(putWithoutToken.statusCode).toBe(200)
    expect('webuiToken' in state.updatedQqBots[1]).toBe(false)
    expect('webuiUrl' in state.updatedQqBots[1]).toBe(false)

    await app.close()
  })

  it('persists wsToken / officialAppId / officialAppSecret on POST/PUT without clobbering secrets when omitted, and returns 500 on unexpected PUT failure', async () => {
    state.instanceRow = { id: 10, qqBotId: 55 }
    const app = await buildApp()

    const postRes = await app.inject({
      method: 'POST',
      url: '/api/admin/instances',
      payload: {
        owner: '12345',
        qqBot: {
          type: 'napcat',
          wsUrl: 'ws://127.0.0.1:3001',
          wsToken: 'ws-secret-1',
          officialAppId: 'app-1',
          officialAppSecret: 'app-sec-1',
        },
      },
    })
    expect(postRes.statusCode).toBe(200)
    expect(state.insertedQqBots[0]).toMatchObject({
      wsToken: 'ws-secret-1',
      officialAppId: 'app-1',
      officialAppSecret: 'app-sec-1',
    })

    const putWithSecrets = await app.inject({
      method: 'PUT',
      url: '/api/admin/instances/10',
      payload: {
        qqBot: {
          type: 'qqofficial',
          wsToken: 'ws-secret-2',
          officialAppId: 'app-2',
          officialAppSecret: 'app-sec-2',
        },
      },
    })
    expect(putWithSecrets.statusCode).toBe(200)
    expect(state.updatedQqBots[0]).toMatchObject({
      wsToken: 'ws-secret-2',
      officialAppId: 'app-2',
      officialAppSecret: 'app-sec-2',
    })

    const putOmitSecrets = await app.inject({
      method: 'PUT',
      url: '/api/admin/instances/10',
      payload: {
        qqBot: {
          type: 'qqofficial',
          wsToken: null,
          officialAppSecret: '',
        },
      },
    })
    expect(putOmitSecrets.statusCode).toBe(200)
    expect('wsToken' in state.updatedQqBots[1]).toBe(false)
    expect('officialAppSecret' in state.updatedQqBots[1]).toBe(false)

    // Unexpected error in PUT returns 500 (not 404)
    logAuditMock.mockRejectedValueOnce(new Error('audit db down'))
    const putErr = await app.inject({
      method: 'PUT',
      url: '/api/admin/instances/10',
      payload: { workMode: 'group' },
    })
    expect(putErr.statusCode).toBe(500)

    await app.close()
  })
})
