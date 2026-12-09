import { beforeEach, describe, expect, it, mock } from 'bun:test'

const findFirstMock = mock()
const findManyMock = mock()
const selectGroupByMock = mock()
const updateWhereMock = mock(async () => undefined)
const updateSetMock = mock(() => ({ where: updateWhereMock }))

const schemaMock = {
  qqRequest: {
    id: 'qqRequest.id',
    instanceId: 'qqRequest.instanceId',
    flag: 'qqRequest.flag',
    type: 'qqRequest.type',
    status: 'qqRequest.status',
    createdAt: 'qqRequest.createdAt',
  },
}

const dbMock = {
  query: {
    qqRequest: {
      findFirst: findFirstMock,
      findMany: findManyMock,
    },
  },
  select: mock(() => ({
    from: mock(() => ({
      where: mock(() => ({
        groupBy: selectGroupByMock,
      })),
    })),
  })),
  update: mock(() => ({
    set: updateSetMock,
  })),
}

mock.module('@napgram/request-kit', () => ({
  db: dbMock,
  schema: schemaMock,
  eq: mock((left: unknown, right: unknown) => ({ op: 'eq', left, right })),
  and: mock((...clauses: unknown[]) => ({ op: 'and', clauses })),
  desc: mock((col: unknown) => ({ op: 'desc', col })),
  gte: mock((left: unknown, right: unknown) => ({ op: 'gte', left, right })),
  sql: mock(() => 'count'),
}))

import plugin from '../index.js'

async function installCommands() {
  const commands = new Map<string, any>()
  const ctx: any = {
    pluginId: 'request-management',
    logger: { info: mock(), debug: mock(), warn: mock(), error: mock() },
    command: (cfg: any) => {
      commands.set(cfg.name, cfg)
      return ctx
    },
  }
  await (plugin.install as any)(ctx)
  return commands
}

function createEvent(overrides: Record<string, any> = {}) {
  const replies: string[] = []
  return {
    platform: 'tg',
    instanceId: 7,
    sender: { userId: 'tg:u:100', userName: 'admin' },
    qq: {
      handleFriendRequest: mock(async () => undefined),
      handleGroupRequest: mock(async () => undefined),
    },
    reply: mock(async (text: string) => {
      replies.push(text)
      return { messageId: '1', timestamp: 0 }
    }),
    replies,
    ...overrides,
  }
}

describe('plugin-request-management', () => {
  beforeEach(() => {
    mock.clearAllMocks()
  })

  it('/reqstats coerces string count to number and ignores unknown types', async () => {
    selectGroupByMock.mockResolvedValueOnce([
      { type: 'friend', status: 'approved', count: '3' },
      { type: 'friend', status: 'pending', count: '2' },
      { type: 'group', status: 'rejected', count: '4' },
      { type: 'unknown', status: 'pending', count: '99' },
    ])

    const commands = await installCommands()
    const event = createEvent()
    await commands.get('reqstats').handler(event, [])

    expect(event.replies).toHaveLength(1)
    expect(event.replies[0]).toContain('总计：5')
    expect(event.replies[0]).not.toContain('032')
    expect(event.replies[0]).toContain('已批准：3 (60.0%)')
    expect(event.replies[0]).toContain('已拒绝：4 (100.0%)')
  })

  it('/approve and /reject filter by both instanceId and flag in DB query', async () => {
    findFirstMock
      .mockResolvedValueOnce({
        id: 10,
        instanceId: 7,
        flag: 'flag-1',
        type: 'friend',
        userId: 12345n,
        status: 'pending',
      })
      .mockResolvedValueOnce({
        id: 11,
        instanceId: 7,
        flag: 'flag-2',
        type: 'friend',
        userId: 67890n,
        status: 'pending',
      })

    const commands = await installCommands()
    const event = createEvent({ instanceId: 7 })

    await commands.get('approve').handler(event, ['flag-1'])
    await commands.get('reject').handler(event, ['flag-2', '广告'])

    expect(findFirstMock).toHaveBeenCalledTimes(2)
    expect(findFirstMock.mock.calls[0]?.[0]).toEqual({
      where: {
        op: 'and',
        clauses: [
          { op: 'eq', left: 'qqRequest.instanceId', right: 7 },
          { op: 'eq', left: 'qqRequest.flag', right: 'flag-1' },
        ],
      },
    })
    expect(findFirstMock.mock.calls[1]?.[0]).toEqual({
      where: {
        op: 'and',
        clauses: [
          { op: 'eq', left: 'qqRequest.instanceId', right: 7 },
          { op: 'eq', left: 'qqRequest.flag', right: 'flag-2' },
        ],
      },
    })
    expect(event.qq.handleFriendRequest).toHaveBeenCalledWith('flag-1', true)
    expect(event.qq.handleFriendRequest).toHaveBeenCalledWith('flag-2', false, '广告')
  })

  it('/rejectall treats non-type first arg as reason instead of swallowing it as filter', async () => {
    findManyMock
      .mockResolvedValueOnce([
        { id: 21, instanceId: 7, flag: 'f1', type: 'friend', userId: 111n, status: 'pending' },
      ])
      .mockResolvedValueOnce([
        { id: 22, instanceId: 7, flag: 'g1', type: 'group', subType: 'add', userId: 222n, status: 'pending' },
      ])

    const commands = await installCommands()

    // Case 1: `/rejectall 广告` -> no type filter, reason is "广告"
    const event1 = createEvent()
    await commands.get('rejectall').handler(event1, ['广告'])
    expect(event1.qq.handleFriendRequest).toHaveBeenCalledWith('f1', false, '广告')
    expect(event1.replies[0]).toContain('理由：广告')
    expect(event1.replies[0]).not.toContain('类型：')

    // Case 2: `/rejectall group 刷屏 广告` -> type filter is "group", reason is "刷屏 广告"
    const event2 = createEvent()
    await commands.get('rejectall').handler(event2, ['group', '刷屏', '广告'])
    expect(event2.qq.handleGroupRequest).toHaveBeenCalledWith('g1', 'add', false, '刷屏 广告')
    expect(event2.replies[0]).toContain('类型：加群申请')
    expect(event2.replies[0]).toContain('理由：刷屏 广告')
  })
})
