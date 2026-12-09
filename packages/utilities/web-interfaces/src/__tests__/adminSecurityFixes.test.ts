import cookie from '@fastify/cookie'
import { beforeEach, describe, expect, it, mock } from 'bun:test'
import Fastify from 'fastify'

const logoutMock = mock(async (_token: string, _userId?: number) => true)
const verifyTokenMock = mock(async (_token: string) => null as any)
const executedSql: string[] = []
const txExecutedSql: string[] = []
const capturedSqlValues: unknown[][] = []

const dbState: {
  pairs: any[]
  pairDetail: any
} = {
  pairs: [],
  pairDetail: null,
}

mock.module('@napgram/auth-kit', () => ({
  AuthService: {
    logout: logoutMock,
    logAudit: mock(async () => {}),
  },
  authMiddleware: async (req: any) => {
    req.auth = { type: 'session', userId: 7, role: 'super_admin', token: 'admin-tok' }
    return true
  },
  optionalAuthMiddleware: async (req: any) => {
    const authHeader = req.headers?.authorization
    const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : undefined
    const token = bearer || req.cookies?.admin_token
    if (!token)
      return
    const verified = await verifyTokenMock(token)
    if (verified) {
      req.auth = { ...verified, token }
    }
  },
  requirePermission: () => async (req: any) => {
    req.auth = { type: 'session', userId: 7, role: 'super_admin', token: 'admin-tok' }
  },
  hasAdminPermission: () => true,
}))

mock.module('../runtime-context.js', () => ({
  createInstanceRuntimeContext: () => ({
    getInstance: () => undefined,
    listInstances: () => [],
    describeInstance: (i: any) => i,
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

  const sqlFn: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
    capturedSqlValues.push(values)
    return { __raw: strings.join('?'), values }
  }
  sqlFn.raw = (text: string) => ({ __raw: text, values: [] })
  sqlFn.join = (chunks: any[]) => ({ __raw: chunks.map(c => c.__raw).join(', '), values: [] })

  const dbObj: any = {
    execute: mock(async (q: any) => {
      executedSql.push(String(q?.__raw ?? q))
      return []
    }),
    transaction: mock(async (cb: any) => {
      const tx = {
        execute: mock(async (q: any) => {
          txExecutedSql.push(String(q?.__raw ?? q))
          return [{ ok: 1 }]
        }),
      }
      return await cb(tx)
    }),
    insert: mock(() => ({
      values: mock(() => Promise.resolve([])),
    })),
    select: mock(() => ({
      from: mock(() => ({
        where: mock(() => Promise.resolve([{ value: dbState.pairs.length }])),
      })),
    })),
    query: {
      forwardPair: {
        findMany: mock(async () => dbState.pairs),
        findFirst: mock(async () => dbState.pairDetail),
      },
    },
  }

  return {
    ApiResponse,
    db: dbObj,
    drizzleDb: dbObj,
    sql: sqlFn,
    schema: {
      forwardPair: { id: 'id', instanceId: 'instanceId', qqRoomId: 'qqRoomId', tgChatId: 'tgChatId' },
      adminAuditLog: { id: 'id' },
      adminUser: { id: 'id' },
    },
    and: (...a: any[]) => a,
    or: (...a: any[]) => a,
    eq: (a: any, b: any) => ({ a, b }),
    desc: (a: any) => a,
    count: () => 'count',
    env: {},
    getLogger: () => ({ debug: mock(), info: mock(), warn: mock(), error: mock() }),
  }
})

const { default: pairsRoutes } = await import('../pairs.js')
const { default: databaseRoutes } = await import('../database.js')
const { default: authRoutes } = await import('../auth.js')
const { default: permissionsRoutes } = await import('../permissions.js')

describe('Web & Admin API security fixes', () => {
  beforeEach(() => {
    logoutMock.mockClear()
    verifyTokenMock.mockReset()
    executedSql.length = 0
    txExecutedSql.length = 0
    capturedSqlValues.length = 0
    dbState.pairs = []
    dbState.pairDetail = null
  })

  it('pairs API masks QQ_BOT_SECRET_FIELDS and exposes has* flags', async () => {
    const pairRow = {
      id: 1,
      instanceId: 2,
      qqChatType: 'group',
      qqRoomId: 123456n,
      tgChatId: -100123n,
      tgThreadId: null,
      qqFromGroupId: null,
      notifyTelegram: false,
      notifyQQ: false,
      instance: {
        id: 2,
        owner: 999n,
        qqBot: {
          id: 5,
          type: 'napcat',
          uin: 111n,
          password: 'pw-secret',
          wsToken: 'ws-secret',
          officialAppSecret: 'app-secret',
          webuiToken: 'webui-secret',
        },
      },
    }
    dbState.pairs = [pairRow]
    dbState.pairDetail = pairRow

    const app = Fastify()
    await app.register(pairsRoutes)
    await app.ready()

    const listRes = await app.inject({ method: 'GET', url: '/api/admin/pairs' })
    expect(listRes.statusCode).toBe(200)
    const bot = listRes.json().items[0].instance.qqBot
    expect(bot.password).toBeNull()
    expect(bot.wsToken).toBeNull()
    expect(bot.officialAppSecret).toBeNull()
    expect(bot.webuiToken).toBeNull()
    expect(bot.hasPassword).toBe(true)
    expect(bot.hasWsToken).toBe(true)
    expect(bot.hasOfficialAppSecret).toBe(true)
    expect(bot.hasWebuiToken).toBe(true)

    const detailRes = await app.inject({ method: 'GET', url: '/api/admin/pairs/1' })
    expect(detailRes.statusCode).toBe(200)
    const detailBot = detailRes.json().data.instance.qqBot
    expect(detailBot.webuiToken).toBeNull()
    expect(detailBot.hasWebuiToken).toBe(true)

    await app.close()
  })

  it('database API enforces read-only transaction, rejects multi-statement SQL, and blocks DROP/TRUNCATE/ALTER/CREATE', async () => {
    const app = Fastify()
    await app.register(databaseRoutes)
    await app.ready()

    // Multi-statement semicolon rejected
    const multiRes = await app.inject({
      method: 'POST',
      url: '/api/admin/database/query',
      payload: { sql: 'SELECT 1; DROP TABLE users', readOnly: true },
    })
    expect(multiRes.statusCode).toBe(403)

    // Dangerous keywords without trailing space (regression: old regex had `\\b${keyword} \\b`)
    for (const badSql of ['DROP TABLE users', 'TRUNCATE users', 'ALTER TABLE users ADD x int', 'CREATE TABLE t(a int)']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/admin/database/query',
        payload: { sql: badSql, readOnly: false },
      })
      expect(res.statusCode).toBe(403)
    }

    // Valid read-only query runs inside transaction with SET LOCAL TRANSACTION READ ONLY
    const okRes = await app.inject({
      method: 'POST',
      url: '/api/admin/database/query',
      payload: { sql: 'SELECT 1;', readOnly: true },
    })
    expect(okRes.statusCode).toBe(200)
    expect(txExecutedSql).toEqual(['SET LOCAL TRANSACTION READ ONLY', 'SELECT 1'])

    await app.close()
  })

  it('auth logout runs optionalAuthMiddleware and revokes bearer or cookie session tokens even when unpopulated', async () => {
    const app = Fastify()
    await app.register(cookie)
    await app.register(authRoutes)
    await app.ready()

    // 1) Verified session token via Bearer
    verifyTokenMock.mockResolvedValueOnce({ type: 'session', userId: 42, role: 'admin' })
    const res1 = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: 'Bearer sess-token-1' },
    })
    expect(res1.statusCode).toBe(200)
    expect(logoutMock).toHaveBeenCalledWith('sess-token-1', 42)

    // 2) Cookie admin_token when verifyToken returns null (auth not populated) still revokes
    logoutMock.mockClear()
    verifyTokenMock.mockResolvedValueOnce(null)
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: 'admin_token=cookie-sess-2' },
    })
    expect(res2.statusCode).toBe(200)
    expect(logoutMock).toHaveBeenCalledWith('cookie-sess-2', undefined)

    await app.close()
  })

  it('permissions API defaults omitted instanceId to -1 (GLOBAL_INSTANCE_ID) and rejects invalid integer instanceId', async () => {
    const app = Fastify()
    await app.register(cookie)
    await app.register(permissionsRoutes)
    await app.ready()

    const defaultGet = await app.inject({ method: 'GET', url: '/api/admin/permissions/users' })
    expect(defaultGet.statusCode).toBe(200)
    expect(capturedSqlValues[0]).toEqual([-1])

    const invalidGet = await app.inject({ method: 'GET', url: '/api/admin/permissions/users?instanceId=abc' })
    expect(invalidGet.statusCode).toBe(400)

    const invalidDel = await app.inject({ method: 'DELETE', url: '/api/admin/permissions/users/tg:u:1?instanceId=1.5' })
    expect(invalidDel.statusCode).toBe(400)

    capturedSqlValues.length = 0
    const defaultPost = await app.inject({
      method: 'POST',
      url: '/api/admin/permissions/users',
      payload: { userId: 'tg:u:5', permissionLevel: 2 },
    })
    expect(defaultPost.statusCode).toBe(200)
    // Second value in INSERT is targetInstanceId = -1
    expect(capturedSqlValues[0][1]).toBe(-1)

    await app.close()
  })
})
