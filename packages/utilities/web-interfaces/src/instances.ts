import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requirePermission } from '@napgram/auth-kit'
import { ApiResponse, count, db, desc, env, eq, getSystemOwners, inArray, or, runtimeFileIO, schema } from './web-deps.js'
import { joinPath } from './path-utils.js'
import { createInstanceRuntimeContext } from './runtime-context.js'

/** `session-<id>.db` 的伴生文件；SQLite WAL 模式下数据可能还在这两个文件里。 */
const SESSION_DB_SUFFIXES = ['', '-wal', '-shm', '-journal'] as const

function resolveSessionDataDir(): string {
  return (env as any).DATA_DIR || '/app/data'
}

/**
 * 停掉运行时。
 *
 * 只删 DB 行不停 runtime = UI 显示已删除、进程还在收消息转发。
 * 该方法在 `Instance` 上是 `stop(): Promise<void>`（会 dispose 连接并把自己从 registry 摘掉）。
 * 停不下来就让删除失败，避免留下“看不见但还在跑”的实例。
 */
export async function stopInstanceRuntime(instance: any): Promise<boolean> {
  if (!instance || typeof instance.stop !== 'function')
    return false
  await instance.stop()
  return true
}

/**
 * 清理实例的 Telegram 会话：`Session` 行 + `session-<id>.db`（含 -wal/-shm/-journal）。
 *
 * 保守策略：还有其它实例引用同一个 sessionId 时整条跳过（共享 bot session 的部署不能被连带清掉）。
 */
export async function cleanupInstanceSessions(
  sessionIds: readonly (number | null | undefined)[],
  dataDir: string = resolveSessionDataDir(),
): Promise<{ sessions: number[], files: string[] }> {
  const sessions: number[] = []
  const files: string[] = []

  const candidates = [...new Set(
    sessionIds.filter((value): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0),
  )]

  for (const sessionId of candidates) {
    const stillReferenced = await db.select({ id: schema.instance.id })
      .from(schema.instance)
      .where(or(
        eq(schema.instance.botSessionId, sessionId),
        eq(schema.instance.userSessionId, sessionId),
      ))
      .limit(1)
    if (stillReferenced.length > 0)
      continue

    await db.delete(schema.session).where(eq(schema.session.id, sessionId))
    sessions.push(sessionId)

    for (const suffix of SESSION_DB_SUFFIXES) {
      const filePath = joinPath(dataDir, `session-${sessionId}.db${suffix}`)
      try {
        await runtimeFileIO.stat(filePath)
      }
      catch {
        continue // 文件不存在就是已经清过了
      }
      try {
        await runtimeFileIO.unlink(filePath)
        files.push(filePath)
      }
      catch {
        // 删不掉不阻塞实例删除：文件权限问题留给运维，session 行已经清掉
      }
    }
  }

  return { sessions, files }
}

/**
 * 实例管理 API
 */
export default async function (fastify: FastifyInstance) {
  const runtimeContext = createInstanceRuntimeContext(fastify)
  const systemOwners = getSystemOwners()
  const isNumeric = (val: any) => typeof val === 'string' && /^\d+$/.test(val)

  const resolveDefaultOwner = (owner: bigint, isDefaultInstance: boolean): string => {
    if (isDefaultInstance && owner === 0n && systemOwners.tg !== undefined && systemOwners.tg !== null) {
      return String(systemOwners.tg)
    }
    return owner.toString()
  }

  /**
   * QQ Bot 凭据字段：默认一律不出站。
   *
   * `instances:read` 只要求 permission level 3（viewer 即可），此前这些明文凭据
   * 会随实例详情一起返回给任何只读账号。现改为只回显 `hasPassword` 这类布尔标记，
   * 前端据此显示「已配置」状态；写入接口（POST / PATCH）保持不变。
   */
  const QQ_BOT_SECRET_FIELDS = ['password', 'wsToken', 'officialAppSecret', 'webuiToken'] as const

  const hasSecret = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0

  const maskQqBotSecrets = <T extends Record<string, any>>(qqBot: T): T & Record<string, boolean | null> => {
    const masked: Record<string, any> = { ...qqBot }
    for (const field of QQ_BOT_SECRET_FIELDS) {
      const flag = `has${field.charAt(0).toUpperCase()}${field.slice(1)}`
      masked[flag] = hasSecret(masked[field])
      masked[field] = null
    }
    return masked as T & Record<string, boolean | null>
  }

  const serializeQqBot = (qqBot: any, runtimeInstance?: any) => {
    if (!qqBot) {
      return null
    }
    const rawUin = runtimeInstance?.qqClient?.uin
    const uinNum = Number(rawUin)
    const liveUin = Number.isFinite(uinNum) && uinNum > 0 ? String(rawUin).trim() : null
    const rawNick = runtimeInstance?.qqClient?.nickname
    const liveNickname = typeof rawNick === 'string' && rawNick.trim().length > 0 ? rawNick.trim() : null
    return maskQqBotSecrets({
      ...qqBot,
      uin: liveUin ?? qqBot.uin?.toString() ?? null,
      ...(liveNickname ? { nickname: liveNickname } : {}),
    })
  }

  const createBootstrapQqBot = () => {
    if (env.QQ_OFFICIAL_APP_ID) {
      return {
        type: 'qqofficial',
        name: 'System Bootstrapped',
        officialAppId: env.QQ_OFFICIAL_APP_ID,
        officialAppSecret: env.QQ_OFFICIAL_APP_SECRET ?? null,
        uin: null,
        id: -1,
        password: null,
        platform: null,
        signApi: null,
        signVer: null,
        signDockerId: null,
        wsUrl: null,
        wsToken: null,
      }
    }
    if (!env.NAPCAT_WS_URL) {
      return null
    }
    return {
      type: 'napcat',
      name: 'System Bootstrapped',
      wsUrl: env.NAPCAT_WS_URL,
      uin: systemOwners.qq?.toString() ?? null,
      id: -1,
      password: null,
      platform: null,
      signApi: null,
      signVer: null,
      signDockerId: null,
    }
  }

  const toOptionalBigInt = z.preprocess(
    (val) => {
      if (val === '' || val === null || val === undefined)
        return undefined
      if (typeof val === 'bigint')
        return val
      if (typeof val === 'number')
        return BigInt(val)
      if (isNumeric(val))
        return BigInt(val as string)
      return val // 让后续 z.bigint() 触发校验错误
    },
    z.bigint().optional(),
  )

  const toRequiredBigInt = z.preprocess(
    (val) => {
      if (val === '' || val === null || val === undefined)
        return undefined
      if (typeof val === 'bigint')
        return val
      if (typeof val === 'number')
        return BigInt(val)
      if (isNumeric(val))
        return BigInt(val as string)
      return val
    },
    z.bigint(),
  )

  const optionalString = z.preprocess(
    val => (val === '' || val === null || val === undefined ? undefined : val),
    z.string().optional(),
  )

  const toOptionalIntOrNull = z.preprocess((val) => {
    if (val === '' || val === undefined)
      return undefined
    if (val === null)
      return null
    if (typeof val === 'number')
      return Number.isFinite(val) ? val : val
    if (isNumeric(val))
      return Number(val)
    return val
  }, z.number().int().nullable().optional())

  const qqBotSchema = z.object({
    type: z.enum(['napcat', 'qqofficial']).default('napcat'),
    name: optionalString,
    wsUrl: optionalString,
    wsToken: optionalString,
    webuiUrl: optionalString,
    webuiToken: optionalString,
    uin: toOptionalBigInt,
    officialAppId: optionalString,
    officialAppSecret: optionalString,
  }).nullable()

  const createInstanceSchema = z.object({
    owner: toRequiredBigInt,
    workMode: z.string().default(''),
    userSessionId: toOptionalIntOrNull,
    qqBotId: z.number().optional(),
    qqBot: qqBotSchema.optional(),
  })

  const updateInstanceSchema = z.object({
    owner: toOptionalBigInt,
    workMode: z.string().optional(),
    userSessionId: toOptionalIntOrNull,
    isSetup: z.boolean().optional(),
    flags: z.number().optional(),
    qqBot: qqBotSchema.optional(),
  })

  const createQqBotSchema = z.object({
    type: z.enum(['napcat', 'qqofficial']).default('napcat'),
    name: optionalString,
    wsUrl: optionalString,
    wsToken: optionalString,
    webuiUrl: optionalString,
    webuiToken: optionalString,
    uin: toOptionalBigInt,
    officialAppId: optionalString,
    officialAppSecret: optionalString,
  })

  /**
   * GET /api/admin/instances
   * 获取所有实例
   */
  fastify.get('/api/admin/instances', {
    preHandler: requirePermission('instances:read'),
  }, async (request) => {
    const { page = 1, pageSize = 20 } = request.query as any

    const [items, totalResult] = await Promise.all([
      db.query.instance.findMany({
        limit: pageSize,
        offset: (page - 1) * pageSize,
        with: {
          qqBot: true,
          forwardPairs: {
            limit: 5,
          },
        },
        orderBy: [desc(schema.instance.id)],
      }),
      db.select({ value: count() }).from(schema.instance),
    ])
    const total = totalResult[0].value

    const instanceIds = items.map((item: any) => item.id)
    const pairCountMap = new Map<number, number>()
    if (instanceIds.length > 0) {
      const countRows = await db
        .select({ instanceId: schema.forwardPair.instanceId, value: count() })
        .from(schema.forwardPair)
        .where(inArray(schema.forwardPair.instanceId, instanceIds))
        .groupBy(schema.forwardPair.instanceId)
      for (const row of countRows) {
        pairCountMap.set(Number(row.instanceId), Number(row.value ?? 0))
      }
    }

    return ApiResponse.paginated(
      items.map((item: any) => {
        const isDefaultInstance = item.id === 0
        const owner = resolveDefaultOwner(item.owner, isDefaultInstance)
        const runtimeInstance = runtimeContext.getInstance(item.id)
        const qqBot = serializeQqBot(item.qqBot ?? createBootstrapQqBot(), runtimeInstance)

        return runtimeContext.describeInstance(item, {
          owner,
          qqBot,
          forwardPairs: item.forwardPairs.map((pair: any) => ({
            ...pair,
            qqRoomId: pair.qqRoomId.toString(),
            tgChatId: pair.tgChatId.toString(),
            tgThreadId: pair.tgThreadId?.toString() || null,
            qqFromGroupId: pair.qqFromGroupId?.toString() || null,
          })),
          pairCount: pairCountMap.get(item.id) ?? item.forwardPairs.length,
        })
      }),
      total,
      page,
      pageSize,
    )
  })

  /**
   * GET /api/admin/instances/:id
   * 获取单个实例详情
   */
  fastify.get('/api/admin/instances/:id', {
    preHandler: requirePermission('instances:read'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const instanceId = Number.parseInt(id)

    const instance = await db.query.instance.findFirst({
      where: eq(schema.instance.id, instanceId),
      with: {
        qqBot: true,
        forwardPairs: true,
      },
    })

    if (!instance) {
      return reply.code(404).send(
        ApiResponse.error('Instance not found'),
      )
    }

    const isDefaultInstance = instance.id === 0
    const owner = resolveDefaultOwner(instance.owner, isDefaultInstance)
    const runtimeInstance = runtimeContext.getInstance(instance.id)
    const qqBot = serializeQqBot(instance.qqBot ?? createBootstrapQqBot(), runtimeInstance)

    return {
      success: true,
      data: {
        ...runtimeContext.describeInstance(instance, { owner, qqBot }),
      },
    }
  })

  /**
   * POST /api/admin/instances
   * 创建新实例
   */
  fastify.post('/api/admin/instances', {
    preHandler: requirePermission('instances:write'),
  }, async (request, reply) => {
    try {
      const body = createInstanceSchema.parse(request.body)
      const auth = (request as any).auth

      let qqBotId = body.qqBotId || null
      if (body.qqBot) {
        const botArr = await db.insert(schema.qqBot).values({
          type: body.qqBot.type,
          name: body.qqBot.name || null,
          wsUrl: body.qqBot.wsUrl || null,
          ...(body.qqBot.wsToken !== undefined ? { wsToken: body.qqBot.wsToken } : {}),
          ...(body.qqBot.webuiUrl !== undefined ? { webuiUrl: body.qqBot.webuiUrl } : {}),
          ...(body.qqBot.webuiToken !== undefined ? { webuiToken: body.qqBot.webuiToken } : {}),
          uin: body.qqBot.uin ?? null,
          officialAppId: body.qqBot.officialAppId || null,
          officialAppSecret: body.qqBot.officialAppSecret || null,
        }).returning()
        qqBotId = botArr[0].id
      }

      const instanceArr = await db.insert(schema.instance).values({
        owner: body.owner,
        workMode: body.workMode,
        ...(body.userSessionId !== undefined ? { userSessionId: body.userSessionId } : {}),
        isSetup: false,
        qqBotId,
      }).returning()
      const instance = instanceArr[0]

      // 审计日志
      const { AuthService } = await import('@napgram/auth-kit')
      await AuthService.logAudit(
        auth.userId,
        'create_instance',
        'instance',
        instance.id.toString(),
        {
          owner: instance.owner.toString(),
          workMode: instance.workMode,
        },
        request.ip,
        request.headers['user-agent'],
      )

      return {
        success: true,
        data: {
          ...instance,
          owner: instance.owner.toString(),
        },
      }
    }
    catch (error: any) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send({
          ...ApiResponse.error('Invalid request'),
          details: error.issues,
        })
      }
      throw error
    }
  })

  /**
   * PUT /api/admin/instances/:id
   * 更新实例
   */
  fastify.put('/api/admin/instances/:id', {
    preHandler: requirePermission('instances:write'),
  }, async (request, reply) => {
    try {
      const { id } = request.params as { id: string }
      const body = updateInstanceSchema.parse(request.body)
      const auth = (request as any).auth

      const instanceId = Number.parseInt(id)
      const currentInstance = await db.query.instance.findFirst({
        where: eq(schema.instance.id, instanceId),
        columns: { id: true, qqBotId: true },
      })
      if (!currentInstance) {
        return reply.code(404).send(
          ApiResponse.error('Instance not found'),
        )
      }

      let qqBotId: number | null | undefined
      if (body.qqBot !== undefined) {
        if (body.qqBot === null) {
          qqBotId = null
        }
        else if (currentInstance.qqBotId) {
          await db.update(schema.qqBot)
            .set({
              type: body.qqBot.type,
              name: body.qqBot.name || null,
              wsUrl: body.qqBot.wsUrl || null,
              ...(body.qqBot.wsToken !== undefined ? { wsToken: body.qqBot.wsToken } : {}),
              ...(body.qqBot.webuiUrl !== undefined ? { webuiUrl: body.qqBot.webuiUrl } : {}),
              ...(body.qqBot.webuiToken !== undefined ? { webuiToken: body.qqBot.webuiToken } : {}),
              uin: body.qqBot.uin ?? null,
              ...(body.qqBot.officialAppId !== undefined ? { officialAppId: body.qqBot.officialAppId } : {}),
              ...(body.qqBot.officialAppSecret !== undefined ? { officialAppSecret: body.qqBot.officialAppSecret } : {}),
            })
            .where(eq(schema.qqBot.id, currentInstance.qqBotId))
          qqBotId = currentInstance.qqBotId
        }
        else {
          const botArr = await db.insert(schema.qqBot).values({
            type: body.qqBot.type,
            name: body.qqBot.name || null,
            wsUrl: body.qqBot.wsUrl || null,
            ...(body.qqBot.wsToken !== undefined ? { wsToken: body.qqBot.wsToken } : {}),
            ...(body.qqBot.webuiUrl !== undefined ? { webuiUrl: body.qqBot.webuiUrl } : {}),
            ...(body.qqBot.webuiToken !== undefined ? { webuiToken: body.qqBot.webuiToken } : {}),
            uin: body.qqBot.uin ?? null,
            officialAppId: body.qqBot.officialAppId || null,
            officialAppSecret: body.qqBot.officialAppSecret || null,
          }).returning()
          qqBotId = botArr[0].id
        }
      }

      const updatedArr = await db.update(schema.instance)
        .set({
          ...(body.owner !== undefined && { owner: body.owner }),
          ...(body.workMode !== undefined && { workMode: body.workMode }),
          ...(body.userSessionId !== undefined && { userSessionId: body.userSessionId }),
          ...(body.isSetup !== undefined && { isSetup: body.isSetup }),
          ...(body.flags !== undefined && { flags: body.flags }),
          ...(qqBotId !== undefined && { qqBotId }),
        })
        .where(eq(schema.instance.id, instanceId))
        .returning()
      const instance = updatedArr[0]

      await runtimeContext.syncInstance(instanceId, body)

      // 审计日志
      const { AuthService } = await import('@napgram/auth-kit')
      const sanitizedAuditBody = body.qqBot ? { ...body, qqBot: maskQqBotSecrets(body.qqBot) } : body
      await AuthService.logAudit(
        auth.userId,
        'update_instance',
        'instance',
        instance.id.toString(),
        sanitizedAuditBody,
        request.ip,
        request.headers['user-agent'],
      )

      return {
        success: true,
        data: {
          ...runtimeContext.describeInstance(instance),
          owner: instance.owner.toString(),
        },
      }
    }
    catch (error: any) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send({
          ...ApiResponse.error('Invalid request'),
          details: error.issues,
        })
      }
      return reply.code(500).send(
        ApiResponse.error('Instance update failed'),
      )
    }
  })

  /**
   * DELETE /api/admin/instances/:id
   * 删除实例
   *
   * 顺序必须是「停运行时 → 删行 → 清 session」，否则会留下 DB 里没有、进程还在转发的僵尸实例。
   * `?force=true` 才会连同该实例的配对绑定一起删除（ForwardPair_instanceId_Instance_id_fk 是
   * ON DELETE cascade，删实例行本来就会带走绑定，所以缺省先拦下来让运维确认）。
   */
  fastify.delete('/api/admin/instances/:id', {
    preHandler: requirePermission('instances:write'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const auth = (request as any).auth
    const query = (request.query ?? {}) as Record<string, any>
    const force = query.force === true || query.force === 'true' || query.force === '1'

    const instanceId = Number.parseInt(id, 10)
    if (!Number.isFinite(instanceId)) {
      return reply.code(400).send(ApiResponse.error('Invalid instance id'))
    }

    try {
      const existingArr = await db.select().from(schema.instance)
        .where(eq(schema.instance.id, instanceId))
      const existing = existingArr[0]
      if (!existing) {
        return reply.code(404).send(ApiResponse.error('Instance not found'))
      }

      const [pairCountRow] = await db.select({ value: count() }).from(schema.forwardPair)
        .where(eq(schema.forwardPair.instanceId, instanceId))
      const pairCount = Number(pairCountRow?.value ?? 0)

      // 配对绑定默认不删：删实例行会级联带走它们，必须由运维显式确认。
      if (pairCount > 0 && !force) {
        return reply.code(409).send({
          ...ApiResponse.error(
            `实例 #${instanceId} 仍有 ${pairCount} 个配对绑定，删除实例会一并删除这些绑定。`
            + '请先在配对管理里解绑，或带 ?force=true 重试。',
          ),
          code: 'INSTANCE_HAS_PAIRS',
          pairCount,
        })
      }

      // 1) 先停运行时（停不掉就报错，不留下还在转发的僵尸实例）
      const runtimeStopped = await stopInstanceRuntime(runtimeContext.getInstance(instanceId))

      // 2) 再删 DB 行（pairs 由外键级联清掉，force 已确认）
      const instanceArr = await db.delete(schema.instance)
        .where(eq(schema.instance.id, instanceId))
        .returning()
      const instance = instanceArr[0] ?? existing

      // 3) 清 session 行 + session-<id>.db
      const cleanup = await cleanupInstanceSessions([existing.botSessionId, existing.userSessionId])

      // 审计日志
      const { AuthService } = await import('@napgram/auth-kit')
      await AuthService.logAudit(
        auth.userId,
        'delete_instance',
        'instance',
        instance.id.toString(),
        {
          owner: instance.owner.toString(),
          workMode: instance.workMode,
          runtimeStopped,
          removedPairs: pairCount,
          removedSessions: cleanup.sessions,
          removedSessionFiles: cleanup.files,
        },
        request.ip,
        request.headers['user-agent'],
      )

      return ApiResponse.success(
        {
          runtimeStopped,
          removedPairs: pairCount,
          removedSessions: cleanup.sessions,
          removedSessionFiles: cleanup.files,
        },
        pairCount > 0
          ? `Instance deleted successfully (runtime stopped, ${pairCount} pair bindings removed by cascade)`
          : 'Instance deleted successfully (runtime stopped)',
      )
    }
    catch (error: any) {
      if (error.code === 'P2025') {
        return reply.code(404).send(
          ApiResponse.error('Instance not found'),
        )
      }
      throw error
    }
  })

  /**
   * GET /api/admin/qqbots
   * 获取所有 QQ Bot 配置
   */
  fastify.get('/api/admin/qqbots', {
    preHandler: requirePermission('instances:read'),
  }, async () => {
    const bots = await db.query.qqBot.findMany({
      with: {
        instances: {
          columns: {
            id: true,
            owner: true,
          },
        },
      },
    })

    return {
      success: true,
      data: bots.map((bot: any) => {
        const runtimeInstance = Array.isArray(bot.instances)
          ? bot.instances.map((inst: any) => runtimeContext.getInstance(inst.id)).find((rt: any) => rt?.qqClient)
          : undefined
        return serializeQqBot(bot, runtimeInstance)
      }),
    }
  })

  /**
   * POST /api/admin/qqbots
   * 创建 QQ Bot 配置
   */
  fastify.post('/api/admin/qqbots', {
    preHandler: requirePermission('instances:write'),

  }, async (request, reply) => {
    try {
      const body = createQqBotSchema.parse(request.body)

      const botArr = await db.insert(schema.qqBot).values({
        type: body.type,
        name: body.name || null,
        wsUrl: body.wsUrl || null,
        ...(body.wsToken !== undefined ? { wsToken: body.wsToken } : {}),
        ...(body.webuiUrl !== undefined ? { webuiUrl: body.webuiUrl } : {}),
        ...(body.webuiToken !== undefined ? { webuiToken: body.webuiToken } : {}),
        uin: body.uin ?? null,
        officialAppId: body.officialAppId || null,
        officialAppSecret: body.officialAppSecret || null,
      }).returning()

      const bot = botArr[0]

      return {
        success: true,
        data: serializeQqBot(bot),
      }
    }
    catch (error: any) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send({
          ...ApiResponse.error('Invalid request'),
          details: error.issues,
        })
      }
      throw error
    }
  })

  /**
   * 登录流程状态机（同一个 Map 承载两种登录方式）
   *   phone: waiting-code → waiting-password → done
   *   qr   : waiting-qr  → waiting-password → ready     (也可能扫描后直接 ready)
   * `done` 保留给手机号登录，`ready` 是二维码登录的终态，避免改动既有手机号路径的返回值。
   */
  type PendingLoginStatus = 'waiting-code' | 'waiting-qr' | 'waiting-password' | 'done' | 'ready' | 'error'

  interface PendingLogin {
    phone?: string
    status: PendingLoginStatus
    mode?: 'phone' | 'qr'
    error?: string
    /** 当前二维码内容：`tg://login?token=...`，前端自行渲染成图片 */
    qrUrl?: string | null
    /** 当前二维码 token 的过期时间（ISO 字符串，mtcute 每次刷新都会更新） */
    qrExpiresAt?: string | null
    /** 用于中断上一次（已过期/被顶掉）的交互式登录 */
    abort?: AbortController
    resolveCode?: (code: string) => void
    resolvePassword?: (password: string) => void
  }

  const pendingLogins = new Map<number, PendingLogin>()

  /** 二维码登录终态是 `ready`；`done` 为手机号登录的终态 */
  const isLoginSettled = (status: PendingLoginStatus) => status === 'ready' || status === 'done'

  /** 轮询等待第一个二维码（mtcute 拿到 token 才会回调 qrCodeHandler） */
  const waitForQr = async (state: PendingLogin, timeoutMs = 20_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (state.qrUrl || state.status === 'error' || isLoginSettled(state.status)) {
        return
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }

  /**
   * POST /api/admin/instances/:id/userbot/login
   * 发起 TG UserBot 登录流程，提交手机号
   */
  fastify.post('/api/admin/instances/:id/userbot/login', {
    preHandler: requirePermission('instances:write'),
  }, async (request, reply) => {
    const instanceId = Number((request.params as any).id)
    const body = z.object({
      phone: z.string(),
    }).parse(request.body)

    const instances = await db.select().from(schema.instance).where(eq(schema.instance.id, instanceId)).limit(1)
    const instance = instances[0]
    if (!instance) {
      return reply.code(404).send(ApiResponse.error('Instance not found'))
    }

    if (instance.workMode !== 'personal') {
      return reply.code(400).send(ApiResponse.error('Instance is not in personal mode'))
    }

    let userSessionId = instance.userSessionId
    if (!userSessionId) {
      const sessionArr = await db.insert(schema.session).values({
        dcId: Number(env.TG_INITIAL_DCID ?? 2),
        serverAddress: env.TG_INITIAL_SERVER ?? '149.154.167.50',
      }).returning()
      userSessionId = sessionArr[0].id
      await db.update(schema.instance).set({ userSessionId }).where(eq(schema.instance.id, instanceId))
    }

    const existing = pendingLogins.get(instanceId)
    if (existing) {
      if (existing.resolveCode) existing.resolveCode('')
      if (existing.resolvePassword) existing.resolvePassword('')
      pendingLogins.delete(instanceId)
    }

    const state: PendingLogin = {
      phone: body.phone,
      status: 'waiting-code',
    }
    pendingLogins.set(instanceId, state)

    const runLogin = async () => {
      try {
        const { telegramClientFactory } = await import('@napgram/telegram-client')
        await telegramClientFactory.connect({
          type: 'mtcute',
          sessionId: userSessionId!,
          authMode: 'user',
          appName: 'NapGram User',
          phone: () => state.phone,
          code: () => new Promise<string>((resolve, reject) => {
            state.resolveCode = resolve
            setTimeout(() => reject(new Error('Login timed out waiting for verification code')), 300_000)
          }),
          password: () => new Promise<string>((resolve, reject) => {
            state.status = 'waiting-password'
            state.resolvePassword = resolve
            setTimeout(() => reject(new Error('Login timed out waiting for 2FA password')), 300_000)
          }),
        })

        state.status = 'done'
        pendingLogins.delete(instanceId)

        await runtimeContext.syncInstance(instanceId, { userSessionId })
      }
      catch (error: any) {
        state.status = 'error'
        state.error = error?.message || String(error)
      }
    }

    void runLogin()

    return {
      success: true,
      status: 'waiting-code',
    }
  })

  /**
   * POST /api/admin/instances/:id/userbot/login/qr
   * 用二维码（mtcute qr-login 流程）发起 TG UserBot 登录
   *
   * 响应里的 `qrUrl` 形如 `tg://login?token=...`，前端用任意二维码库渲染即可，
   * 服务端不出图。二维码过期由 mtcute 自动轮换，轮换后新的 url 会写回 state，
   * 前端轮询 `GET .../login/status` 取最新的 `qrUrl` 即可。
   */
  fastify.post('/api/admin/instances/:id/userbot/login/qr', {
    preHandler: requirePermission('instances:write'),
  }, async (request, reply) => {
    const instanceId = Number((request.params as any).id)

    const instances = await db.select().from(schema.instance).where(eq(schema.instance.id, instanceId)).limit(1)
    const instance = instances[0]
    if (!instance) {
      return reply.code(404).send(ApiResponse.error('Instance not found'))
    }

    if (instance.workMode !== 'personal') {
      return reply.code(400).send(ApiResponse.error('Instance is not in personal mode'))
    }

    let userSessionId = instance.userSessionId
    if (!userSessionId) {
      const sessionArr = await db.insert(schema.session).values({
        dcId: Number(env.TG_INITIAL_DCID ?? 2),
        serverAddress: env.TG_INITIAL_SERVER ?? '149.154.167.50',
      }).returning()
      userSessionId = sessionArr[0].id
      await db.update(schema.instance).set({ userSessionId }).where(eq(schema.instance.id, instanceId))
    }

    // 顶掉上一次未完成的登录（手机号或二维码），并中断它正在等待的流程
    const existing = pendingLogins.get(instanceId)
    if (existing) {
      existing.abort?.abort(new Error('Login superseded by a new QR login'))
      if (existing.resolveCode) existing.resolveCode('')
      if (existing.resolvePassword) existing.resolvePassword('')
      pendingLogins.delete(instanceId)
    }

    const controller = new AbortController()
    const state: PendingLogin = {
      status: 'waiting-qr',
      mode: 'qr',
      qrUrl: null,
      qrExpiresAt: null,
      abort: controller,
    }
    pendingLogins.set(instanceId, state)

    const runQrLogin = async () => {
      try {
        const { default: TelegramClient } = await import('@napgram/telegram-client')
        await TelegramClient.connectWithQr({
          sessionId: userSessionId!,
          appName: 'NapGram User',
          // 每次 token 轮换（首次 / 过期刷新 / 扫描后重取）都会回调，只保留最新一份
          qrCodeHandler: (url: string, expires: Date) => {
            state.qrUrl = url
            state.qrExpiresAt = expires.toISOString()
            if (state.status !== 'waiting-password' && !isLoginSettled(state.status)) {
              state.status = 'waiting-qr'
            }
          },
          password: () => new Promise<string>((resolve, reject) => {
            if (controller.signal.aborted) {
              reject(controller.signal.reason ?? new Error('Login aborted'))
              return
            }
            state.status = 'waiting-password'
            state.resolvePassword = resolve
            const timer = setTimeout(() => reject(new Error('Login timed out waiting for 2FA password')), 300_000)
            // 被新的登录请求顶掉时立刻结束这一次的等待，避免旧流程一直挂着
            controller.signal.addEventListener('abort', () => {
              clearTimeout(timer)
              reject(controller.signal.reason ?? new Error('Login aborted'))
            }, { once: true })
          }),
          abortSignal: controller.signal,
        })

        state.status = 'ready'
        state.abort = undefined

        // 与手机号登录保持一致：同步 userSessionId 并拉起 UserBot
        await runtimeContext.syncInstance(instanceId, { userSessionId })
      }
      catch (error: any) {
        state.status = 'error'
        state.error = error?.message || String(error)
        state.abort = undefined
      }
    }

    void runQrLogin()

    await waitForQr(state)

    return {
      success: true,
      status: state.status,
      mode: 'qr',
      qrUrl: state.qrUrl ?? null,
      qrExpiresAt: state.qrExpiresAt ?? null,
      error: state.status === 'error' ? (state.error ?? null) : null,
    }
  })

  /**
   * POST /api/admin/instances/:id/userbot/login/code
   * 提交登录验证码
   */
  fastify.post('/api/admin/instances/:id/userbot/login/code', {
    preHandler: requirePermission('instances:write'),
  }, async (request, reply) => {
    const instanceId = Number((request.params as any).id)
    const body = z.object({
      code: z.string(),
    }).parse(request.body)

    const state = pendingLogins.get(instanceId)
    if (!state || state.status !== 'waiting-code' || !state.resolveCode) {
      return reply.code(400).send(ApiResponse.error('No pending login waiting for verification code'))
    }

    state.resolveCode(body.code)

    await new Promise(resolve => setTimeout(resolve, 2500))

    const current = pendingLogins.get(instanceId)
    return {
      success: true,
      status: current ? current.status : 'done',
      error: current?.error || null,
    }
  })

  /**
   * POST /api/admin/instances/:id/userbot/login/password
   * 提交 2FA 密码
   */
  fastify.post('/api/admin/instances/:id/userbot/login/password', {
    preHandler: requirePermission('instances:write'),
  }, async (request, reply) => {
    const instanceId = Number((request.params as any).id)
    const body = z.object({
      password: z.string(),
    }).parse(request.body)

    const state = pendingLogins.get(instanceId)
    if (!state || state.status !== 'waiting-password' || !state.resolvePassword) {
      return reply.code(400).send(ApiResponse.error('No pending login waiting for 2FA password'))
    }

    state.resolvePassword(body.password)

    await new Promise(resolve => setTimeout(resolve, 2500))

    const current = pendingLogins.get(instanceId)
    return {
      success: true,
      status: current ? current.status : 'done',
      error: current?.error || null,
    }
  })

  /**
   * GET /api/admin/instances/:id/userbot/login/status
   * 查询登录状态（手机号登录与二维码登录共用）
   *
   * qr 登录：`waiting-qr`（qrUrl 可直接渲染）→ `waiting-password`（扫码后需要 2FA）→ `ready`
   */
  fastify.get('/api/admin/instances/:id/userbot/login/status', {
    preHandler: requirePermission('instances:read'),
  }, async (request) => {
    const instanceId = Number((request.params as any).id)
    const state = pendingLogins.get(instanceId)

    if (!state) {
      return {
        success: true,
        status: 'idle',
        mode: null,
        qrUrl: null,
        qrExpiresAt: null,
        error: null,
      }
    }

    return {
      success: true,
      status: state.status,
      mode: state.mode ?? 'phone',
      qrUrl: state.qrUrl ?? null,
      qrExpiresAt: state.qrExpiresAt ?? null,
      error: state.error || null,
    }
  })

  /**
   * POST /api/admin/instances/:id/userbot/stop
   * 断开 TG UserBot
   */
  fastify.post('/api/admin/instances/:id/userbot/stop', {
    preHandler: requirePermission('instances:write'),
  }, async (request, reply) => {
    const instanceId = Number((request.params as any).id)

    const stopped = await runtimeContext.stopUserBot(instanceId)
    if (!stopped) {
      return reply.code(404).send(ApiResponse.error('Runtime instance not found or not running'))
    }

    return {
      success: true,
      status: 'stopped',
    }
  })

  /**
   * POST /api/admin/instances/:id/userbot/start
   * 启动已配置的 TG UserBot
   */
  fastify.post('/api/admin/instances/:id/userbot/start', {
    preHandler: requirePermission('instances:write'),
  }, async (request, reply) => {
    const instanceId = Number((request.params as any).id)
    try {
      const started = await runtimeContext.startUserBot(instanceId)
      if (!started) {
        return reply.code(404).send(ApiResponse.error('Runtime instance not found or not running'))
      }
    }
    catch (error: any) {
      if (/not configured/i.test(String(error?.message || error))) {
        return reply.code(400).send(ApiResponse.error('UserBot session is not configured'))
      }
      return reply.code(500).send(ApiResponse.error(`Failed to start UserBot: ${error?.message || String(error)}`))
    }

    return {
      success: true,
      status: 'running',
    }
  })
}
