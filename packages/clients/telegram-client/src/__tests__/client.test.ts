import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { configureTelegramClient } from '../deps.js'

const logger = {
  debug: mock(),
  info: mock(),
  warn: mock(),
  error: mock(),
  trace: mock(),
}

let startImpl: () => Promise<void> = async () => {}
let startCalls = 0
let disconnectCalls = 0
let mockMe: any = { id: 1001, username: 'mock_bot', isBot: true }
let botReactionHandlers: Array<(upd: any) => any> = []
let rawUpdateHandlers: Array<(upd: any) => any> = []
const sendReactionMock = mock(async (_params: any) => null)
let dispatcherHandlers: {
  onNewMessage?: (msg: any) => Promise<void>
  onEditMessage?: (msg: any) => Promise<void>
  onDeleteMessage?: (update: any) => Promise<void>
} = {}

class MockTelegramClient {
  onBotReactionUpdate = {
    add: (fn: any) => { botReactionHandlers.push(fn) },
  }
  onRawUpdate = {
    add: (fn: any) => { rawUpdateHandlers.push(fn) },
  }
  async importSession() {}
  async start() {
    startCalls++
    await startImpl()
  }
  async exportSession() {
    return 'mock-session-string'
  }
  async getMe() {
    return mockMe
  }
  async sendReaction(params: any) {
    return sendReactionMock(params)
  }
  async disconnect() {
    disconnectCalls++
  }
  async destroy() {}
}

mock.module('@mtcute/bun', () => ({
  TelegramClient: MockTelegramClient,
  HttpProxyTcpTransport: class {},
  SocksProxyTcpTransport: class {},
}))

mock.module('@mtcute/dispatcher', () => ({
  Dispatcher: {
    for: () => ({
      onNewMessage: (fn: any) => { dispatcherHandlers.onNewMessage = fn },
      onEditMessage: (fn: any) => { dispatcherHandlers.onEditMessage = fn },
      onDeleteMessage: (fn: any) => { dispatcherHandlers.onDeleteMessage = fn },
    }),
  },
}))

configureTelegramClient({
  env: {
    DATA_DIR: '/tmp/napgram-tg-test',
    TG_API_ID: '12345',
    TG_API_HASH: 'hash',
    TG_BOT_TOKEN: 'bot-token',
  },
  loggerFactory: () => logger,
  sessionFactory: (sessionId?: number) => ({
    dbId: sessionId ?? 1,
    sessionString: null,
    load: async () => {},
    save: async () => {},
  }),
})

const { default: Telegram } = await import('../client.js')

describe('Telegram client connect/disconnect & logging', () => {
  beforeEach(() => {
    logger.debug.mockClear()
    logger.info.mockClear()
    logger.warn.mockClear()
    logger.error.mockClear()
    startCalls = 0
    disconnectCalls = 0
    mockMe = { id: 1001, username: 'mock_bot', isBot: true }
    botReactionHandlers = []
    rawUpdateHandlers = []
    sendReactionMock.mockClear()
    dispatcherHandlers = {}
    startImpl = async () => {}
  })

  it('deduplicates concurrent connect() calls and removes sessionId on disconnect()', async () => {
    let releaseStart!: () => void
    startImpl = () => new Promise<void>((resolve) => {
      releaseStart = resolve
    })

    const p1 = Telegram.connect(7001, 'NapGram', 'token-a')
    const p2 = Telegram.connect(7001, 'NapGram', 'token-a')

    // Wait a tick so session.load resolves and start() is reached
    await new Promise(resolve => setTimeout(resolve, 10))
    releaseStart()

    const [bot1, bot2] = await Promise.all([p1, p2])
    expect(bot1).toBe(bot2)
    expect(startCalls).toBe(1)

    await bot1.disconnect()
    expect(disconnectCalls).toBe(1)

    // After disconnect(), connecting again creates/starts a fresh client instead of returning stale cache
    startImpl = async () => {}
    const bot3 = await Telegram.connect(7001, 'NapGram', 'token-a')
    expect(bot3).not.toBe(bot1)
    expect(startCalls).toBe(2)
    await bot3.disconnect()
  })

  it('skips recv and deleted log noise when no handlers are registered', async () => {
    const bot = await Telegram.connect(7002, 'NapGram', 'token-b')
    logger.debug.mockClear()
    logger.info.mockClear()

    await dispatcherHandlers.onNewMessage?.({ id: 1, chat: { id: 2 } })
    await dispatcherHandlers.onDeleteMessage?.({ chatId: 2, messageIds: [1] })

    expect(logger.debug).not.toHaveBeenCalledWith(expect.stringContaining('[TG] recv'))
    expect(logger.debug).not.toHaveBeenCalledWith(expect.stringContaining('[TG] message deleted'))
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('[TG] message deleted'))

    const recvHandler = mock(async () => {})
    const delHandler = mock(async () => {})
    bot.addNewMessageEventHandler(recvHandler)
    bot.addDeletedMessageEventHandler(delHandler)

    await dispatcherHandlers.onNewMessage?.({ id: 3, chat: { id: 4 } })
    await dispatcherHandlers.onDeleteMessage?.({ chatId: 4, messageIds: [3] })

    expect(recvHandler).toHaveBeenCalledTimes(1)
    expect(delHandler).toHaveBeenCalledTimes(1)
    expect(logger.debug).toHaveBeenCalledWith('[TG] recv 3 from 4')
    expect(logger.debug).toHaveBeenCalledWith('[TG] message deleted in 4: 3')
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('[TG] message deleted'))

    await bot.disconnect()
  })

  it('sendReaction normalizes emoji (strips U+FE0F) and passes message (not messageId)', async () => {
    const bot = await Telegram.connect(7003, 'NapGram', 'token-c')

    await bot.sendReaction(-1001234567890n, 42, '❤️', true)
    expect(sendReactionMock).toHaveBeenCalledWith({
      chatId: -1001234567890,
      message: 42,
      emoji: '❤',
      big: true,
    })

    await bot.sendReaction('-1001234567890', 43, null)
    expect(sendReactionMock).toHaveBeenLastCalledWith({
      chatId: -1001234567890,
      message: 43,
      emoji: null,
    })

    await bot.disconnect()
  })

  it('dispatches bot reaction diffs and ignores custom emojis / empty diffs', async () => {
    mockMe = { id: 1001, username: 'mock_bot', isBot: true }
    const bot = await Telegram.connect(7004, 'NapGram', 'token-d')

    expect(botReactionHandlers.length).toBe(1)
    expect(rawUpdateHandlers.length).toBe(0)

    const received: any[] = []
    const handler = (ev: any) => { received.push(ev) }
    bot.addReactionEventHandler(handler)

    await botReactionHandlers[0]({
      raw: {
        peer: { _: 'peerChannel', channelId: 123456 },
        actor: { _: 'peerUser', userId: 999 },
        msgId: 77,
      },
      before: ['👍', { low: 1, high: 2 }],
      after: ['❤️', { low: 3, high: 4 }],
    })

    expect(received).toEqual([{
      chatId: -1000000123456n,
      messageId: 77,
      actorId: 999n,
      added: ['❤'],
      removed: ['👍'],
      source: 'bot',
    }])

    // Same unicode emoji after stripping FE0F -> no event
    await botReactionHandlers[0]({
      chat: { id: -1000000123456 },
      actor: { id: 999 },
      messageId: 78,
      before: ['❤️'],
      after: ['❤'],
    })
    expect(received.length).toBe(1)

    // Removing handler stops delivery
    bot.removeReactionEventHandler(handler)
    await botReactionHandlers[0]({
      chat: { id: -1000000123456 },
      messageId: 79,
      before: [],
      after: ['🔥'],
    })
    expect(received.length).toBe(1)

    await bot.disconnect()
  })

  it('tracks UserBot reactions via onRawUpdate with bounded LRU diffing', async () => {
    mockMe = { id: 5555, username: 'mock_user', isBot: false }
    const userbot = await Telegram.connect(7005, 'NapGram User', { authMode: 'user' })

    expect(rawUpdateHandlers.length).toBe(1)
    const received: any[] = []
    userbot.addReactionEventHandler((ev) => { received.push(ev) })

    // Non-reaction raw updates are ignored
    await rawUpdateHandlers[0]({ update: { _: 'updateUserStatus' } })
    expect(received.length).toBe(0)

    // First add by self (via r.my === true) + another user's reaction (ignored)
    await rawUpdateHandlers[0]({
      update: {
        _: 'updateMessageReactions',
        peer: { _: 'peerChannel', channelId: 500 },
        msgId: 10,
        reactions: {
          recentReactions: [
            { my: true, peerId: { _: 'peerUser', userId: 5555 }, reaction: { _: 'reactionEmoji', emoticon: '❤️' } },
            { my: false, peerId: { _: 'peerUser', userId: 8888 }, reaction: { _: 'reactionEmoji', emoticon: '🔥' } },
            { my: true, peerId: { _: 'peerUser', userId: 5555 }, reaction: { _: 'reactionCustomEmoji', documentId: 123 } },
          ],
        },
      },
    })
    expect(received).toEqual([{
      chatId: -1000000000500n,
      messageId: 10,
      actorId: 5555n,
      added: ['❤'],
      removed: [],
      source: 'user',
    }])

    // Switch reaction (detected via peerId === this.me.id even if r.my omitted)
    await rawUpdateHandlers[0]({
      update: {
        _: 'updateMessageReactions',
        peer: { _: 'peerChannel', channelId: 500 },
        msgId: 10,
        reactions: {
          recentReactions: [
            { peerId: { _: 'peerUser', userId: 5555 }, reaction: { _: 'reactionEmoji', emoticon: '👍' } },
          ],
        },
      },
    })
    expect(received[1]).toEqual({
      chatId: -1000000000500n,
      messageId: 10,
      actorId: 5555n,
      added: ['👍'],
      removed: ['❤'],
      source: 'user',
    })

    // Remove reaction
    await rawUpdateHandlers[0]({
      update: {
        _: 'updateMessageReactions',
        peer: { _: 'peerChannel', channelId: 500 },
        msgId: 10,
        reactions: { recentReactions: [] },
      },
    })
    expect(received[2]).toEqual({
      chatId: -1000000000500n,
      messageId: 10,
      actorId: 5555n,
      added: [],
      removed: ['👍'],
      source: 'user',
    })

    // Detect own reaction via results[].chosenOrder even when recentReactions is omitted
    await rawUpdateHandlers[0]({
      update: {
        _: 'updateMessageReactions',
        peer: { _: 'peerChannel', channelId: 500 },
        msgId: 11,
        reactions: {
          results: [
            { chosenOrder: 0, count: 4, reaction: { _: 'reactionEmoji', emoticon: '🎉' } },
            { count: 2, reaction: { _: 'reactionEmoji', emoticon: '🔥' } },
          ],
        },
      },
    })
    expect(received[3]).toEqual({
      chatId: -1000000000500n,
      messageId: 11,
      actorId: 5555n,
      added: ['🎉'],
      removed: [],
      source: 'user',
    })

    // Subsequent min: true broadcast from another user/bot must NOT falsely emit removed: ['🎉']
    await rawUpdateHandlers[0]({
      update: {
        _: 'updateMessageReactions',
        peer: { _: 'peerChannel', channelId: 500 },
        msgId: 11,
        reactions: {
          min: true,
          results: [
            { count: 5, reaction: { _: 'reactionEmoji', emoticon: '🎉' } },
            { count: 3, reaction: { _: 'reactionEmoji', emoticon: '🔥' } },
          ],
          recentReactions: [
            { peerId: { _: 'peerUser', userId: 8888 }, reaction: { _: 'reactionEmoji', emoticon: '🔥' } },
          ],
        },
      },
    })
    expect(received.length).toBe(4)

    await userbot.disconnect()
  })
})
