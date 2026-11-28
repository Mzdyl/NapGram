import type * as GroupMemberNoticeModule from '../GroupMemberNoticeService.js'
import { beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'

const loggerMocks = (() => ({
  debug: mock(),
  info: mock(),
  warn: mock(),
  error: mock(),
}))()

// mock.module 不是 hoisted 的：必须先注册 logger mock，再动态 import 被测模块，
// 否则服务拿到的是真实 logger，断言不到 debug 级日志。
mock.module('@napgram/logger-kit', async () => ({
  getLogger: mock(() => loggerMocks),
}))

let GroupMemberNoticeService: typeof GroupMemberNoticeModule.GroupMemberNoticeService
let classifyDecrease: typeof GroupMemberNoticeModule.classifyDecrease
let formatGroupMemberNotice: typeof GroupMemberNoticeModule.formatGroupMemberNotice

beforeAll(async () => {
  ({ classifyDecrease, formatGroupMemberNotice, GroupMemberNoticeService } = await import('../GroupMemberNoticeService.js'))
})

/** 一个绑定了 QQ 群 100 的实例：pair.qqRoomId 对群取负（与 Pair.qqRoomId 一致）。 */
function createInstance(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    flags: 0,
    ...overrides,
  } as any
}

function createForwardMap(pairs: any[] = []) {
  return { getAll: mock().mockReturnValue(pairs) } as any
}

function createPair(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    instanceId: 7,
    qqRoomId: BigInt(-100),
    tgChatId: BigInt(-1000000000000),
    tgThreadId: null,
    flags: 0,
    qqChatType: 'group',
    ...overrides,
  }
}

function createQqClient(overrides: Record<string, unknown> = {}) {
  const handlers = new Map<string, Function>()
  return {
    uin: 88888,
    on: mock((event: string, handler: Function) => handlers.set(event, handler)),
    off: mock((event: string) => handlers.delete(event)),
    handlers,
    getGroupMemberInfo: mock().mockResolvedValue({ nickname: '张三', card: '' }),
    getStrangerInfo: mock().mockResolvedValue({ nickname: '李四' }),
    ...overrides,
  } as any
}

function createTgBot() {
  return {
    sendText: mock().mockResolvedValue({ id: 1 }),
    getChat: mock().mockResolvedValue({ chat: { title: 'old' }, editTitle: mock(), setProfilePhoto: mock() }),
  } as any
}

describe('formatGroupMemberNotice', () => {
  it('formats join / leave / kick with nickname and QQ number', () => {
    expect(formatGroupMemberNotice('join', { nickname: '张三', userId: '10001' }))
      .toBe('➕ 张三（QQ 10001）加入了群聊')
    expect(formatGroupMemberNotice('leave', { nickname: '李四', userId: '10002' }))
      .toBe('➖ 李四（QQ 10002）退出了群聊')
    expect(formatGroupMemberNotice('kick', { nickname: '王五', userId: '10003' }))
      .toBe('⚠️ 王五（QQ 10003）被踢出了群聊')
  })

  it('falls back to a generic label when nickname is unknown', () => {
    expect(formatGroupMemberNotice('join', { nickname: '', userId: '10001' }))
      .toBe('➕ 群成员（QQ 10001）加入了群聊')
  })
})

describe('classifyDecrease', () => {
  it('uses sub_type when present', () => {
    expect(classifyDecrease({ groupId: '100', userId: '1', subType: 'leave' })).toBe('leave')
    expect(classifyDecrease({ groupId: '100', userId: '1', subType: 'kick' })).toBe('kick')
    expect(classifyDecrease({ groupId: '100', userId: '1', subType: 'kick_me' })).toBe('kick')
  })

  it('falls back to operator_id when sub_type is missing', () => {
    // operator 是别人 → 被踢
    expect(classifyDecrease({ groupId: '100', userId: '1', operatorId: '999' })).toBe('kick')
    // operator 是自己 / 缺省 → 主动退群
    expect(classifyDecrease({ groupId: '100', userId: '1', operatorId: '1' })).toBe('leave')
    expect(classifyDecrease({ groupId: '100', userId: '1' })).toBe('leave')
  })
})

describe('groupMemberNoticeService', () => {
  beforeEach(() => {
    mock.clearAllMocks()
  })

  it('subscribes and unsubscribes the two normalized QQ events', () => {
    const qqClient = createQqClient()
    const service = GroupMemberNoticeService.attach(createInstance(), createForwardMap(), qqClient, createTgBot())

    expect(qqClient.on).toHaveBeenCalledWith('group.increase', expect.any(Function))
    expect(qqClient.on).toHaveBeenCalledWith('group.decrease', expect.any(Function))

    service.stop()
    expect(qqClient.off).toHaveBeenCalledWith('group.increase', expect.any(Function))
    expect(qqClient.off).toHaveBeenCalledWith('group.decrease', expect.any(Function))
  })

  it('skips groups without a pair (not bound → no target chat)', async () => {
    const tgBot = createTgBot()
    const service = new GroupMemberNoticeService(createInstance(), createForwardMap([]), createQqClient(), tgBot)

    const sent = await service.handleMemberIncrease({ groupId: '100', userId: '10001' })

    expect(sent).toBe(0)
    expect(tgBot.sendText).not.toHaveBeenCalled()
  })

  it('ignores groups bound to another instance', async () => {
    const tgBot = createTgBot()
    const forwardMap = createForwardMap([createPair({ instanceId: 8 })])
    const service = new GroupMemberNoticeService(createInstance(), forwardMap, createQqClient(), tgBot)

    expect(await service.handleMemberIncrease({ groupId: '100', userId: '10001' })).toBe(0)
    expect(tgBot.sendText).not.toHaveBeenCalled()
  })

  it('broadcasts a join with the nickname resolved from QQ', async () => {
    const tgBot = createTgBot()
    const qqClient = createQqClient()
    const service = new GroupMemberNoticeService(createInstance(), createForwardMap([createPair()]), qqClient, tgBot)

    const sent = await service.handleMemberIncrease({ groupId: '100', userId: '10001' })

    expect(sent).toBe(1)
    expect(qqClient.getGroupMemberInfo).toHaveBeenCalledWith('100', '10001')
    expect(tgBot.sendText).toHaveBeenCalledWith(-1000000000000, '➕ 张三（QQ 10001）加入了群聊')
  })

  it('prefers the nickname carried by the event', async () => {
    const tgBot = createTgBot()
    const qqClient = createQqClient()
    const service = new GroupMemberNoticeService(createInstance(), createForwardMap([createPair()]), qqClient, tgBot)

    await service.handleMemberIncrease({ groupId: '100', userId: '10001', nickname: '事件昵称' })

    expect(qqClient.getGroupMemberInfo).not.toHaveBeenCalled()
    expect(tgBot.sendText).toHaveBeenCalledWith(-1000000000000, '➕ 事件昵称（QQ 10001）加入了群聊')
  })

  it('broadcasts 主动退群 and 被踢 differently', async () => {
    const tgBot = createTgBot()
    const qqClient = createQqClient()
    const service = new GroupMemberNoticeService(createInstance(), createForwardMap([createPair()]), qqClient, tgBot)

    await service.handleMemberDecrease({ groupId: '100', userId: '10002', subType: 'leave' })
    expect(tgBot.sendText).toHaveBeenLastCalledWith(-1000000000000, '➖ 张三（QQ 10002）退出了群聊')

    await service.handleMemberDecrease({ groupId: '100', userId: '10003', subType: 'kick', operatorId: '999' })
    expect(tgBot.sendText).toHaveBeenLastCalledWith(-1000000000000, '⚠️ 张三（QQ 10003）被踢出了群聊')
  })

  it('honours DISABLE_JOIN_NOTICE on the pair', async () => {
    const tgBot = createTgBot()
    const service = new GroupMemberNoticeService(
      createInstance(),
      createForwardMap([createPair({ flags: 4 })]),
      createQqClient(),
      tgBot,
    )

    expect(await service.handleMemberIncrease({ groupId: '100', userId: '10001' })).toBe(0)
    expect(tgBot.sendText).not.toHaveBeenCalled()
  })

  it('honours DISABLE_JOIN_NOTICE on the instance', async () => {
    const tgBot = createTgBot()
    const service = new GroupMemberNoticeService(
      createInstance({ flags: 4 | 2 }),
      createForwardMap([createPair()]),
      createQqClient(),
      tgBot,
    )

    expect(await service.handleMemberIncrease({ groupId: '100', userId: '10001' })).toBe(0)
    expect(tgBot.sendText).not.toHaveBeenCalled()
  })

  it('skips the bot itself', async () => {
    const tgBot = createTgBot()
    const service = new GroupMemberNoticeService(createInstance(), createForwardMap([createPair()]), createQqClient(), tgBot)

    expect(await service.handleMemberIncrease({ groupId: '100', userId: '88888' })).toBe(0)
    expect(tgBot.sendText).not.toHaveBeenCalled()
  })

  it('notifies every binding of the same QQ group (multi-thread)', async () => {
    const tgBot = createTgBot()
    const forwardMap = createForwardMap([
      createPair({ id: 1, tgChatId: BigInt(-1001) }),
      createPair({ id: 2, tgChatId: BigInt(-1002), tgThreadId: BigInt(5) }),
    ])
    const service = new GroupMemberNoticeService(createInstance(), forwardMap, createQqClient(), tgBot)

    expect(await service.handleMemberIncrease({ groupId: '100', userId: '10001' })).toBe(2)
    expect(tgBot.sendText).toHaveBeenCalledWith(-1001, expect.any(String))
    expect(tgBot.sendText).toHaveBeenCalledWith(-1002, expect.any(String))
  })

  it('only logs at debug level when sending the notice fails', async () => {
    const tgBot = createTgBot()
    tgBot.sendText = mock().mockRejectedValue(new Error('CHAT_WRITE_FORBIDDEN'))
    const service = new GroupMemberNoticeService(createInstance(), createForwardMap([createPair()]), createQqClient(), tgBot)

    await expect(service.handleMemberIncrease({ groupId: '100', userId: '10001' })).resolves.toBe(0)
    expect(loggerMocks.debug).toHaveBeenCalled()
    expect(loggerMocks.warn).not.toHaveBeenCalled()
    expect(loggerMocks.error).not.toHaveBeenCalled()
  })

  it('falls back to getStrangerInfo when the member lookup fails', async () => {
    const tgBot = createTgBot()
    const qqClient = createQqClient({
      getGroupMemberInfo: mock().mockRejectedValue(new Error('nope')),
    })
    const service = new GroupMemberNoticeService(createInstance(), createForwardMap([createPair()]), qqClient, tgBot)

    await service.handleMemberIncrease({ groupId: '100', userId: '10001' })

    expect(tgBot.sendText).toHaveBeenCalledWith(-1000000000000, '➕ 李四（QQ 10001）加入了群聊')
  })
})
