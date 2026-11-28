import type { UnifiedMessage } from '@napgram/message-kit'
import { beforeEach, describe, expect, it, mock } from 'bun:test'

const publishMessageMock = mock()

let QQMessageHandler: typeof import('../QQMessageHandler.js').QQMessageHandler

function createMessage(overrides: Partial<UnifiedMessage> = {}): UnifiedMessage {
  return {
    id: '123',
    platform: 'qq',
    sender: { id: '111', name: 'Tester' },
    chat: { id: '222', type: 'group' },
    content: [{ type: 'text', data: { text: 'hello' } }],
    timestamp: Date.now(),
    ...overrides,
  }
}

mock.module('@napgram/plugin-kit', async () => {
  return {
    getEventPublisher: mock(() => ({
      publishMessage: publishMessageMock,
    })),
  }
})

describe('qqMessageHandler', () => {
  const instance = {
    tgBot: { getChat: mock() },
    qqClient: { uin: 123, nickname: 'Bot', sendMessage: mock(), getMessage: mock() },
  }
  const forwardMap = {
    findByQQ: mock(),
  }
  const modeService = {
    isQQToTGEnabled: mock(),
    nicknameMode: '00',
  }
  const mapper = {
    saveMessage: mock(),
  }
  const replyResolver = {
    resolveQQReply: mock(),
  }
  const telegramSender = {
    sendToTelegram: mock(),
  }

  beforeEach(async () => {
    mock.clearAllMocks()
    if (!QQMessageHandler) {
      ({ QQMessageHandler } = await import('../QQMessageHandler.js'))
    }
  })

  it('returns early when QQ->TG forwarding is disabled', async () => {
    modeService.isQQToTGEnabled.mockReturnValue(false)

    const handler = new QQMessageHandler(
      instance as any,
      forwardMap as any,
      modeService as any,
      mapper as any,
      replyResolver as any,
      telegramSender as any,
    )

    await handler.handle(createMessage())

    expect(forwardMap.findByQQ).not.toHaveBeenCalled()
    expect(telegramSender.sendToTelegram).not.toHaveBeenCalled()
  })

  it('returns when no forward pair is found', async () => {
    modeService.isQQToTGEnabled.mockReturnValue(true)
    forwardMap.findByQQ.mockReturnValue(null)

    const handler = new QQMessageHandler(
      instance as any,
      forwardMap as any,
      modeService as any,
      mapper as any,
      replyResolver as any,
      telegramSender as any,
    )

    await handler.handle(createMessage())

    expect(forwardMap.findByQQ).toHaveBeenCalled()
    expect(telegramSender.sendToTelegram).not.toHaveBeenCalled()
  })

  it('successfully forwards message and saves mapping', async () => {
    modeService.isQQToTGEnabled.mockReturnValue(true)
    forwardMap.findByQQ.mockReturnValue({
      instanceId: 1,
      qqRoomId: '222',
      tgChatId: '333',
      tgThreadId: null,
    })
    instance.tgBot.getChat.mockResolvedValue({ id: 333 })
    replyResolver.resolveQQReply.mockResolvedValue(undefined)
    telegramSender.sendToTelegram.mockResolvedValue({ id: 999 })

    const handler = new QQMessageHandler(
      instance as any,
      forwardMap as any,
      modeService as any,
      mapper as any,
      replyResolver as any,
      telegramSender as any,
    )

    await handler.handle(createMessage())

    expect(telegramSender.sendToTelegram).toHaveBeenCalled()
    expect(mapper.saveMessage).toHaveBeenCalledWith(
      expect.any(Object),
      { id: 999 },
      1,
      '222',
      333n,
    )
  })

  it('publishes QQ message events and supports reply/send/recall', async () => {
    modeService.isQQToTGEnabled.mockReturnValue(true)
    forwardMap.findByQQ.mockReturnValue({
      instanceId: 1,
      qqRoomId: '222',
      tgChatId: '333',
      tgThreadId: null,
    })
    instance.tgBot.getChat.mockResolvedValue({ id: 333 })
    replyResolver.resolveQQReply.mockResolvedValue(undefined)
    telegramSender.sendToTelegram.mockResolvedValue({ id: 999 })
    instance.qqClient.sendMessage.mockResolvedValue({ messageId: 'm1' })

    const handler = new QQMessageHandler(
      instance as any,
      forwardMap as any,
      modeService as any,
      mapper as any,
      replyResolver as any,
      telegramSender as any,
    )

    await handler.handle(createMessage())

    expect(publishMessageMock).toHaveBeenCalledTimes(1)
    const event = publishMessageMock.mock.calls[0][0]

    await event.reply([{ type: 'text', data: { text: 'reply' } }])
    await event.send([{ type: 'text', data: { text: 'send' } }])
    await event.recall()

    expect(instance.qqClient.sendMessage).toHaveBeenCalledTimes(2)
  })

  it('handles error during forwarding gracefully', async () => {
    modeService.isQQToTGEnabled.mockReturnValue(true)
    forwardMap.findByQQ.mockReturnValue({
      instanceId: 1,
      qqRoomId: '222',
      tgChatId: '333',
    })
    instance.tgBot.getChat.mockRejectedValue(new Error('Chat not found'))

    const handler = new QQMessageHandler(
      instance as any,
      forwardMap as any,
      modeService as any,
      mapper as any,
      replyResolver as any,
      telegramSender as any,
    )

    // Should not throw
    await handler.handle(createMessage())

    expect(mapper.saveMessage).not.toHaveBeenCalled()
  })

  it('handles null sentMsg (send failure)', async () => {
    modeService.isQQToTGEnabled.mockReturnValue(true)
    forwardMap.findByQQ.mockReturnValue({
      instanceId: 1,
      qqRoomId: '222',
      tgChatId: '333',
    })
    instance.tgBot.getChat.mockResolvedValue({ id: 333 })
    replyResolver.resolveQQReply.mockResolvedValue(undefined)
    telegramSender.sendToTelegram.mockResolvedValue(null)

    const handler = new QQMessageHandler(
      instance as any,
      forwardMap as any,
      modeService as any,
      mapper as any,
      replyResolver as any,
      telegramSender as any,
    )

    await handler.handle(createMessage())

    expect(mapper.saveMessage).not.toHaveBeenCalled()
  })

  it('recovers the QQ flash image via get_msg and forwards it as a normal image', async () => {
    modeService.isQQToTGEnabled.mockReturnValue(true)
    forwardMap.findByQQ.mockReturnValue({
      instanceId: 1,
      qqRoomId: '222',
      tgChatId: '333',
      tgThreadId: null,
    })
    instance.tgBot.getChat.mockResolvedValue({ id: 333 })
    replyResolver.resolveQQReply.mockResolvedValue(undefined)
    telegramSender.sendToTelegram.mockResolvedValue({ id: 999 })
    instance.qqClient.getMessage.mockResolvedValue({
      id: 'flash-ok-1',
      content: [{ type: 'image', data: { url: 'https://gchat.qpic.cn/flash.jpg' } }],
    })

    const handler = new QQMessageHandler(
      instance as any,
      forwardMap as any,
      modeService as any,
      mapper as any,
      replyResolver as any,
      telegramSender as any,
    )

    await handler.handle(createMessage({
      id: 'flash-ok-1',
      content: [{ type: 'text', data: { text: '[闪照]请使用新版手机QQ查看闪照。' } }],
    }))

    expect(instance.qqClient.getMessage).toHaveBeenCalledWith('flash-ok-1')
    const forwardedMsg = telegramSender.sendToTelegram.mock.calls[0][1]
    expect(forwardedMsg.content).toHaveLength(1)
    expect(forwardedMsg.content[0].type).toBe('image')
    expect(forwardedMsg.content[0].data.url).toBe('https://gchat.qpic.cn/flash.jpg')
  })

  it('forwards a clean [闪照] caption when get_msg has no image', async () => {
    modeService.isQQToTGEnabled.mockReturnValue(true)
    forwardMap.findByQQ.mockReturnValue({
      instanceId: 1,
      qqRoomId: '222',
      tgChatId: '333',
      tgThreadId: null,
    })
    instance.tgBot.getChat.mockResolvedValue({ id: 333 })
    replyResolver.resolveQQReply.mockResolvedValue(undefined)
    telegramSender.sendToTelegram.mockResolvedValue({ id: 999 })
    instance.qqClient.getMessage.mockResolvedValue({
      id: 'flash-text-1',
      content: [{ type: 'text', data: { text: '[闪照]请使用新版手机QQ查看闪照。' } }],
    })

    const handler = new QQMessageHandler(
      instance as any,
      forwardMap as any,
      modeService as any,
      mapper as any,
      replyResolver as any,
      telegramSender as any,
    )

    await handler.handle(createMessage({
      id: 'flash-text-1',
      content: [{ type: 'text', data: { text: '[闪照]请使用新版手机QQ查看闪照。' } }],
    }))

    const forwardedMsg = telegramSender.sendToTelegram.mock.calls[0][1]
    expect(forwardedMsg.content).toHaveLength(1)
    expect(forwardedMsg.content[0].type).toBe('text')
    expect(forwardedMsg.content[0].data.text).toBe('[闪照]')
  })

  it('handles missing QQ client when publishing events', async () => {
    modeService.isQQToTGEnabled.mockReturnValue(true)
    forwardMap.findByQQ.mockReturnValue({
      instanceId: 1,
      qqRoomId: '222',
      tgChatId: '333',
      tgThreadId: null,
    })
    instance.tgBot.getChat.mockResolvedValue({ id: 333 })
    replyResolver.resolveQQReply.mockResolvedValue(undefined)
    telegramSender.sendToTelegram.mockResolvedValue({ id: 999 })

    const originalClient = instance.qqClient
    instance.qqClient = undefined as any

    try {
      const handler = new QQMessageHandler(
        instance as any,
        forwardMap as any,
        modeService as any,
        mapper as any,
        replyResolver as any,
        telegramSender as any,
      )

      await handler.handle(createMessage())
    }
    finally {
      instance.qqClient = originalClient
    }

    expect(publishMessageMock).not.toHaveBeenCalled()
  })
})
