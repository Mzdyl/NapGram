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
