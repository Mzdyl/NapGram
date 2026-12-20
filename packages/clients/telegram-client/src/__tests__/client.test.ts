import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { configureTelegramClient } from '../deps.js'

const logger = {
  debug: mock(),
  info: mock(),
  warn: mock(),
  error: mock(),
  trace: mock(),
}

let startImpl: (params?: any) => Promise<void> = async () => {}
let startCalls = 0
let lastStartParams: any = undefined
let disconnectCalls = 0
let destroyCalls = 0
let mockMe: any = { id: 1001, username: 'mock_bot', isBot: true }
let botReactionHandlers: Array<(upd: any) => any> = []
let rawUpdateHandlers: Array<(upd: any) => any> = []
const sendReactionMock = mock(async (_params: any) => null)
const getPeerMock = mock(async (_id: any) => ({ photo: { big: 'big-photo' } }))
const getChatMock = mock(async (_id: any) => ({ photo: { big: 'chat-photo' } }))
const downloadAsBufferMock = mock(async (_loc: any) => new Uint8Array([1, 2, 3]))
const getMessagesMock = mock(async (_chatId: any, _ids: any) => [])
const editMessageMock = mock(async (_params: any) => ({ id: 1 }))
const sqliteExecCalls: string[] = []
let dispatcherHandlers: {
  onNewMessage?: (msg: any) => Promise<void>
  onEditMessage?: (msg: any) => Promise<void>
  onDeleteMessage?: (update: any) => Promise<void>
} = {}

class MockSqliteStorage {
  driver = {
    onLoad: (cb: (db: any) => void) => {
      cb({ exec: (sql: string) => { sqliteExecCalls.push(sql) } })
    },
  }
  constructor(public filename: string) {}
}

class MockTelegramClient {
  onBotReactionUpdate = {
    add: (fn: any) => { botReactionHandlers.push(fn) },
  }
  onRawUpdate = {
    add: (fn: any) => { rawUpdateHandlers.push(fn) },
  }
  async importSession() {}
  async start(params?: any) {
    startCalls++
    lastStartParams = params
    await startImpl(params)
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
  async getPeer(id: any) {
    return getPeerMock(id)
  }
  async getChat(id: any) {
    return getChatMock(id)
  }
  async downloadAsBuffer(loc: any) {
    return downloadAsBufferMock(loc)
  }
  async getMessages(chatId: any, ids: any) {
    return getMessagesMock(chatId, ids)
  }
  async editMessage(params: any) {
    return editMessageMock(params)
  }
  async disconnect() {
    disconnectCalls++
  }
  async destroy() {
    destroyCalls++
  }
}

mock.module('@mtcute/bun', () => ({
  TelegramClient: MockTelegramClient,
  SqliteStorage: MockSqliteStorage,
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
    lastStartParams = undefined
    disconnectCalls = 0
    destroyCalls = 0
    mockMe = { id: 1001, username: 'mock_bot', isBot: true }
    botReactionHandlers = []
    rawUpdateHandlers = []
    sendReactionMock.mockClear()
    getPeerMock.mockClear()
    getChatMock.mockClear()
    downloadAsBufferMock.mockClear()
    getMessagesMock.mockClear()
    editMessageMock.mockClear()
    sqliteExecCalls.length = 0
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
    expect(destroyCalls).toBe(1)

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

  it('merges min:true user reaction updates into prev state without emitting false removals', async () => {
    mockMe = { id: 5555, username: 'mock_user', isBot: false }
    const userbot = await Telegram.connect(7006, 'NapGram User', { authMode: 'user' })
    const received: any[] = []
    userbot.addReactionEventHandler((ev) => { received.push(ev) })

    // Initial authoritative state: self has '🎉'
    await rawUpdateHandlers[0]({
      update: {
        _: 'updateMessageReactions',
        peer: { _: 'peerChannel', channelId: 600 },
        msgId: 20,
        reactions: {
          results: [{ chosenOrder: 0, count: 1, reaction: { _: 'reactionEmoji', emoticon: '🎉' } }],
        },
      },
    })
    expect(received).toHaveLength(1)

    // Min broadcast includes self with '🔥' (capped so '🎉' omitted): must merge & emit removed: []
    await rawUpdateHandlers[0]({
      update: {
        _: 'updateMessageReactions',
        peer: { _: 'peerChannel', channelId: 600 },
        msgId: 20,
        reactions: {
          min: true,
          recentReactions: [
            { peerId: { _: 'peerUser', userId: 5555 }, reaction: { _: 'reactionEmoji', emoticon: '🔥' } },
          ],
        },
      },
    })
    expect(received[1]).toEqual({
      chatId: -1000000000600n,
      messageId: 20,
      actorId: 5555n,
      added: ['🔥'],
      removed: [],
      source: 'user',
    })

    await userbot.disconnect()
  })

  it('guards headless UserBot & QR login against interactive stdin deadlock, destroys on failure, and configures WAL pragmas', async () => {
    mockMe = { id: 5555, username: 'mock_user', isBot: false }
    const userbot = await Telegram.connect(7007, 'NapGram User', { authMode: 'user' })

    expect(sqliteExecCalls.some(sql => sql.includes('journal_size_limit = 4194304') && sql.includes('wal_autocheckpoint = 1000'))).toBe(true)
    expect(typeof lastStartParams.phone).toBe('function')
    expect(typeof lastStartParams.code).toBe('function')
    expect(typeof lastStartParams.password).toBe('function')
    await expect(lastStartParams.phone()).rejects.toThrow()
    await expect(lastStartParams.code()).rejects.toThrow()
    await expect(lastStartParams.password()).rejects.toThrow('2FA password required')

    // Fresh QR login disconnects existing cached bot first and guards password
    const qrBot = await Telegram.connect(7007, 'NapGram User', {
      authMode: 'user',
      qrCodeHandler: () => {},
    })
    expect(destroyCalls).toBe(1)
    expect(qrBot).not.toBe(userbot)
    expect(typeof lastStartParams.password).toBe('function')
    await expect(lastStartParams.password()).rejects.toThrow('2FA password required')
    await qrBot.disconnect()

    // Failed start() unconditionally destroys client
    destroyCalls = 0
    startImpl = async () => { throw new Error('auth failed') }
    await expect(Telegram.connect(7008, 'NapGram', 'token-fail')).rejects.toThrow('auth failed')
    expect(destroyCalls).toBe(1)
  })

  it('exposes getMessages, editMessage, and uses getPeer in downloadProfilePhoto', async () => {
    const bot = await Telegram.connect(7009, 'NapGram', 'token-e')

    await bot.getMessages(-100123, [1, 2])
    expect(getMessagesMock).toHaveBeenCalledWith(-100123, [1, 2])

    await bot.editMessage({ chatId: -100123, message: 5, text: 'edited' })
    expect(editMessageMock).toHaveBeenCalledWith({ chatId: -100123, message: 5, text: 'edited' })

    const richHeaderMedia = { type: 'webpage', url: 'https://example.com/richHeader/1', size: 'small', required: false }
    await bot.editMessage({ chatId: -100123, message: 10, text: 'with-card', media: richHeaderMedia, invertMedia: true })
    expect(editMessageMock).toHaveBeenCalledWith({
      chatId: -100123,
      message: 10,
      text: 'with-card',
      media: richHeaderMedia,
      invertMedia: true,
    })

    const photo = await bot.downloadProfilePhoto(12345)
    expect(getPeerMock).toHaveBeenCalledWith(12345)
    expect(getChatMock).not.toHaveBeenCalled()
    expect(photo).toBeInstanceOf(Uint8Array)

    // TelegramChat.editMessage supports both positional (messageId, text) and payload object
    ;(getChatMock as any).mockResolvedValueOnce({ id: -100123, type: 'chat' })
    const tgChat = await bot.getChat(-100123)
    await tgChat.editMessage(8, 'positional')
    expect(editMessageMock).toHaveBeenCalledWith({ chatId: -100123, message: 8, text: 'positional' })
    await tgChat.editMessage({ chatId: -100123, message: 9, text: 'payload-obj' })
    expect(editMessageMock).toHaveBeenCalledWith({ chatId: -100123, message: 9, text: 'payload-obj' })
    await tgChat.editMessage({ chatId: -100123, message: 11, text: 'chat-with-card', media: richHeaderMedia, invertMedia: true })
    expect(editMessageMock).toHaveBeenCalledWith({
      chatId: -100123,
      message: 11,
      text: 'chat-with-card',
      media: richHeaderMedia,
      invertMedia: true,
    })

    await bot.disconnect()
  })
})
