import { beforeEach, describe, expect, it, mock } from 'bun:test'

/* ---------- hoisted mocks ---------- */
const loggerMocks = (() => ({
  debug: mock(),
  info: mock(),
  warn: mock(),
  error: mock(),
}))()

const eventPublisherMocks = (() => ({
  publishNotice: mock().mockResolvedValue(undefined),
}))()

const dbMocks = (() => ({
  rows: [] as any[],
  executed: [] as any[],
  lastWhere: undefined as any,
  // number of rows the next UPDATE/DELETE returns
  affected: 1,
  execute: mock(),
  select: mock(),
}))()

mock.module('@napgram/db-kit', () => ({
  db: {
    execute: (...args: any[]) => dbMocks.execute(...args),
    select: (...args: any[]) => dbMocks.select(...args),
  },
  // capabilities/db.ts re-exports the whole helper surface, so every name it
  // imports must exist on this mock even though this suite uses a subset.
  count: () => ({}),
  desc: (value: any) => value,
  gt: (a: any, b: any) => ({ op: 'gt', a, b }),
  gte: (a: any, b: any) => ({ op: 'gte', a, b }),
  inArray: (a: any, b: any) => ({ op: 'inArray', a, b }),
  isNotNull: (value: any) => ({ op: 'isNotNull', value }),
  isNull: (value: any) => ({ op: 'isNull', value }),
  like: (a: any, b: any) => ({ op: 'like', a, b }),
  lt: (a: any, b: any) => ({ op: 'lt', a, b }),
  lte: (a: any, b: any) => ({ op: 'lte', a, b }),
  ForwardMap: class ForwardMapMock {},
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ __sql: [...strings].join('?'), values }),
  eq: (a: any, b: any) => ({ op: 'eq', a, b }),
  and: (...conditions: any[]) => ({ op: 'and', conditions }),
  or: (...conditions: any[]) => ({ op: 'or', conditions }),
  schema: {
    forwardPair: {
      id: 'ForwardPair.id',
      instanceId: 'ForwardPair.instanceId',
      tgChatId: 'ForwardPair.tgChatId',
      tgThreadId: 'ForwardPair.tgThreadId',
      qqRoomId: 'ForwardPair.qqRoomId',
      qqChatType: 'ForwardPair.qqChatType',
      flags: 'ForwardPair.flags',
      qqDisplayName: 'ForwardPair.qqDisplayName',
    },
  },
}))

mock.module('@napgram/logger-kit', () => ({
  getLogger: () => loggerMocks,
}))

mock.module('@napgram/plugin-kit', () => ({
  getEventPublisher: () => eventPublisherMocks,
}))

mock.module('../../../../../shared/utils/index.js', () => ({
  telegramSend: {
    normalizeTelegramChatId: (id: any) => Number(id),
  },
}))

const { findPairByQQWithChatType } = await import('../../../commands/utils/ForwardPairChatType.js')

const {
  PairLifecycleService,
  PAIR_INACTIVE_FLAG,
  PAIR_DEGRADED_FLAG,
  PAIR_LIFECYCLE_HARD_STOP_FLAG,
  clearPairInactive,
  describePermanentTgChatError,
  isPairDegraded,
  isPairInactive,
  isPermanentQqChatError,
  isPermanentTgChatError,
  markPairInactive,
} = await import('../PairLifecycleService.js')

/* ---------- fixtures ---------- */

function createQQClient(uin = 10001) {
  const listeners = new Map<string, Set<(...args: any[]) => void>>()
  return {
    uin,
    on(event: string, handler: (...args: any[]) => void) {
      const set = listeners.get(event) ?? new Set()
      set.add(handler)
      listeners.set(event, set)
      return this
    },
    off(event: string, handler: (...args: any[]) => void) {
      listeners.get(event)?.delete(handler)
      return this
    },
    emit(event: string, ...args: any[]) {
      for (const handler of listeners.get(event) ?? [])
        handler(...args)
      return true
    },
    listenerCount(event: string) {
      return listeners.get(event)?.size ?? 0
    },
  }
}

function createTgBot(overrides: Record<string, any> = {}) {
  return {
    dispatcher: {
      onChatMemberUpdate: mock(),
      offChatMemberUpdate: mock(),
    },
    sendText: mock().mockResolvedValue(undefined),
    getChat: mock().mockResolvedValue({ chat: { title: 'NapGram 群' }, editTitle: mock().mockResolvedValue(undefined) }),
    ...overrides,
  } as any
}

function createInstance(overrides: Record<string, any> = {}) {
  return {
    id: 7,
    owner: 900,
    flags: 0,
    ...overrides,
  } as any
}

function createForwardMap() {
  return {
    reload: mock().mockResolvedValue(undefined),
    findByQQ: mock().mockReturnValue(undefined),
    findByTG: mock().mockReturnValue(undefined),
  } as any
}

function pairRow(overrides: Record<string, any> = {}) {
  const base = {
    id: 11,
    tgChatId: BigInt(-1002002),
    tgThreadId: null,
    qqRoomId: BigInt(30003),
    qqChatType: 'group',
    flags: 0,
    qqDisplayName: 'nope',
    ...overrides,
  }
  // deliberately keep flags a plain number so isPairInactive() stays simple
  return base
}

function sqlStatements() {
  return dbMocks.executed.map((query: any) => String(query?.__sql ?? ''))
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

beforeEach(() => {
  dbMocks.rows = []
  dbMocks.executed = []
  dbMocks.affected = 1
  dbMocks.execute = mock(async (query: any) => {
    dbMocks.executed.push(query)
    return Array.from({ length: dbMocks.affected }, (_, index) => ({ id: index + 1 }))
  })
  dbMocks.lastWhere = undefined
  dbMocks.select = mock(() => ({
    from: () => ({
      where: (condition: any) => {
        dbMocks.lastWhere = condition
        return Promise.resolve(dbMocks.rows)
      },
    }),
  }))
  loggerMocks.warn.mockClear()
  loggerMocks.debug.mockClear()
  eventPublisherMocks.publishNotice.mockClear()
})

/* ---------- tests ---------- */

describe('PairLifecycleService — TG side', () => {
  it('clears the QQ lookup cache when a pair is marked inactive', async () => {
    const selectRow = {
      id: 11,
      qqRoomId: '30003',
      tgChatId: '-1002002',
      tgThreadId: null,
      instanceId: 7,
      flags: 0,
      apiKey: 'api-key',
      ignoreRegex: null,
      ignoreSenders: null,
      forwardMode: null,
      nicknameMode: null,
      commandReplyMode: null,
      commandReplyFilter: null,
      commandReplyList: null,
      commandPolicy: null,
      qqChatType: 'group',
      qqDisplayName: 'group',
      tgProvisionedByUserSessionId: null,
      autoCreated: false,
    }
    dbMocks.execute = mock(async (query: any) => {
      dbMocks.executed.push(query)
      const text = String(query?.__sql ?? '')
      return text.includes('SELECT') ? [selectRow] : [{ id: 11 }]
    })

    const forwardMap = createForwardMap()
    const service = new PairLifecycleService(createInstance(), forwardMap, undefined, createTgBot())
    const selects = () => dbMocks.executed.filter((query: any) => String(query?.__sql ?? '').includes('SELECT')).length

    await findPairByQQWithChatType(forwardMap as any, 7, 30003, 'group')
    const afterFirstLookup = selects()
    await findPairByQQWithChatType(forwardMap as any, 7, 30003, 'group')
    expect(selects()).toBe(afterFirstLookup)

    dbMocks.rows = [pairRow()]
    await service.handleTgChatUnavailable(-1002002, 'tg-bot-removed')

    await findPairByQQWithChatType(forwardMap as any, 7, 30003, 'group')
    expect(selects()).toBe(afterFirstLookup + 1)
  })

  it('deletes the pair row by default, and never touches Message', async () => {
    dbMocks.rows = [pairRow()]
    const forwardMap = createForwardMap()
    const service = new PairLifecycleService(createInstance(), forwardMap, undefined, createTgBot())

    const results = await service.handleTgChatUnavailable(-1002002, 'tg-bot-removed')

    expect(results).toEqual([{ pairId: 11, side: 'tg', cause: 'tg-bot-removed', action: 'deleted' }])
    expect(sqlStatements()).toHaveLength(1)
    expect(sqlStatements()[0]).toContain('DELETE FROM "ForwardPair"')
    expect(sqlStatements().some(s => s.includes('Message'))).toBe(false)
    expect(forwardMap.reload).toHaveBeenCalledTimes(1)
    expect(eventPublisherMocks.publishNotice).toHaveBeenCalledTimes(1)
  })

  it('writes PAIR_INACTIVE plus PAIR_LIFECYCLE_HARD_STOP_FLAG when hardDelete is false', async () => {
    dbMocks.rows = [pairRow()]
    const forwardMap = createForwardMap()
    const service = new PairLifecycleService(createInstance(), forwardMap, undefined, createTgBot(), { hardDelete: false })

    await service.handleTgChatUnavailable('-1002002')

    const values = dbMocks.executed[0].values as number[]
    expect(values[0] & PAIR_INACTIVE_FLAG).toBe(PAIR_INACTIVE_FLAG)
    expect(values[0] & PAIR_LIFECYCLE_HARD_STOP_FLAG).toBe(PAIR_LIFECYCLE_HARD_STOP_FLAG)
    expect(values[0] & 1).toBe(0) // does NOT poison user DISABLE_FORWARD
    expect(values[0] & 2).toBe(0) // does NOT poison user DISABLE_TG2Q
  })

  it('is idempotent when hardDelete is false: an already marked pair is skipped and no side effect runs', async () => {
    dbMocks.rows = [pairRow({ flags: PAIR_INACTIVE_FLAG })]
    const tgBot = createTgBot()
    const service = new PairLifecycleService(createInstance(), createForwardMap(), undefined, tgBot, {
      hardDelete: false,
      retitleTgChat: true,
    })

    const results = await service.handleTgChatUnavailable(-1002002, 'tg-bot-removed')

    expect(results).toEqual([{ pairId: 11, side: 'tg', cause: 'tg-bot-removed', action: 'skipped' }])
    expect(dbMocks.executed).toHaveLength(0)
    expect(tgBot.sendText).not.toHaveBeenCalled()
    expect(eventPublisherMocks.publishNotice).not.toHaveBeenCalled()
  })

  it('is idempotent at the SQL level when the row was flagged concurrently', async () => {
    dbMocks.rows = [pairRow()]
    dbMocks.affected = 0 // UPDATE ... AND flags & mask = 0 matched nothing
    const tgBot = createTgBot()
    const service = new PairLifecycleService(createInstance(), createForwardMap(), undefined, tgBot)

    const results = await service.handleTgChatUnavailable(-1002002)

    expect(results[0].action).toBe('skipped')
    expect(tgBot.sendText).not.toHaveBeenCalled()
  })

  it('coalesces concurrent duplicate events into a single cleanup', async () => {
    dbMocks.rows = [pairRow()]
    const service = new PairLifecycleService(createInstance(), createForwardMap(), undefined, createTgBot())

    const [a, b] = await Promise.all([
      service.handleTgChatUnavailable(-1002002),
      service.handleTgChatUnavailable(-1002002),
    ])

    expect(a).toEqual(b)
    expect(dbMocks.executed).toHaveLength(1)
  })

  it('does nothing when no pair is bound to that chat', async () => {
    dbMocks.rows = []
    const service = new PairLifecycleService(createInstance(), createForwardMap(), undefined, createTgBot())

    const results = await service.handleTgChatUnavailable(-1009999)

    expect(results).toEqual([])
    expect(dbMocks.executed).toHaveLength(0)
  })
})

describe('PairLifecycleService — QQ side', () => {
  it('marks every pair of the QQ group, both signs of qqRoomId', async () => {
    dbMocks.rows = [pairRow({ id: 1 }), pairRow({ id: 2, qqRoomId: BigInt(-30003) })]
    const service = new PairLifecycleService(createInstance(), createForwardMap(), undefined, createTgBot())

    const results = await service.handleQqChatUnavailable('30003', 7, 'qq-group-dissolved')

    expect(results.map(r => r.pairId)).toEqual([1, 2])
    expect(sqlStatements()).toHaveLength(2)

    // the lookup has to cover both +30003 and -30003, whichever sign was stored
    const roomFilter = dbMocks.lastWhere.conditions.find((condition: any) => condition.op === 'or')
    expect(roomFilter.conditions.map((condition: any) => condition.b)).toEqual([BigInt(30003), BigInt(-30003)])
  })

  it('ignores events addressed to another instance', async () => {
    dbMocks.rows = [pairRow()]
    const service = new PairLifecycleService(createInstance(), createForwardMap(), undefined, createTgBot())

    const results = await service.handleQqChatUnavailable('30003', 99)

    expect(results).toEqual([])
    expect(dbMocks.executed).toHaveLength(0)
  })

  it('prefixes the still-alive TG chat when the QQ target is gone', async () => {
    dbMocks.rows = [pairRow()]
    const editTitle = mock().mockResolvedValue(undefined)
    const tgBot = createTgBot({
      getChat: mock().mockResolvedValue({ chat: { title: 'NapGram 群' }, editTitle }),
    })
    const service = new PairLifecycleService(createInstance(), createForwardMap(), undefined, tgBot)

    await service.handleQqChatUnavailable('30003', 7, 'qq-bot-removed')

    expect(editTitle).toHaveBeenCalledWith('[已退群] NapGram 群')
  })

  it('prefixes [已解散] on disband and [已删除好友] on friend removal, skipping NAME_LOCKED and already-prefixed titles', async () => {
    dbMocks.rows = [pairRow()]
    const editTitle = mock().mockResolvedValue(undefined)
    const tgBot = createTgBot({
      getChat: mock()
        .mockResolvedValueOnce({ chat: { title: '测试群' }, editTitle })
        .mockResolvedValueOnce({ chat: { title: '[已退群] 测试群' }, editTitle })
        .mockResolvedValueOnce({ chat: { title: '好友群' }, editTitle }),
    })
    const service = new PairLifecycleService(createInstance(), createForwardMap(), undefined, tgBot)

    await service.handleQqChatUnavailable('30003', 7, 'qq-group-dissolved')
    expect(editTitle).toHaveBeenNthCalledWith(1, '[已解散] 测试群')

    await service.handleQqChatUnavailable('30003', 7, 'qq-bot-removed')
    expect(editTitle).toHaveBeenCalledTimes(1) // already prefixed with [已

    dbMocks.rows = [pairRow({ qqChatType: 'private' })]
    await service.handleQqChatUnavailable('30003', 7, 'qq-friend-removed')
    expect(editTitle).toHaveBeenNthCalledWith(2, '[已删除好友] 好友群')

    // NAME_LOCKED skips retitling
    editTitle.mockClear()
    dbMocks.rows = [pairRow({ flags: 131072 })]
    await service.handleQqChatUnavailable('30003', 7, 'qq-group-dissolved')
    expect(editTitle).not.toHaveBeenCalled()
  })

  it('falls back to tgUserBot when tgBot fails to retitle', async () => {
    dbMocks.rows = [pairRow()]
    const userEditTitle = mock().mockResolvedValue(undefined)
    const tgBot = createTgBot({
      getChat: mock().mockRejectedValue(new Error('CHAT_ADMIN_REQUIRED')),
    })
    const tgUserBot = {
      isOnline: true,
      getChat: mock().mockResolvedValue({ chat: { title: 'NapGram 群' }, editTitle: userEditTitle }),
    }
    const service = new PairLifecycleService(createInstance({ tgUserBot }), createForwardMap(), undefined, tgBot)

    await service.handleQqChatUnavailable('30003', 7, 'qq-group-dissolved')

    expect(userEditTitle).toHaveBeenCalledWith('[已解散] NapGram 群')
  })

  it('does not retitle twice with explicit suffix', async () => {
    dbMocks.rows = [pairRow()]
    const editTitle = mock().mockResolvedValue(undefined)
    const tgBot = createTgBot({
      getChat: mock().mockResolvedValue({ chat: { title: 'NapGram 群 [已失效]' }, editTitle }),
    })
    const service = new PairLifecycleService(createInstance(), createForwardMap(), undefined, tgBot, {
      retitleTgChat: true,
      inactiveTitleSuffix: ' [已失效]',
    })

    await service.handleQqChatUnavailable('30003', 7, 'qq-bot-removed')

    expect(editTitle).not.toHaveBeenCalled()
  })

  it('never retitles for a TG-side outage (the chat itself is gone)', async () => {
    dbMocks.rows = [pairRow()]
    const editTitle = mock().mockResolvedValue(undefined)
    const tgBot = createTgBot({
      getChat: mock().mockResolvedValue({ chat: { title: 'NapGram 群' }, editTitle }),
    })
    const service = new PairLifecycleService(createInstance(), createForwardMap(), undefined, tgBot, { retitleTgChat: true })

    await service.handleTgChatUnavailable(-1002002, 'tg-bot-removed')

    expect(tgBot.getChat).not.toHaveBeenCalled()
    expect(editTitle).not.toHaveBeenCalled()
  })
})

describe('PairLifecycleService — notifications', () => {
  it('notifies the instance owner in Telegram', async () => {
    dbMocks.rows = [pairRow()]
    const tgBot = createTgBot()
    const service = new PairLifecycleService(createInstance(), createForwardMap(), undefined, tgBot)

    await service.handleTgChatUnavailable(-1002002, 'tg-bot-removed')

    expect(tgBot.sendText).toHaveBeenCalledTimes(1)
    const [chatId, text] = tgBot.sendText.mock.calls[0]
    expect(chatId).toBe(900)
    expect(String(text)).toContain('配对失效')
  })

  it('honours DISABLE_ERROR_NOTIFY and notifyAdmin: false', async () => {
    dbMocks.rows = [pairRow()]
    const mutedBot = createTgBot()
    await new PairLifecycleService(createInstance({ flags: 1048576 }), createForwardMap(), undefined, mutedBot)
      .handleTgChatUnavailable(-1002002)
    expect(mutedBot.sendText).not.toHaveBeenCalled()

    dbMocks.executed = []
    const quietBot = createTgBot()
    await new PairLifecycleService(createInstance(), createForwardMap(), undefined, quietBot, { notifyAdmin: false })
      .handleTgChatUnavailable(-1002002)
    expect(quietBot.sendText).not.toHaveBeenCalled()
  })

  it('survives a failing notification / publisher', async () => {
    dbMocks.rows = [pairRow()]
    const tgBot = createTgBot({ sendText: mock().mockRejectedValue(new Error('blocked')) })
    eventPublisherMocks.publishNotice.mockRejectedValueOnce(new Error('nope'))
    const service = new PairLifecycleService(createInstance(), createForwardMap(), undefined, tgBot)

    const results = await service.handleTgChatUnavailable(-1002002)

    expect(results[0].action).toBe('deleted')
    await flush()
  })
})

describe('PairLifecycleService — hard delete default & opt-out', () => {
  it('deletes the pair row by default and leaves Message untouched', async () => {
    dbMocks.rows = [pairRow()]
    const forwardMap = createForwardMap()
    const service = new PairLifecycleService(createInstance(), forwardMap, undefined, createTgBot())

    const results = await service.handleTgChatUnavailable(-1002002, 'tg-chat-deleted')

    expect(results[0].action).toBe('deleted')
    expect(sqlStatements()[0]).toContain('DELETE FROM "ForwardPair"')
    expect(sqlStatements().some(s => s.includes('Message'))).toBe(false)
    expect(forwardMap.reload).toHaveBeenCalledTimes(1)
  })

  it('keeps the row when hardDelete is explicitly false', async () => {
    dbMocks.rows = [pairRow()]
    await new PairLifecycleService(createInstance(), createForwardMap(), undefined, createTgBot(), { hardDelete: false })
      .handleTgChatUnavailable(-1002002)

    expect(sqlStatements().some(s => s.includes('DELETE'))).toBe(false)
    expect(sqlStatements()[0]).toContain('UPDATE "ForwardPair"')
  })
})

describe('PairLifecycleService — passive wiring', () => {
  it('deletes the group pair when the bot itself is removed (uin === self)', async () => {
    const qqClient = createQQClient(10001)
    dbMocks.rows = [pairRow()]
    const service = PairLifecycleService.attach(createInstance(), createForwardMap(), qqClient as any, createTgBot())

    qqClient.emit('group.decrease', '30003', '10001')
    await flush()
    await flush()

    expect(dbMocks.executed).toHaveLength(1)
    expect(sqlStatements()[0]).toContain('DELETE FROM "ForwardPair"')

    service.stop()
    expect(qqClient.listenerCount('group.decrease')).toBe(0)
  })

  it('handles subType === disband even when left uin is not selfUin', async () => {
    const qqClient = createQQClient(10001)
    dbMocks.rows = [pairRow()]
    const editTitle = mock().mockResolvedValue(undefined)
    const tgBot = createTgBot({
      getChat: mock().mockResolvedValue({ chat: { title: 'MyGroup' }, editTitle }),
    })
    PairLifecycleService.attach(createInstance(), createForwardMap(), qqClient as any, tgBot)

    qqClient.emit('group.decrease', '30003', '99999', { subType: 'disband', operatorId: '99999' })
    await flush()
    await flush()

    expect(dbMocks.executed).toHaveLength(1)
    expect(sqlStatements()[0]).toContain('DELETE FROM "ForwardPair"')
    expect(editTitle).toHaveBeenCalledWith('[已解散] MyGroup')
  })

  it('falls back to instance.qq.uin when qqClient.uin is 0', async () => {
    const qqClient = createQQClient(0)
    dbMocks.rows = [pairRow()]
    const instance = createInstance({ qq: { uin: '10001' } })
    PairLifecycleService.attach(instance, createForwardMap(), qqClient as any, createTgBot())

    qqClient.emit('group.decrease', '30003', '10001')
    await flush()
    await flush()

    expect(dbMocks.executed).toHaveLength(1)
    expect(sqlStatements()[0]).toContain('DELETE FROM "ForwardPair"')
  })

  it('ignores another member leaving', async () => {
    const qqClient = createQQClient(10001)
    dbMocks.rows = [pairRow()]
    PairLifecycleService.attach(createInstance(), createForwardMap(), qqClient as any, createTgBot())

    qqClient.emit('group.decrease', '30003', '88888')
    await flush()

    expect(dbMocks.executed).toHaveLength(0)
  })

  it('never marks a pair when a stranger leaves and selfUin is still unknown', async () => {
    // 启动早期 `qqClient.uin` 还没填：以前的守卫 `selfUin && left !== selfUin` 直接短路，
    // 任何陌生人退群都会把整群打进 PAIR_INACTIVE_FLAG 的永久静音（只能重绑恢复）。
    const qqClient = createQQClient('')
    dbMocks.rows = [pairRow()]
    PairLifecycleService.attach(createInstance(), createForwardMap(), qqClient as any, createTgBot())

    qqClient.emit('group.decrease', '30003', '88888')
    await flush()
    await flush()

    expect(dbMocks.executed).toHaveLength(0)
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ groupId: '30003', leftUin: '88888', cause: 'self-uin-unknown' }),
      expect.stringContaining('qqClient.uin 未知'),
    )
  })

  it('marks the pair when the bot itself is kicked, using the subType hint', async () => {
    const qqClient = createQQClient(10001)
    dbMocks.rows = [pairRow()]
    PairLifecycleService.attach(createInstance(), createForwardMap(), qqClient as any, createTgBot())

    // NapCat 带 sub_type/operator_id 时通过第三参数传进来（`kick_me` = 自己被踢）
    qqClient.emit('group.decrease', '30003', '10001', { subType: 'kick_me', operatorId: '99999' })
    await flush()
    await flush()

    expect(dbMocks.executed).toHaveLength(1)
    expect(sqlStatements()[0]).toContain('DELETE FROM "ForwardPair"')
  })

  it('treats a group.decrease without uin as a dissolved group', async () => {
    const qqClient = createQQClient(10001)
    dbMocks.rows = [pairRow()]
    PairLifecycleService.attach(createInstance(), createForwardMap(), qqClient as any, createTgBot())

    qqClient.emit('group.decrease', '30003', '0')
    await flush()
    await flush()

    expect(dbMocks.executed).toHaveLength(1)
  })

  it('observes TG chat-member updates without deactivating pairs', async () => {
    const tgBot = createTgBot()
    dbMocks.rows = [pairRow()]
    const service = PairLifecycleService.attach(createInstance(), createForwardMap(), createQQClient() as any, tgBot)

    const handler = tgBot.dispatcher.onChatMemberUpdate.mock.calls[0][0]

    handler({ isSelf: false, type: 'kicked', chat: { id: -1002002 } })
    await flush()
    expect(dbMocks.executed).toHaveLength(0)

    handler({ isSelf: true, type: 'promoted', chat: { id: -1002002 } })
    await flush()
    expect(dbMocks.executed).toHaveLength(0)

    // mtcute also emits these on initial sync and permission changes, so a
    // member update must never deactivate a pair on its own; deactivation is
    // error-driven (an actual failed send) instead.
    handler({ isSelf: true, type: 'kicked', chat: { id: -1002002 } })
    await flush()
    await flush()
    expect(dbMocks.executed).toHaveLength(0)

    service.stop()
    expect(tgBot.dispatcher.offChatMemberUpdate).toHaveBeenCalledWith(handler)
  })

  it('attaches and detaches chat_member descriptor via addUpdateHandler/removeUpdateHandler when available', () => {
    const tgBot = createTgBot({
      dispatcher: {
        addUpdateHandler: mock(),
        removeUpdateHandler: mock(),
      },
    })
    const service = PairLifecycleService.attach(createInstance(), createForwardMap(), createQQClient() as any, tgBot)

    expect(tgBot.dispatcher.addUpdateHandler).toHaveBeenCalledTimes(1)
    const descriptor = tgBot.dispatcher.addUpdateHandler.mock.calls[0][0]
    expect(descriptor.name).toBe('chat_member')
    expect(typeof descriptor.callback).toBe('function')
    expect(descriptor.callback({ isSelf: false, type: 'kicked', chat: { id: -1002002 } })).toBe('continue')

    service.stop()
    expect(tgBot.dispatcher.removeUpdateHandler).toHaveBeenCalledWith(descriptor)
  })

  it('does not blow up when the TG dispatcher has no chat-member API', () => {
    const tgBot = createTgBot({ dispatcher: {} })
    expect(() => PairLifecycleService.attach(createInstance(), createForwardMap(), createQQClient() as any, tgBot)).not.toThrow()
  })
})

describe('PairLifecycleService — error classification', () => {
  it('treats every "chat is gone / no rights" code as permanent', () => {
    for (const code of ['CHANNEL_PRIVATE', 'CHAT_WRITE_FORBIDDEN', 'USER_BANNED_IN_CHANNEL', 'CHANNEL_INVALID', 'PEER_ID_INVALID'])
      expect(isPermanentTgChatError(new Error(`Telegram API error 400: ${code}`))).toBe(true)
  })

  it('names the permanent code used in logs', () => {
    expect(describePermanentTgChatError(new Error('Telegram API error 400: CHANNEL_PRIVATE'))).toBe('CHANNEL_PRIVATE')
    expect(describePermanentTgChatError(new Error('USER_BANNED_IN_CHANNEL'))).toBe('USER_BANNED_IN_CHANNEL')
    expect(describePermanentTgChatError(new Error('429: FLOOD_WAIT_30'))).toBeNull()
  })

  it('recognises permanent TG failures', () => {
    expect(isPermanentTgChatError(new Error('CHAT_WRITE_FORBIDDEN'))).toBe(true)
    expect(isPermanentTgChatError({ description: 'CHANNEL_INVALID' })).toBe(true)
    expect(isPermanentTgChatError(new Error('A wait of 30 seconds is required (FLOOD_WAIT_30)'))).toBe(false)
    expect(isPermanentTgChatError(null)).toBe(false)
  })

  it('recognises permanent QQ failures', () => {
    expect(isPermanentQqChatError(new Error('GROUP_NOT_EXIST'))).toBe(true)
    expect(isPermanentQqChatError(new Error('群不存在'))).toBe(true)
    expect(isPermanentQqChatError(new Error('timeout'))).toBe(false)
  })

  it('marks from a send failure, throttles repeats, and ignores transient errors', async () => {
    dbMocks.rows = [pairRow()]
    const service = new PairLifecycleService(createInstance(), createForwardMap(), undefined, createTgBot())

    service.noteTgChatError(-1002002, new Error('FLOOD_WAIT_30'))
    await flush()
    expect(dbMocks.executed).toHaveLength(0)

    service.noteTgChatError(-1002002, new Error('CHAT_WRITE_FORBIDDEN'))
    await flush()
    await flush()
    expect(dbMocks.executed).toHaveLength(1)

    // second permanent failure within the throttle window is ignored
    service.noteTgChatError(-1002002, new Error('CHAT_WRITE_FORBIDDEN'))
    await flush()
    expect(dbMocks.executed).toHaveLength(1)
  })
})

describe('isPairInactive', () => {
  it('reads the marker bit', () => {
    expect(isPairInactive({ flags: 0 })).toBe(false)
    expect(isPairInactive({ flags: 1 })).toBe(false)
    expect(isPairInactive({ flags: PAIR_INACTIVE_FLAG })).toBe(true)
    expect(isPairInactive({ flags: PAIR_INACTIVE_FLAG | 3 })).toBe(true)
    expect(isPairInactive(null)).toBe(false)
    expect(isPairInactive(undefined)).toBe(false)
  })
})

describe('markPairInactive / clearPairInactive', () => {
  it('marks PAIR_INACTIVE only, mutates the live record, and is idempotent', async () => {
    const pair = {
      id: 173,
      instanceId: 7,
      flags: 0,
      qqRoomId: BigInt(300173),
      qqChatType: 'group',
      tgChatId: BigInt(-1002000173),
    }

    expect(await markPairInactive(pair, 'CHANNEL_PRIVATE')).toBe(true)
    expect(isPairInactive(pair)).toBe(true)
    // 只置失效位：同步侧不该顺手关掉两个方向
    expect(pair.flags & (1 | 2)).toBe(0)
    expect(sqlStatements()).toHaveLength(1)
    expect(sqlStatements()[0]).toContain('UPDATE "ForwardPair"')
    expect(sqlStatements().some(statement => statement.includes('DELETE'))).toBe(false)
    expect(loggerMocks.warn.mock.calls[0][0]).toMatchObject({ pairId: 173, cause: 'CHANNEL_PRIVATE' })

    // 库里该位已经是 1（UPDATE 0 行）：不再重复处理
    dbMocks.affected = 0
    expect(await markPairInactive(pair, 'CHANNEL_PRIVATE')).toBe(false)
  })

  it('still marks in memory when the DB write fails', async () => {
    dbMocks.execute = mock(async (query: any) => {
      dbMocks.executed.push(query)
      throw new Error('db down')
    })
    const pair = { id: 174, flags: 0 }

    expect(await markPairInactive(pair, 'CHANNEL_PRIVATE')).toBe(true)
    expect(isPairInactive(pair)).toBe(true)
  })

  it('clears the marker when the pair is reachable again', async () => {
    const pair = { id: 173, flags: PAIR_INACTIVE_FLAG }

    expect(await clearPairInactive(pair)).toBe(true)
    expect(isPairInactive(pair)).toBe(false)
    expect(sqlStatements()[0]).toContain('UPDATE "ForwardPair"')
    expect(sqlStatements()[0]).toContain('&')
  })

  it('keeps pairs that were hard-stopped by lifecycle cleanup inactive, while allowing user flags to revive', async () => {
    const hardStopped = { id: 175, flags: PAIR_INACTIVE_FLAG | PAIR_LIFECYCLE_HARD_STOP_FLAG }
    expect(await clearPairInactive(hardStopped)).toBe(false)
    expect(isPairInactive(hardStopped)).toBe(true)
    expect(sqlStatements()).toHaveLength(0)

    const userFlagged = { id: 176, flags: PAIR_INACTIVE_FLAG | 1 | 2 }
    expect(await clearPairInactive(userFlagged)).toBe(true)
    expect(isPairInactive(userFlagged)).toBe(false)
  })
})

describe('PairLifecycleService — degraded pairs', () => {
  function createService() {
    return new PairLifecycleService(createInstance(), createForwardMap(), undefined, createTgBot())
  }

  it('writes PAIR_DEGRADED_FLAG without switching forwarding off', async () => {
    const service = createService()

    const marked = await service.markPairDegraded(
      { id: 11, flags: 0, tgChatId: BigInt(-1002002), qqRoomId: BigInt(30003) },
      'CHANNEL_PRIVATE',
      'CHANNEL_PRIVATE: the channel is private',
    )

    expect(marked).toBe(true)
    expect(sqlStatements()[0]).toContain('UPDATE "ForwardPair"')
    const values = dbMocks.executed[0].values as number[]
    expect(values[0] & PAIR_DEGRADED_FLAG).toBe(PAIR_DEGRADED_FLAG)
    // degraded 只是标记：不能顺手把两个方向关掉（那是 PAIR_INACTIVE_FLAG 的职责）
    expect(values[0] & 1).toBe(0)
    expect(values[0] & 2).toBe(0)
    expect(values[0] & PAIR_INACTIVE_FLAG).toBe(0)
    // 一次事件一条告警
    expect(loggerMocks.warn).toHaveBeenCalledTimes(1)
    expect(String(loggerMocks.warn.mock.calls[0][1])).toContain('degraded')
    expect(loggerMocks.warn.mock.calls[0][0]).toMatchObject({ pairId: 11, cause: 'CHANNEL_PRIVATE' })
  })

  it('stays quiet when the flag is already set (SQL guard makes the write a no-op)', async () => {
    dbMocks.affected = 0
    const service = createService()

    const marked = await service.markPairDegraded({ id: 11, flags: PAIR_DEGRADED_FLAG }, 'USER_BANNED')

    expect(marked).toBe(false)
    expect(loggerMocks.warn).not.toHaveBeenCalled()
  })

  it('keeps the reason on the in-memory pair record', async () => {
    const service = createService()
    const pair: any = { id: 11, flags: 0, qqRoomId: BigInt(30003) }

    await service.markPairDegraded(pair, 'USER_BANNED', 'USER_BANNED_IN_CHANNEL: banned')
    pair.flags = PAIR_DEGRADED_FLAG // 模拟库里那次 UPDATE 落盘

    expect(pair.degradedCause).toBe('USER_BANNED')
    expect(pair.degradedDetail).toContain('USER_BANNED_IN_CHANNEL')
    expect(typeof pair.degradedAt).toBe('number')
    expect(isPairDegraded(pair)).toBe(true)
  })

  it('ignores an unusable pair id instead of touching the database', async () => {
    const service = createService()

    expect(await service.markPairDegraded({ id: 0 }, 'PEER_ID_INVALID')).toBe(false)
    expect(await service.markPairDegraded({}, 'CHAT_WRITE_FORBIDDEN')).toBe(false)
    expect(dbMocks.executed).toHaveLength(0)
  })
})

describe('isPairDegraded', () => {
  it('reads the degraded bit', () => {
    expect(isPairDegraded({ flags: 0 })).toBe(false)
    expect(isPairDegraded({ flags: PAIR_INACTIVE_FLAG })).toBe(false)
    expect(isPairDegraded({ flags: PAIR_DEGRADED_FLAG })).toBe(true)
    expect(isPairDegraded({ flags: PAIR_DEGRADED_FLAG | PAIR_INACTIVE_FLAG })).toBe(true)
    expect(isPairDegraded(null)).toBe(false)
  })
})
