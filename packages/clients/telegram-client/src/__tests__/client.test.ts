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
let dispatcherHandlers: {
  onNewMessage?: (msg: any) => Promise<void>
  onEditMessage?: (msg: any) => Promise<void>
  onDeleteMessage?: (update: any) => Promise<void>
} = {}

class MockTelegramClient {
  async importSession() {}
  async start() {
    startCalls++
    await startImpl()
  }
  async exportSession() {
    return 'mock-session-string'
  }
  async getMe() {
    return { id: 1001, username: 'mock_bot' }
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
})
