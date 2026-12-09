import { describe, expect, it, mock } from 'bun:test'
import { findBoundQQChat, findBoundQQGroup, resolveTargetUser, sendLike, sendPoke } from '../helpers/qq-helpers.js'

interface FakeEventOptions {
  pair?: any
  qq?: any
  segments?: any[]
  rawReply?: any
  platform?: string
}

function createEvent(options: FakeEventOptions = {}): any {
  const pair = options.pair === undefined
    ? { qqRoomId: 10001n, qqChatType: 'private', apiKey: 'api-key' }
    : options.pair

  return {
    eventId: 'evt-1',
    instanceId: 1,
    platform: options.platform ?? 'tg',
    channelId: '-100123',
    threadId: undefined,
    sender: { userId: 'tg:u:1', userName: 'tester' },
    message: {
      id: 'msg-1',
      text: '/poke',
      segments: options.segments ?? [],
      timestamp: Date.now(),
    },
    raw: options.rawReply ? { rawReply: options.rawReply } : {},
    qq: options.qq ?? {},
    tg: undefined,
    instance: {
      forwardPairs: {
        findByTG: () => pair,
        getAll: () => (pair ? [pair] : []),
      },
    },
    reply: mock(async () => ({ messageId: 'qq:1', timestamp: Date.now() })),
    send: mock(async () => ({ messageId: 'qq:1', timestamp: Date.now() })),
    recall: mock(async () => {}),
  }
}

describe('findBoundQQChat / findBoundQQGroup', () => {
  it('好友绑定时返回 private 会话', () => {
    const bound = findBoundQQChat(createEvent())
    expect(bound.error).toBeUndefined()
    expect(bound.qqChatType).toBe('private')
    expect(bound.qqRoomId).toBe('10001')
  })

  it('群绑定缺省 qqChatType 视为 group', () => {
    const event = createEvent({ pair: { qqRoomId: 20002n, apiKey: 'k' } })
    expect(findBoundQQChat(event).qqChatType).toBe('group')
  })

  it('群指令在好友绑定时给出准确原因，而不是笼统的群指令不可用', () => {
    const { error } = findBoundQQGroup(createEvent(), { commandLabel: 'nick 群名片' })
    expect(error).toBe('❌ /nick 群名片 仅支持 QQ 群绑定，当前绑定是 QQ 好友')
  })

  it('群指令在群绑定时正常返回群号', () => {
    const event = createEvent({ pair: { qqRoomId: 20002n, qqChatType: 'group', apiKey: 'k' } })
    expect(findBoundQQGroup(event)).toEqual({ qqGroupId: '20002', apiKey: 'k' })
  })

  it('未绑定时报未绑定且不泄露其他会话绑定列表', () => {
    const event = createEvent({ pair: null })
    event.instance.forwardPairs.getAll = () => [{ tgChatId: -100999, tgThreadId: 7 }]
    const res = findBoundQQChat(event)
    expect(res.error).toContain('未绑定任何 QQ 会话')
    expect(res.error).not.toContain('[TG:')
    expect(res.error).not.toContain('-100999')
  })

  it('Forum Topic 下传入 allowFallback = false，非 Topic 传入 true', () => {
    const findByTG = mock(() => null)
    const topicEvent = createEvent({ pair: null })
    topicEvent.threadId = 88
    topicEvent.instance.forwardPairs.findByTG = findByTG
    findBoundQQChat(topicEvent)
    expect(findByTG).toHaveBeenCalledWith('-100123', 88, false)

    const normalEvent = createEvent({ pair: null })
    normalEvent.threadId = undefined
    normalEvent.instance.forwardPairs.findByTG = findByTG
    findBoundQQChat(normalEvent)
    expect(findByTG).toHaveBeenCalledWith('-100123', undefined, true)
  })
})

describe('sendPoke - 好友绑定（私聊拍一拍）', () => {
  it('默认戳当前绑定的好友（sendFriendPoke）', async () => {
    const sendFriendPoke = mock(async () => ({}))
    const event = createEvent({ qq: { sendFriendPoke } })

    const result = await sendPoke(event, [])

    expect(result.success).toBe(true)
    expect(sendFriendPoke).toHaveBeenCalledWith('10001')
    expect(result.message).toContain('QQ 好友 10001')
  })

  it('回复好友消息时戳被回复的 QQ 号', async () => {
    const sendFriendPoke = mock(async () => ({}))
    const event = createEvent({
      qq: { sendFriendPoke },
      segments: [{ type: 'reply', data: { messageId: '1' } }],
      rawReply: { text: 'QQ: 10001 (10001)' },
    })

    const result = await sendPoke(event, [])

    expect(result.success).toBe(true)
    expect(sendFriendPoke).toHaveBeenCalledWith('10001')
  })

  it('显式 QQ 号参数优先', async () => {
    const sendFriendPoke = mock(async () => ({}))
    const event = createEvent({ qq: { sendFriendPoke } })

    const result = await sendPoke(event, ['55555'])

    expect(result.success).toBe(true)
    expect(sendFriendPoke).toHaveBeenCalledWith('55555')
  })

  it('没有 sendFriendPoke 时用 sendPoke（不带 group_id → NapCat FriendPoke）', async () => {
    const sendPokeApi = mock(async () => ({}))
    const event = createEvent({ qq: { sendPoke: sendPokeApi } })

    const result = await sendPoke(event, [])

    expect(result.success).toBe(true)
    expect(sendPokeApi).toHaveBeenCalledWith('10001')
  })

  it('仅有 callApi 时先发 friend_poke，参数只有 user_id', async () => {
    const callApi = mock(async () => ({}))
    const event = createEvent({ qq: { callApi } })

    const result = await sendPoke(event, [])

    expect(result.success).toBe(true)
    expect(callApi).toHaveBeenCalledTimes(1)
    expect(callApi).toHaveBeenCalledWith('friend_poke', { user_id: 10001 })
    const [, params] = callApi.mock.calls[0] as any
    expect(params.group_id).toBeUndefined()
  })

  it('friend_poke 失败时回退 send_poke + user_id（私聊分支）', async () => {
    const callApi = mock(async (method: string) => {
      if (method === 'friend_poke')
        throw new Error('friend_poke unsupported')
      return {}
    })
    const event = createEvent({ qq: { callApi } })

    const result = await sendPoke(event, [])

    expect(result.success).toBe(true)
    expect(callApi.mock.calls.map(call => call[0])).toEqual(['friend_poke', 'send_poke'])
    expect(callApi).toHaveBeenLastCalledWith('send_poke', { user_id: 10001 })
  })

  it('客户端完全没有拍一拍能力时给出私聊专属提示', async () => {
    const event = createEvent({ qq: {} })

    const result = await sendPoke(event, [])

    expect(result.success).toBe(false)
    expect(result.message).toBe('❌ 当前 QQ 客户端不支持私聊拍一拍（缺少 friend_poke / send_poke）')
  })

  it('拍一拍报错时带上底层错误信息', async () => {
    const event = createEvent({
      qq: {
        sendFriendPoke: mock(async () => {
          throw new Error('packet status unavailable')
        }),
      },
    })

    const result = await sendPoke(event, [])

    expect(result.success).toBe(false)
    expect(result.message).toContain('好友拍一拍失败')
    expect(result.message).toContain('packet status unavailable')
  })

  it('好友绑定时不需要目标用户也能工作（默认绑定好友）', async () => {
    const event = createEvent({ qq: { sendFriendPoke: mock(async () => ({})) } })
    const result = await sendPoke(event, ['not-a-uin'])
    expect(result.success).toBe(true)
  })
})

describe('sendPoke - 群绑定', () => {
  it('用 sendGroupPoke 戳目标用户', async () => {
    const sendGroupPoke = mock(async () => ({}))
    const event = createEvent({
      pair: { qqRoomId: 20002n, qqChatType: 'group', apiKey: 'k' },
      qq: { sendGroupPoke },
    })

    const result = await sendPoke(event, ['10001'])

    expect(result.success).toBe(true)
    expect(sendGroupPoke).toHaveBeenCalledWith('20002', '10001')
  })

  it('缺少目标用户时给用法提示', async () => {
    const event = createEvent({
      pair: { qqRoomId: 20002n, qqChatType: 'group', apiKey: 'k' },
      qq: { sendGroupPoke: mock(async () => ({})) },
    })

    const result = await sendPoke(event, [])

    expect(result.success).toBe(false)
    expect(result.message).toContain('无法识别目标用户')
  })

  it('仅有 callApi 时用 send_group_poke + group_id/user_id', async () => {
    const callApi = mock(async () => ({}))
    const event = createEvent({
      pair: { qqRoomId: 20002n, qqChatType: 'group', apiKey: 'k' },
      qq: { callApi },
    })

    const result = await sendPoke(event, ['10001'])

    expect(result.success).toBe(true)
    expect(callApi).toHaveBeenCalledWith('send_group_poke', { group_id: 20002, user_id: 10001 })
  })
})

describe('sendPoke - 不支持的绑定', () => {
  it('QQ 频道明确不支持', async () => {
    const event = createEvent({
      pair: { qqRoomId: 30003n, qqChatType: 'channel', apiKey: 'k' },
      qq: { sendFriendPoke: mock(async () => ({})) },
    })

    const result = await sendPoke(event, [])

    expect(result.success).toBe(false)
    expect(result.message).toBe('❌ QQ 频道暂不支持拍一拍')
  })

  it('非 Telegram 端不处理', async () => {
    const event = createEvent({ platform: 'qq' })
    const result = await sendPoke(event, [])
    expect(result.success).toBe(false)
    expect(result.message).toBe('此命令仅在 Telegram 端使用')
  })

  it('缺少 QQ 客户端时提示', async () => {
    const event = createEvent()
    event.qq = undefined
    const result = await sendPoke(event, [])
    expect(result.success).toBe(false)
    expect(result.message).toBe('❌ QQ Client API 不可用')
  })
})

describe('resolveTargetUser - DB priority & RichHeader fallback', () => {
  it('prefers ctx.database qqSenderId over RichHeader URL and ignores reply.sender.id / text parens', async () => {
    const findFirst = mock(async () => ({ qqSenderId: BigInt(777888999) }))
    const event = createEvent({
      rawReply: {
        id: 42,
        sender: { id: 999000111 }, // TG Bot ID - must be ignored
        text: 'Name (123456)', // text parens - must be ignored
        entities: [{ type: 'text_link', url: 'https://posts.link/richHeader/k/555666' }],
      },
    })

    const target = await resolveTargetUser(event, [], { query: { message: { findFirst } } })
    expect(target).toBe('777888999')
    expect(findFirst).toHaveBeenCalledTimes(1)
  })

  it('falls back to RichHeader URL when DB misses and still ignores reply.sender.id', async () => {
    const findFirst = mock(async () => null)
    const event = createEvent({
      rawReply: {
        id: 42,
        sender: { id: 999000111 },
        text: 'Name (123456)',
        entities: [{ type: 'text_link', url: 'https://posts.link/richHeader/k/555666' }],
      },
    })

    const target = await resolveTargetUser(event, [], { query: { message: { findFirst } } })
    expect(target).toBe('555666')
  })

  it('returns undefined when neither DB nor RichHeader resolves even if reply.sender.id exists', async () => {
    const event = createEvent({
      rawReply: {
        id: 42,
        sender: { id: 999000111 },
        text: 'Name (123456)',
        entities: [],
      },
    })

    const target = await resolveTargetUser(event, [])
    expect(target).toBeUndefined()
  })

  it('sendLike falls through to explicit QQ UIN and count in args when reply target cannot be resolved', async () => {
    const sendLikeApi = mock(async () => undefined)
    const event = createEvent({
      qq: { sendLike: sendLikeApi },
      rawReply: {
        id: 42,
        sender: { id: 999000111 },
        entities: [],
      },
    })

    const result = await sendLike(event, ['123456789', '5'])
    expect(result.success).toBe(true)
    expect(sendLikeApi).toHaveBeenCalledWith('123456789', 5)
  })
})
