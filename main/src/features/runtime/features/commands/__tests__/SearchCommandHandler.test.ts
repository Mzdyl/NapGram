import type { UnifiedMessage } from '@napgram/message-kit'
import type { CommandContext } from '../handlers/CommandContext.js'
import { describe, expect, it, mock } from 'bun:test'
import { escapeIlikePattern, parseSearchArgs, SearchCommandHandler } from '../handlers/SearchCommandHandler.js'

function makeMsg(overrides: Partial<UnifiedMessage> = {}): UnifiedMessage {
  return {
    id: '300',
    platform: 'telegram',
    chat: { id: '-1001234567890', type: 'group' },
    sender: { id: '777', name: 'Bob' },
    content: [{ type: 'text', data: { text: '/search hello' } }],
    timestamp: Date.now(),
    ...overrides,
  } as UnifiedMessage
}

function makeContext(overrides: Partial<any> = {}): CommandContext {
  const defaultPair = {
    id: 1,
    qqChatType: 'group',
    qqRoomId: 666666n,
    qqDisplayName: 'Dev Group',
    tgChatId: -1001234567890n,
    tgThreadId: null,
  }
  return {
    instance: {
      id: 5,
      forwardPairs: {
        findByTG: mock().mockReturnValue(defaultPair),
        getAll: mock().mockReturnValue([
          defaultPair,
          { qqRoomId: 777777n, qqDisplayName: 'Friend Alice', tgChatId: -1009876543210n },
        ]),
      },
      ...overrides.instance,
    },
    tgBot: {
      sendText: mock().mockResolvedValue({ id: 900 }),
      ...overrides.tgBot,
    },
    permissionChecker: {
      isAdmin: mock().mockImplementation((uid: string) => uid === 'tg:u:777'),
      ...overrides.permissionChecker,
    },
    extractThreadId: overrides.extractThreadId ?? mock().mockReturnValue(undefined),
    replyTG: overrides.replyTG ?? mock().mockResolvedValue(900),
  } as unknown as CommandContext
}

describe('SearchCommandHandler helpers', () => {
  it('parses keyword and optional page number with empty token filtering and MAX_PAGE guard', () => {
    expect(parseSearchArgs(['hello'])).toEqual({ keyword: 'hello', page: 1 })
    expect(parseSearchArgs(['hello', 'world', '2'])).toEqual({ keyword: 'hello world', page: 2 })
    expect(parseSearchArgs(['hello', '999'])).toEqual({ keyword: 'hello 999', page: 1 })
    expect(parseSearchArgs(['hello', '', '  ', '3'])).toEqual({ keyword: 'hello', page: 3 })
    expect(parseSearchArgs(['12345'])).toEqual({ keyword: '12345', page: 1 })
    expect(parseSearchArgs(['hello', '0'])).toEqual({ keyword: 'hello 0', page: 1 })
  })

  it('escapes ILIKE special characters', () => {
    expect(escapeIlikePattern('100%_test\\path')).toBe('100\\%\\_test\\\\path')
  })
})

describe('SearchCommandHandler', () => {
  it('calls extractThreadId with empty array so page number is never misparsed as threadId', async () => {
    const ctx = makeContext()
    const queryMessages = mock().mockResolvedValue([])
    const handler = new SearchCommandHandler(ctx, { queryMessages })

    await handler.execute(makeMsg(), ['关键词', '2'])

    expect(ctx.extractThreadId).toHaveBeenCalledWith(expect.anything(), [])
    expect(queryMessages).toHaveBeenCalledWith({
      instanceId: 5,
      tgChatId: -1001234567890n,
      qqChatType: 'group',
      qqRoomId: 666666n,
      pattern: '%关键词%',
      limit: 11,
      offset: 10,
    })
  })

  it('replies usage hint when keyword is empty', async () => {
    const ctx = makeContext()
    const handler = new SearchCommandHandler(ctx, { queryMessages: mock() })

    await handler.execute(makeMsg(), [])

    expect((ctx.tgBot.sendText as any).mock.calls[0][1]).toContain('/search <关键词>')
  })

  it('formats bound-chat search results with pagination indicator and t.me/c jump links', async () => {
    const ctx = makeContext()
    const rows = Array.from({ length: 11 }, (_, idx) => ({
      id: 100 - idx,
      tgChatId: -1001234567890n,
      tgMsgId: BigInt(500 + idx),
      time: 1700000000 + idx * 60,
      nick: idx === 0 ? 'Alice' : null,
      tgMessageText: idx === 0 ? `${'A'.repeat(120)}` : `hello item ${idx}`,
      brief: null,
    }))
    const queryMessages = mock().mockResolvedValue(rows)
    const handler = new SearchCommandHandler(ctx, { queryMessages })

    await handler.execute(makeMsg(), ['hello'])

    expect(ctx.tgBot.sendText).toHaveBeenCalledTimes(1)
    const [chatId, text, params] = (ctx.tgBot.sendText as any).mock.calls[0]
    expect(chatId).toBe(-1001234567890)
    expect(params.linkPreview).toEqual({ disable: true })
    expect(text).toContain('🔍 搜索「hello」（第 1 页，还有更多）')
    expect(text).toContain('Alice: ')
    expect(text).toContain(`${'A'.repeat(100)}…`)
    expect(text).toContain('未知: hello item 1')
    expect(text).toContain('https://t.me/c/1234567890/500')
    expect(text).toContain('发送 /search hello 2 查看下一页')
    // Only 10 items rendered even though 11 were returned
    expect(text).not.toContain('hello item 10')
  })

  it('supports admin global search in private Bot DM with chat labels and rejects non-admin', async () => {
    const ctx = makeContext({
      instance: {
        id: 5,
        forwardPairs: {
          findByTG: mock().mockReturnValue(undefined),
          getAll: mock().mockReturnValue([
            { qqRoomId: 777777n, qqDisplayName: 'Friend Alice', tgChatId: -1009876543210n },
          ]),
        },
      },
    })
    const queryMessages = mock().mockResolvedValue([
      {
        id: 1,
        tgChatId: -1009876543210n,
        tgMsgId: 88n,
        time: 1700000000,
        nick: 'Alice',
        tgMessageText: 'meeting notes 100%_ok',
        brief: null,
      },
    ])
    const handler = new SearchCommandHandler(ctx, { queryMessages })

    // Non-admin in private DM -> rejected
    await handler.execute(
      makeMsg({ chat: { id: '111', type: 'private' }, sender: { id: '111', name: 'Guest' } }),
      ['meeting'],
    )
    expect(queryMessages).not.toHaveBeenCalled()
    expect((ctx.tgBot.sendText as any).mock.calls[0][1]).toBe('❌ 私聊全局搜索仅限管理员使用')

    // Admin in private DM -> global search without tgChatId filter
    await handler.execute(
      makeMsg({ chat: { id: '777', type: 'private' }, sender: { id: '777', name: 'Admin' } }),
      ['100%_ok'],
    )
    expect(queryMessages).toHaveBeenCalledWith({
      instanceId: 5,
      tgChatId: undefined,
      pattern: '%100\\%\\_ok%',
      limit: 11,
      offset: 0,
    })
    const [, globalText] = (ctx.tgBot.sendText as any).mock.calls[1]
    expect(globalText).toContain('[Friend Alice] Alice: meeting notes 100%_ok')
    expect(globalText).toContain('https://t.me/c/9876543210/88')
  })

  it('rejects unbound non-private chat', async () => {
    const ctx = makeContext({
      instance: {
        id: 5,
        forwardPairs: { findByTG: mock().mockReturnValue(undefined) },
      },
    })
    const handler = new SearchCommandHandler(ctx, { queryMessages: mock() })

    await handler.execute(makeMsg({ chat: { id: '-100222', type: 'group' } }), ['test'])
    expect((ctx.tgBot.sendText as any).mock.calls[0][1]).toBe('❌ 当前聊天未绑定任何 QQ 聊天')
  })

  it('passes allowFallback=false inside Forum Topics and truncates long nick/chatTag to 40 chars', async () => {
    const findByTG = mock().mockReturnValue({
      id: 2,
      qqChatType: 'group',
      qqRoomId: 888888n,
      qqDisplayName: 'G'.repeat(60),
      tgChatId: -1001234567890n,
      tgThreadId: 55n,
    })
    const ctx = makeContext({
      instance: {
        id: 5,
        forwardPairs: {
          findByTG,
          getAll: mock().mockReturnValue([
            { qqRoomId: 888888n, qqDisplayName: 'C'.repeat(60), tgChatId: -1001234567890n },
          ]),
        },
      },
      extractThreadId: mock().mockReturnValue(55n),
    })
    const queryMessages = mock().mockResolvedValue([
      {
        id: 1,
        tgChatId: -1001234567890n,
        tgMsgId: 88n,
        time: 1700000000,
        nick: 'N'.repeat(60),
        tgMessageText: 'hello',
        brief: null,
      },
    ])
    const handler = new SearchCommandHandler(ctx, { queryMessages })
    await handler.execute(makeMsg(), ['hello'])

    expect(findByTG).toHaveBeenCalledWith('-1001234567890', 55n, false)
    const sentText = (ctx.tgBot.sendText as any).mock.calls[0][1]
    expect(sentText).toContain(`${'N'.repeat(39)}…: hello`)
    expect(sentText).not.toContain('N'.repeat(45))
  })
})
