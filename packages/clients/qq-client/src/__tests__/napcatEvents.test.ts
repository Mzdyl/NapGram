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
