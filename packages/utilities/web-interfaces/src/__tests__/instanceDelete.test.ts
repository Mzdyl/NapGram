import { beforeEach, describe, expect, it, mock } from 'bun:test'
import Fastify from 'fastify'

/**
 * 回归：DELETE /api/admin/instances/:id 以前只删 DB 行。
 * 运行时不停（UI 说删了、实际还在转发）、Session.authKey 还在、session-<id>.db 还在。
 *
 * 现在的契约：
 *  ① 先 stop() 运行时，再删行；
 *  ② 清 Session 行 + session-<id>.db（含 -wal/-shm/-journal）；
 *  ③ 仍有配对绑定时默认拒绝（级联会带走绑定），?force=true 才连绑定一起删。
 */

const callOrder: string[] = []
const stopMock = mock(async () => {
  callOrder.push('stop')
})
const logAuditMock = mock(async () => {})
const getInstanceMock = mock((_id: number): any => undefined)

const DATA_DIR = '/tmp/napgram-instance-delete-test'

const dbState: {
  instanceRow: any
  instances: any[]
  instanceRefs: any[]
  pairCount: { value: number }[]
  pairCountByInstance: { instanceId: number, value: number }[]
  instanceTotal: { value: number }[]
  deletedInstance: any[]
  deletedSessions: any[]
  existingFiles: Set<string>
  unlinkedFiles: string[]
} = {
  instanceRow: null,
  instances: [],
  instanceRefs: [],
  pairCount: [{ value: 0 }],
  pairCountByInstance: [],
  instanceTotal: [{ value: 0 }],
  deletedInstance: [],
  deletedSessions: [],
  existingFiles: new Set(),
  unlinkedFiles: [],
}

mock.module('@napgram/auth-kit', () => ({
  requirePermission: () => async () => {},
  AuthService: { logAudit: logAuditMock },
}))

mock.module('../runtime-context.js', () => ({
  createInstanceRuntimeContext: () => ({
    getInstance: getInstanceMock,
    listInstances: () => [],
    describeInstance: (instance: any, extra?: Record<string, unknown>) => ({ ...instance, ...(extra ?? {}) }),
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
    botSessionId: `${name}.botSessionId`,
    userSessionId: `${name}.userSessionId`,
    instanceId: `${name}.instanceId`,
  })

  const builder = (rows: () => any[]) => {
    const resolve = () => Promise.resolve(rows())
    return {
      limit: async () => rows(),
      returning: async () => rows(),
      groupBy: async () => rows(),
      then: (onFulfilled: any, onRejected: any) => resolve().then(onFulfilled, onRejected),
      catch: (onRejected: any) => resolve().catch(onRejected),
      finally: (onFinally: any) => resolve().finally(onFinally),
    }
  }

  return {
    ApiResponse,
    runtimeFileIO: {
      stat: async (path: string) => {
        if (!dbState.existingFiles.has(path))
          throw new Error(`ENOENT: ${path}`)
        return {}
      },
      unlink: async (path: string) => {
        dbState.unlinkedFiles.push(path)
        dbState.existingFiles.delete(path)
      },
    },
    db: {
      select: (fields?: any) => ({
        from: (t: any) => ({
          ...builder(() => {
            if (t.__table === 'instance')
              return dbState.instanceTotal
            return []
          }),
          where: () => builder(() => {
            if (t.__table === 'instance')
              return fields ? dbState.instanceRefs : dbState.instances
            if (t.__table === 'forwardPair')
              return fields && 'instanceId' in fields ? dbState.pairCountByInstance : dbState.pairCount
            return []
          }),
        }),
      }),
      delete: (t: any) => ({
        where: () => builder(() => {
          if (t.__table === 'instance') {
            callOrder.push('delete-instance')
            return dbState.deletedInstance
          }
          return dbState.deletedSessions
        }),
      }),
      query: { instance: { findFirst: async () => dbState.instanceRow, findMany: async () => dbState.instances } },
    },
    schema: {
      instance: table('instance'),
      forwardPair: table('forwardPair'),
      session: table('session'),
      qqBot: table('qqBot'),
    },
    env: { DATA_DIR },
    eq: (left: any, right: any) => ({ left, right }),
    inArray: (left: any, right: any) => ({ left, right }),
    or: (...conditions: any[]) => ({ conditions }),
    desc: (value: any) => value,
    count: () => 'count(*)',
    getSystemOwners: () => ({}),
  }
})

const registerInstanceRoutes = (await import('../instances.js')).default
const { cleanupInstanceSessions, stopInstanceRuntime } = await import('../instances.js')

const INSTANCE_ID = 1

const createApp = async () => {
  const app = Fastify()
  app.addHook('onRequest', async (request) => {
    (request as any).auth = { userId: 1 }
  })
  await registerInstanceRoutes(app as any)
  await app.ready()
  return app
}

const deleteInstance = async (query = '') => {
  const app = await createApp()
  const response = await app.inject({
    method: 'DELETE',
    url: `/api/admin/instances/${INSTANCE_ID}${query}`,
  })
  await app.close()
  return { statusCode: response.statusCode, body: JSON.parse(response.payload) }
}

describe('DELETE /api/admin/instances/:id', () => {
  beforeEach(() => {
    callOrder.length = 0
    stopMock.mockClear()
    logAuditMock.mockClear()
    getInstanceMock.mockClear()
    dbState.instanceRow = {
      id: INSTANCE_ID,
      owner: 1n,
      workMode: 'personal',
      botSessionId: 5,
      userSessionId: 6,
      qqBotId: null,
    }
    dbState.instances = [dbState.instanceRow]
    dbState.instanceRefs = []
    dbState.pairCount = [{ value: 0 }]
    dbState.deletedInstance = [dbState.instanceRow]
    dbState.deletedSessions = []
    dbState.unlinkedFiles = []
    dbState.existingFiles = new Set([
      `${DATA_DIR}/session-5.db`,
      `${DATA_DIR}/session-5.db-wal`,
      `${DATA_DIR}/session-6.db`,
    ])
  })

  it('先停运行时再删行，并清掉 session 行与 session-<id>.db', async () => {
    getInstanceMock.mockImplementation(() => ({ stop: stopMock }))

    const { statusCode, body } = await deleteInstance()

    expect(statusCode).toBe(200)
    expect(body.success).toBe(true)
    expect(body.data.runtimeStopped).toBe(true)
    expect(body.data.removedSessions).toEqual([5, 6])
    expect(body.data.removedSessionFiles).toEqual([
      `${DATA_DIR}/session-5.db`,
      `${DATA_DIR}/session-5.db-wal`,
      `${DATA_DIR}/session-6.db`,
    ])
    // stop 必须发生在删行之前
    expect(callOrder).toEqual(['stop', 'delete-instance'])
    expect(stopMock).toHaveBeenCalledTimes(1)
    expect(logAuditMock).toHaveBeenCalledTimes(1)
  })

  it('还有配对绑定时默认拒绝删除（绑定随实例级联丢失前先让运维确认）', async () => {
    getInstanceMock.mockImplementation(() => ({ stop: stopMock }))
    dbState.pairCount = [{ value: 3 }]

    const { statusCode, body } = await deleteInstance()

    expect(statusCode).toBe(409)
    expect(body.code).toBe('INSTANCE_HAS_PAIRS')
    expect(body.pairCount).toBe(3)
    expect(body.message).toContain('3 个配对绑定')
    expect(body.message).toContain('force=true')
    expect(stopMock).not.toHaveBeenCalled()
    expect(callOrder).toEqual([])
  })

  it('?force=true 时才连配对一起删，并报告被删数量', async () => {
    getInstanceMock.mockImplementation(() => ({ stop: stopMock }))
    dbState.pairCount = [{ value: 2 }]

    const { statusCode, body } = await deleteInstance('?force=true')

    expect(statusCode).toBe(200)
    expect(body.data.removedPairs).toBe(2)
    expect(body.message).toContain('2 pair bindings removed by cascade')
    expect(callOrder).toEqual(['stop', 'delete-instance'])
  })

  it('session 被其它实例引用时跳过，不动共享 session', async () => {
    getInstanceMock.mockImplementation(() => ({ stop: stopMock }))
    dbState.instanceRefs = [{ id: 9 }]

    const { statusCode, body } = await deleteInstance()

    expect(statusCode).toBe(200)
    expect(body.data.removedSessions).toEqual([])
    expect(body.data.removedSessionFiles).toEqual([])
    expect(dbState.unlinkedFiles).toEqual([])
    expect(dbState.existingFiles.size).toBe(3)
  })

  it('运行时没在跑也能删，只是 runtimeStopped 为 false', async () => {
    getInstanceMock.mockImplementation(() => undefined)

    const { statusCode, body } = await deleteInstance()

    expect(statusCode).toBe(200)
    expect(body.data.runtimeStopped).toBe(false)
    expect(callOrder).toEqual(['delete-instance'])
  })

  it('实例不存在时 404 且不碰运行时', async () => {
    getInstanceMock.mockImplementation(() => ({ stop: stopMock }))
    dbState.instances = []

    const { statusCode, body } = await deleteInstance()

    expect(statusCode).toBe(404)
    expect(body.message).toBe('Instance not found')
    expect(stopMock).not.toHaveBeenCalled()
  })
})

describe('stopInstanceRuntime / cleanupInstanceSessions', () => {
  it('没有 stop() 的运行时安全跳过', async () => {
    await expect(stopInstanceRuntime(undefined)).resolves.toBe(false)
    await expect(stopInstanceRuntime({})).resolves.toBe(false)
    await expect(stopInstanceRuntime({ stop: async () => {} })).resolves.toBe(true)
  })

  it('忽略非法 sessionId 并容忍缺失的 .db 文件', async () => {
    dbState.existingFiles = new Set([`${DATA_DIR}/session-7.db`])

    const result = await cleanupInstanceSessions([null, undefined, 0, -1, Number.NaN, 7], DATA_DIR)

    expect(result.sessions).toEqual([7])
    expect(result.files).toEqual([`${DATA_DIR}/session-7.db`])
  })
})

describe('GET /api/admin/instances', () => {
  it('返回按 instanceId 聚合的真实 pairCount，而不是 limit: 5 截断后的预览长度', async () => {
    const previewPairs = Array.from({ length: 5 }, (_, idx) => ({
      id: idx + 1,
      qqRoomId: BigInt(1000 + idx),
      tgChatId: BigInt(-1002000 - idx),
      tgThreadId: null,
      qqFromGroupId: null,
    }))
    dbState.instances = [
      {
        id: 2,
        owner: 316110842n,
        workMode: 'personal',
        qqBot: null,
        forwardPairs: previewPairs,
      },
      {
        id: 1,
        owner: 316110842n,
        workMode: 'personal',
        qqBot: null,
        forwardPairs: previewPairs.slice(0, 4),
      },
    ]
    dbState.instanceTotal = [{ value: 2 }]
    dbState.pairCountByInstance = [
      { instanceId: 2, value: 26 },
      { instanceId: 1, value: 4 },
    ]

    const app = await createApp()
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/instances',
    })
    await app.close()

    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.payload)
    expect(body.success).toBe(true)
    expect(body.items).toHaveLength(2)
    expect(body.items[0].forwardPairs).toHaveLength(5)
    expect(body.items[0].pairCount).toBe(26)
    expect(body.items[1].forwardPairs).toHaveLength(4)
    expect(body.items[1].pairCount).toBe(4)
  })
})
