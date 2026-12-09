import { afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'

const loggerMocks = (() => ({
  debug: mock(),
  info: mock(),
  warn: mock(),
  error: mock(),
}))()

const queryResult = (() => (
  rows: Record<string, unknown>[] = [],
  rowCount = rows.length,
) => ({
  rows,
  rowCount,
  command: 'SELECT',
  oid: 0,
  fields: [],
}))()

mock.module('@napgram/db-kit', async () => ({
  db: {
    execute: mock().mockResolvedValue(queryResult([], 1)),
  },
  sql: mock((strings: TemplateStringsArray, ...values: unknown[]) => ({ strings: [...strings], values })),
}))

mock.module('@napgram/logger-kit', async () => ({
  getLogger: mock(() => loggerMocks),
}))

mock.module('../../../capabilities/logging.js', () => ({
  getLogger: mock(() => loggerMocks),
}))

const { db } = await import('@napgram/db-kit')
const {
  addForwardPairWithChatType,
  clearForwardPairByQQCache,
  FORWARD_PAIR_TG_CONFLICT,
  ForwardPairTgConflictError,
  findPairByQQWithChatType,
  findPairByTGWithChatType,
  formatQqChatTypeLabel,
  getForwardPairChatType,
  invalidateForwardPairByQQCache,
  normalizeQqChatType,
  parseQqChatType,
  qqChatTypeFromMessage,
  qqChatTypeToMessageChatType,
  removeForwardPairById,
} = await import('../ForwardPairChatType.js')

function createRawPair(overrides: Record<string, unknown> = {}) {
  return {
    id: 10,
    qqRoomId: '20002',
    tgChatId: '-10040004',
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
    qqChatType: 'private',
    qqDisplayName: 'Alice',
    tgProvisionedByUserSessionId: '66',
    autoCreated: true,
    ...overrides,
  }
}

function createForwardMap(overrides: Record<string, unknown> = {}) {
  return {
    findByTG: mock(),
    findByQQ: mock(),
    getAll: mock().mockReturnValue([]),
    reload: mock().mockResolvedValue(undefined),
    add: mock(),
    ...overrides,
  } as any
}

describe('forwardPairChatType', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    db.execute.mockReset()
    db.execute.mockResolvedValue(queryResult([], 1))
    clearForwardPairByQQCache()
  })

  afterEach(() => {
    mock.restore()
  })

  it('normalizes, parses, and formats QQ chat type aliases', () => {
    expect(normalizeQqChatType(' qq_group ')).toBe('group')
    expect(normalizeQqChatType('好友')).toBe('private')
    expect(normalizeQqChatType('unknown')).toBe('group')
    expect(normalizeQqChatType(undefined)).toBe('group')
    expect(parseQqChatType('qq-friend')).toBe('private')
    expect(parseQqChatType('群聊')).toBe('group')
    expect(parseQqChatType('unknown')).toBeUndefined()
    expect(parseQqChatType(123)).toBeUndefined()
    expect(qqChatTypeFromMessage({ chat: { type: 'private' } } as any)).toBe('private')
    expect(qqChatTypeToMessageChatType('group')).toBe('group')
    expect(formatQqChatTypeLabel('private')).toBe('QQ 好友')
    expect(formatQqChatTypeLabel('group')).toBe('QQ 群')
  })

  it('returns group for missing pairs and existing chat type without database access', async () => {
    await expect(getForwardPairChatType(undefined)).resolves.toBe('group')

    const pair = { id: 10, qqChatType: 'friend' } as any
    await expect(getForwardPairChatType(pair)).resolves.toBe('private')

    expect(db.execute).not.toHaveBeenCalled()
  })

  it('loads and attaches chat type for pairs without an in-memory type', async () => {
    const pair = { id: 10 } as any
    db.execute.mockResolvedValueOnce(queryResult([createRawPair({ qqChatType: 'private' })]))

    await expect(getForwardPairChatType(pair)).resolves.toBe('private')

    expect(pair.qqChatType).toBe('private')
    expect(db.execute).toHaveBeenCalledTimes(1)
  })

  it('falls back to group when legacy databases lack personal-mode columns', async () => {
    db.execute.mockRejectedValueOnce(new Error('column qqChatType does not exist'))

    await expect(getForwardPairChatType({ id: 10 } as any)).resolves.toBe('group')

    expect(loggerMocks.debug).not.toHaveBeenCalled()
  })

  it('logs unexpected chat type lookup failures and falls back to group', async () => {
    const error = new Error('network down')
    db.execute.mockRejectedValueOnce(error)

    await expect(getForwardPairChatType({ id: 10 } as any)).resolves.toBe('group')

    expect(loggerMocks.debug).toHaveBeenCalledWith(error, 'Failed to read qqChatType for pair 10')
  })

  it('finds TG pairs and attaches chat type from storage', async () => {
    const loaded = { id: 10 } as any
    const forwardMap = createForwardMap({
      findByTG: mock().mockReturnValue(loaded),
    })
    db.execute.mockResolvedValueOnce(queryResult([createRawPair({ qqChatType: 'private' })]))

    const pair = await findPairByTGWithChatType(forwardMap, -10040004, undefined, false)

    expect(pair).toBe(loaded)
    expect(pair?.qqChatType).toBe('private')
    expect(forwardMap.findByTG).toHaveBeenCalledWith(-10040004, undefined, false)
  })

  it('returns undefined safely when forwardMap is missing findByTG or findByQQ', async () => {
    await expect(findPairByTGWithChatType(undefined as any, -10040004, undefined, false)).resolves.toBeUndefined()
    await expect(findPairByTGWithChatType({} as any, -10040004, undefined, false)).resolves.toBeUndefined()
    await expect(findPairByQQWithChatType(undefined as any, 7, 20002, 'group')).resolves.toBeUndefined()
    await expect(findPairByQQWithChatType({} as any, 7, 20002, 'group')).resolves.toBeUndefined()
    expect(db.execute).not.toHaveBeenCalled()
  })

  it('returns undefined when no TG pair exists', async () => {
    const forwardMap = createForwardMap({ findByTG: mock().mockReturnValue(undefined) })

    await expect(findPairByTGWithChatType(forwardMap, -10040004, undefined, false)).resolves.toBeUndefined()

    expect(db.execute).not.toHaveBeenCalled()
  })

  it('finds QQ pairs from storage and prefers loaded pair instances', async () => {
    const loaded = { id: 10, qqRoomId: BigInt(20002) } as any
    const forwardMap = createForwardMap({
      getAll: mock().mockReturnValue([loaded]),
    })
    db.execute.mockResolvedValueOnce(queryResult([createRawPair({ id: 10, qqChatType: 'private' })]))

    const pair = await findPairByQQWithChatType(forwardMap, 7, 20002, 'private')

    expect(pair).toBe(loaded)
    expect(pair?.qqChatType).toBe('private')
  })

  it('answers from the in-memory QQ map without touching the database', async () => {
    const loaded = { id: 10, qqRoomId: BigInt(20002), qqChatType: 'group' } as any
    const forwardMap = createForwardMap({
      findByQQ: mock().mockReturnValue(loaded),
    })

    const pair = await findPairByQQWithChatType(forwardMap, 7, 20002, 'group')

    expect(pair).toBe(loaded)
    expect(db.execute).not.toHaveBeenCalled()
  })

  it('hits the database only on a map miss and then serves the backfilled entry', async () => {
    const forwardMap = createForwardMap()
    db.execute.mockResolvedValue(queryResult([createRawPair({ qqChatType: 'group' })]))

    await findPairByQQWithChatType(forwardMap, 7, 20002, 'group')
    await findPairByQQWithChatType(forwardMap, 7, 20002, 'group')

    expect(db.execute).toHaveBeenCalledTimes(1)
  })

  it('re-queries the database after the cache is invalidated (pairs disabled/rebound)', async () => {
    const forwardMap = createForwardMap()
    db.execute.mockResolvedValue(queryResult([createRawPair({ qqChatType: 'group' })]))

    await findPairByQQWithChatType(forwardMap, 7, 20002, 'group')
    invalidateForwardPairByQQCache(7, 20002, 'group')
    await findPairByQQWithChatType(forwardMap, 7, 20002, 'group')

    expect(db.execute).toHaveBeenCalledTimes(2)
  })

  it('falls back to loaded group mappings only for group lookups', async () => {
    const fallback = { id: 11, qqRoomId: BigInt(20002) } as any
    const forwardMap = createForwardMap({
      findByQQ: mock().mockReturnValue(fallback),
    })
    db.execute.mockResolvedValue(queryResult())

    await expect(findPairByQQWithChatType(forwardMap, 7, 20002, 'private')).resolves.toBeUndefined()
    const groupPair = await findPairByQQWithChatType(forwardMap, 7, 20002, 'group')

    expect(groupPair).toBe(fallback)
    expect(groupPair?.qqChatType).toBe('group')
  })

  it('uses legacy fallback for missing group columns and rejects private fallback', async () => {
    const forwardMap = createForwardMap({
      add: mock().mockResolvedValue({ id: 12, qqRoomId: BigInt(20002) }),
    })
    db.execute.mockRejectedValue(new Error('no such column: qqChatType'))

    const groupPair = await addForwardPairWithChatType(forwardMap, 7, 20002, -10040004, BigInt(9), 'group')

    expect(groupPair.qqChatType).toBe('group')
    expect(forwardMap.add).toHaveBeenCalledWith(20002, -10040004, BigInt(9))
    await expect(addForwardPairWithChatType(forwardMap, 7, 10001, -10040004, undefined, 'private'))
      .rejects
      .toThrow('数据库尚未应用个人模式迁移，无法绑定 QQ 好友')
  })

  it('throws a readable conflict instead of silently returning the existing TG pair', async () => {
    // 本实例里这个 TG 会话已经绑给另一条 QQ 配对
    const existingTg = createRawPair({ id: 20, qqChatType: 'group', instanceId: 4, qqRoomId: '30003' })
    const forwardMap = createForwardMap({
      findByTG: mock().mockReturnValue(existingTg),
      findByQQ: mock().mockReturnValue(undefined),
    })
    db.execute.mockResolvedValue(queryResult())

    const error = await addForwardPairWithChatType(forwardMap, 7, 20002, -10040004, undefined, 'group')
      .then(() => null, (error: unknown) => error as any)

    expect(error).toBeInstanceOf(ForwardPairTgConflictError)
    expect(error.code).toBe(FORWARD_PAIR_TG_CONFLICT)
    expect(error.boundInstanceId).toBe(4)
    expect(error.boundQqRoomId).toBe(BigInt(30003))
    expect(error.message).toContain('该 TG 会话已被实例 #4 绑定')
    expect(error.message).toContain('/unbind')
    expect(forwardMap.reload).not.toHaveBeenCalled()
  })

  it('rejects a new pair when another instance already owns the same TG chat', async () => {
    // 本实例内存表里没有：冲突只能靠插入前的全库归属查询发现
    const forwardMap = createForwardMap({
      findByTG: mock().mockReturnValue(undefined),
      findByQQ: mock().mockReturnValue(undefined),
    })
    db.execute
      .mockResolvedValueOnce(queryResult())
      .mockResolvedValueOnce(queryResult([{ id: 30, instanceId: 2, qqRoomId: '40004' }]))

    const error = await addForwardPairWithChatType(forwardMap, 7, 20002, -10040004, undefined, 'group')
      .then(() => null, (error: unknown) => error as any)

    expect(error).toBeInstanceOf(ForwardPairTgConflictError)
    expect(error.boundInstanceId).toBe(2)
    expect(error.boundQqRoomId).toBe(BigInt(40004))
    expect(error.message).toContain('该 TG 会话已被实例 #2 绑定')
    // calls[0]=QQ 反查, calls[1]=跨实例归属查询；没有任何 INSERT
    expect(db.execute).toHaveBeenCalledTimes(2)
    expect(forwardMap.reload).not.toHaveBeenCalled()
  })

  it('updates an existing QQ pair and returns the reloaded TG pair', async () => {
    const existingQq = createRawPair({ id: 21, qqChatType: 'group', qqDisplayName: 'Old Name' })
    const reloaded = { id: 21, qqChatType: 'group', tgChatId: BigInt(-10040004) } as any
    const forwardMap = createForwardMap({
      findByTG: mock()
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(reloaded),
    })
    db.execute
      .mockResolvedValueOnce(queryResult([existingQq]))
      .mockResolvedValueOnce(queryResult()) // 跨实例归属查询：没人占着
      .mockResolvedValueOnce(queryResult([], 1))

    const pair = await addForwardPairWithChatType(forwardMap, 7, 20002, -10040004, BigInt(9), 'group', {
      qqDisplayName: 'New Name',
      autoCreated: true,
      forwardMode: '11',
      nicknameMode: '10',
    })

    expect(pair).toBe(reloaded)
    expect(db.execute).toHaveBeenCalledTimes(3)
    // calls[0]=QQ 反查, calls[1]=跨实例归属检查, calls[2]=UPDATE
    expect((db.execute.mock.calls[2][0] as any).values).toEqual([
      BigInt(-10040004),
      BigInt(9),
      'group',
      'New Name',
      66,
      true,
      '11',
      '10',
      21,
    ])
    expect(forwardMap.reload).toHaveBeenCalled()
  })

  it('inserts a new typed pair and throws if reload cannot observe it', async () => {
    const forwardMap = createForwardMap({
      findByTG: mock().mockReturnValue(undefined),
      findByQQ: mock().mockReturnValue(undefined),
    })
    db.execute
      .mockResolvedValueOnce(queryResult())
      .mockResolvedValueOnce(queryResult())
      .mockResolvedValueOnce(queryResult([], 1))

    await expect(addForwardPairWithChatType(forwardMap, 7, 20002, -10040004, undefined, 'group', {
      qqDisplayName: 'Group Name',
      tgProvisionedByUserSessionId: 66,
      autoCreated: true,
    })).rejects.toThrow('绑定失败：操作未生效，请重试')

    // calls[0]=QQ 反查, calls[1]=跨实例归属检查, calls[2]=INSERT
    expect((db.execute.mock.calls[2][0] as any).values.slice(0, 10)).toEqual([
      BigInt(20002),
      BigInt(-10040004),
      null,
      7,
      'group',
      'Group Name',
      66,
      true,
      null,
      null,
    ])
  })

  it('removes pairs by id and reports row count', async () => {
    const forwardMap = createForwardMap()
    db.execute.mockResolvedValueOnce(queryResult([], 0))

    await expect(removeForwardPairById(forwardMap, 10)).resolves.toBe(false)
    expect(forwardMap.reload).toHaveBeenCalledTimes(1)

    // The helper now deletes with RETURNING and counts rows, because bun-sql
    // does not expose the node-postgres rowCount field.
    db.execute.mockResolvedValueOnce(queryResult([{ id: 11 }]))
    await expect(removeForwardPairById(forwardMap, 11)).resolves.toBe(true)
    expect(forwardMap.reload).toHaveBeenCalledTimes(2)
  })
})

/**
 * 超级群迁移自愈：`chat_migrate_to` 之后 pair 里的 `tgChatId` 是废值，
 * 不自动改指就静默断联（全仓 0 命中过这个动作）。
 */
describe('applyTgChatMigration', () => {
  let mod: any
  let db: any

  beforeAll(async () => {
    mod = await import('../ForwardPairChatType.js')
    ;({ db } = await import('@napgram/db-kit'))
  })

  beforeEach(() => {
    db.execute.mockReset()
    loggerMocks.warn.mockClear()
  })

  /** SELECT 出来的旧行（迁移前指向旧群）。 */
  function oldRows(rows: Record<string, unknown>[] = [{ id: 10, instanceId: 7, qqRoomId: '20002', qqChatType: 'group' }]) {
    db.execute.mockResolvedValueOnce({ rows })
  }

  it('把指向旧群的配对改指新群，apiKey 等字段交给 addForwardPairWithChatType 的 UPDATE 保留', async () => {
    oldRows()
    const forwardMap: any = {}
    const updatePair = mock().mockResolvedValue({ id: 10 })

    const outcome = await mod.applyTgChatMigration(forwardMap, '-123456', '-1001234567890', { updatePair })

    expect(updatePair).toHaveBeenCalledWith(forwardMap, 7, '20002', -1001234567890n, undefined, 'group')
    expect(outcome.failed).toHaveLength(0)
    expect(outcome.updated).toEqual([{
      pairId: 10,
      instanceId: 7,
      qqRoomId: '20002',
      oldChatId: '-123456',
      newChatId: '-1001234567890',
    }])
  })

  it('没有配对指向旧群：什么都不做（不是错误）', async () => {
    oldRows([])
    const updatePair = mock()

    const outcome = await mod.applyTgChatMigration({} as any, '-123456', '-1001234567890', { updatePair })

    expect(updatePair).not.toHaveBeenCalled()
    expect(outcome).toEqual({ updated: [], failed: [] })
  })

  it('新群已被别的配对占着：中标 failed + warn，不吞掉原因', async () => {
    oldRows()
    const conflict = new mod.ForwardPairTgConflictError({
      tgChatId: -1001234567890,
      instanceId: 9,
      pairId: 99,
      qqRoomId: '30003',
    })
    const updatePair = mock().mockRejectedValue(conflict)

    const outcome = await mod.applyTgChatMigration({} as any, '-123456', '-1001234567890', { updatePair })

    expect(outcome.updated).toHaveLength(0)
    expect(outcome.failed).toHaveLength(1)
    expect(outcome.failed[0].pairId).toBe(10)
    expect(outcome.failed[0].error).toContain('已绑定')
    expect(loggerMocks.warn).toHaveBeenCalledTimes(1)
  })

  it('新旧 chatId 相同：直接返回，不查库也不改（幂等）', async () => {
    const updatePair = mock()

    const outcome = await mod.applyTgChatMigration({} as any, '-1001234567890', '-1001234567890', { updatePair })

    expect(db.execute).not.toHaveBeenCalled()
    expect(outcome).toEqual({ updated: [], failed: [] })
  })

  it('传 instanceId 时在 SELECT 中按 instanceId 过滤', async () => {
    oldRows([{ id: 10, instanceId: 7, qqRoomId: '20002', qqChatType: 'group' }])
    const updatePair = mock().mockResolvedValue({ id: 10 })

    const outcome = await mod.applyTgChatMigration({} as any, '-123456', '-1001234567890', { updatePair, instanceId: 7 })

    expect(outcome.updated).toHaveLength(1)
    const sqlArg = db.execute.mock.calls[0][0]
    expect(sqlArg.strings.join(' ')).toContain('"instanceId"')
    expect(sqlArg.values).toEqual([-123456n, 7])
  })
})
