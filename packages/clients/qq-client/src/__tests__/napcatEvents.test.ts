import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { setupNapCatEvents } from '../napcatEvents.js'

function createClient() {
  const handlers = new Map<string, Function>()
  return {
    handlers,
    on: mock((event: string, handler: Function) => handlers.set(event, handler)),
  } as any
}

function createLogger() {
  return { debug: mock(), info: mock(), warn: mock(), error: mock() }
}

describe('setupNapCatEvents — 群事件归一化', () => {
  let client: any
  let emit: any
  let logger: any

  beforeEach(() => {
    client = createClient()
    emit = mock()
    logger = createLogger()
    setupNapCatEvents({ client, logger, emit: emit as any, refreshSelfInfo: mock() })
  })

  it('keeps the old (groupId, member) shape and adds sub_type/operator_id', () => {
    client.handlers.get('notice.group_increase')!({
      group_id: 100,
      user_id: 10001,
      sub_type: 'invite',
      operator_id: 999,
    })

    expect(emit).toHaveBeenCalledWith(
      'group.increase',
      '100',
      { id: '10001', name: '' },
      { subType: 'invite', operatorId: '999' },
    )
  })

  it('passes group_decrease sub_type so 主动退群 can be told apart from 被踢', () => {
    client.handlers.get('notice.group_decrease')!({
      group_id: 100,
      user_id: 10002,
      sub_type: 'kick',
      operator_id: 999,
    })

    expect(emit).toHaveBeenCalledWith(
      'group.decrease',
      '100',
      '10002',
      { subType: 'kick', operatorId: '999' },
    )
  })

  it('normalizes notice.notify.group_name into group.name', () => {
    client.handlers.get('notice.notify.group_name')!({
      group_id: 100,
      user_id: 999,
      name_new: '新群名',
      time: 1700000000,
    })

    expect(emit).toHaveBeenCalledWith('group.name', {
      groupId: '100',
      name: '新群名',
      oldName: '',
      operatorId: '999',
      timestamp: 1700000000000,
    })
  })

  it('forwards a group avatar notice through the forward-compatible group.avatar event', () => {
    client.handlers.get('notice.notify.group_avatar')!({ group_id: 100, user_id: 999, time: 1700000000 })

    expect(emit).toHaveBeenCalledWith('group.avatar', {
      groupId: '100',
      operatorId: '999',
      timestamp: 1700000000000,
    })
  })
})

describe('setupNapCatEvents — 好友申请 / 入群邀请', () => {
  let client: any
  let emit: any
  let logger: any

  beforeEach(() => {
    client = createClient()
    emit = mock()
    logger = createLogger()
    setupNapCatEvents({ client, logger, emit: emit as any, refreshSelfInfo: mock() })
  })

  it('normalizes request.friend and keeps the legacy shape when no nickname is present', () => {
    client.handlers.get('request.friend')!({ flag: 'f1', user_id: 33, comment: 'hi', time: 123 })

    // 整对象相等：老监听器的契约不能变
    expect(emit).toHaveBeenCalledWith('request.friend', {
      flag: 'f1',
      userId: '33',
      comment: 'hi',
      timestamp: 123000,
    })
  })

  it('adds nickname/userName when NapCat provides one', () => {
    client.handlers.get('request.friend')!({ flag: 'f2', user_id: 44, comment: '', nickname: '小王', time: 456 })

    expect(emit).toHaveBeenCalledWith('request.friend', expect.objectContaining({
      flag: 'f2',
      userId: '44',
      nickname: '小王',
      userName: '小王',
    }))
  })

  it('normalizes request.group and passes group_name through when present', () => {
    client.handlers.get('request.group')!({
      flag: 'g1',
      group_id: 44,
      user_id: 55,
      sub_type: 'invite',
      comment: 'join',
      group_name: '测试群',
      nickname: '小王',
      time: 789,
    })

    expect(emit).toHaveBeenCalledWith('request.group', {
      flag: 'g1',
      groupId: '44',
      userId: '55',
      subType: 'invite',
      comment: 'join',
      timestamp: 789000,
      nickname: '小王',
      userName: '小王',
      groupName: '测试群',
    })
  })
})

describe('setupNapCatEvents — 连接与自身信息顺序', () => {
  it('connect 与 connection:restored 会先 await refreshSelfInfo 再 emit', async () => {
    const client = createClient()
    const order: string[] = []
    const emit = mock((event: string) => {
      order.push(`emit:${event}`)
    })
    const refreshSelfInfo = mock(async () => {
      await new Promise(resolve => setTimeout(resolve, 10))
      order.push('refreshSelfInfo')
    })

    setupNapCatEvents({ client, logger: createLogger(), emit: emit as any, refreshSelfInfo })

    await client.handlers.get('connect')!()
    await client.handlers.get('connection:restored')!({ timestamp: 1234 })

    expect(order).toEqual([
      'refreshSelfInfo',
      'emit:online',
      'refreshSelfInfo',
      'emit:connection:restored',
    ])
  })
})

describe('setupNapCatEvents — 群消息表情回应 (emoji_like)', () => {
  let client: any
  let emit: any

  beforeEach(() => {
    client = createClient()
    emit = mock()
    setupNapCatEvents({ client, logger: createLogger(), emit: emit as any, refreshSelfInfo: mock() })
  })

  it('normalizes notice.group_msg_emoji_like add and remove events', () => {
    const handler = client.handlers.get('notice.group_msg_emoji_like')!
    expect(typeof handler).toBe('function')

    handler({
      group_id: 10001,
      user_id: 20002,
      message_id: 30003,
      likes: [
        { emoji_id: 76, count: 2 },
        { emoji_id: '128077' },
        { emoji_id: '' },
      ],
      is_add: true,
      time: 1700000123,
    })

    expect(emit).toHaveBeenCalledWith('emoji_like', {
      groupId: '10001',
      userId: '20002',
      messageId: '30003',
      likes: [
        { emojiId: '76', count: 2 },
        { emojiId: '128077', count: 1 },
      ],
      isAdd: true,
      timestamp: 1700000123000,
    })

    emit.mockClear()
    handler({
      group_id: '10001',
      user_id: '20002',
      message_id: '30003',
      likes: [{ emoji_id: '76', count: 1 }],
      is_add: false,
      time: 1700000124,
    })

    expect(emit).toHaveBeenCalledWith('emoji_like', {
      groupId: '10001',
      userId: '20002',
      messageId: '30003',
      likes: [{ emojiId: '76', count: 1 }],
      isAdd: false,
      timestamp: 1700000124000,
    })
  })

  it('ignores incomplete notice.group_msg_emoji_like payloads', () => {
    const handler = client.handlers.get('notice.group_msg_emoji_like')!

    handler({ group_id: 0, message_id: 1, likes: [{ emoji_id: '76', count: 1 }] })
    handler({ group_id: '', message_id: 1, likes: [{ emoji_id: '76', count: 1 }] })
    handler({ group_id: 100, message_id: '', likes: [{ emoji_id: '76', count: 1 }] })
    handler({ group_id: 100, message_id: 1, likes: [] })
    handler({ group_id: 100, message_id: 1, likes: [{ emoji_id: '' }] })

    // group_id=0 becomes '0' (truthy string) while empty/missing ones are ignored
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith('emoji_like', expect.objectContaining({ groupId: '0' }))
  })
})
