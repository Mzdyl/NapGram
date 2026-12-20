import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'

const updateChain = (() => {
  const where = mock().mockResolvedValue(undefined)
  const set = mock(() => ({ where }))
  return { set, where }
})()

const dbMocks = (() => ({
  query: {
    message: {
      findFirst: mock(),
      findMany: mock(),
    },
  },
  update: mock(() => updateChain),
}))()

const envMock = (() => ({
  ENABLE_AUTO_RECALL: true,
  DATA_DIR: '/tmp/napgram',
  CACHE_DIR: '/tmp/napgram/cache',
  LOG_FILE: '/tmp/napgram-plugin-recall.log',
}))()

const flagsMock = (() => ({
  DISABLE_DELETE_MESSAGE: 16,
}))()

const schemaMock = (() => ({
  message: {
    instanceId: 'instanceId',
    qqRoomId: 'qqRoomId',
    qqChatType: 'qqChatType',
    seq: 'seq',
    id: 'id',
    tgChatId: 'tgChatId',
    tgMsgId: 'tgMsgId',
    ignoreDelete: 'ignoreDelete',
  },
}))()

mock.module('@napgram/db-kit', () => ({
  db: dbMocks,
  env: envMock,
  eq: mock((left: unknown, right: unknown) => ({ left, right })),
  and: mock((...clauses: unknown[]) => clauses),
  schema: schemaMock,
}))

mock.module('@napgram/env-kit', () => ({
  env: envMock,
  flags: flagsMock,
}))

import plugin from '../index.js'

const TG_MSG_ID = 99
const SELF_ID = 555

/** 构造一条 mtcute 形状的 TG 消息（`media` 为 null 即纯文字） */
function tgMessage(options: { id?: number, text?: string, media?: any, raw?: any, senderId?: number | null, isOutgoing?: boolean } = {}) {
  const sender = options.senderId === null
    ? null
    : { id: options.senderId ?? SELF_ID }
  return {
    id: options.id ?? TG_MSG_ID,
    text: options.text ?? '',
    media: options.media ?? null,
    ...(options.raw !== undefined ? { raw: options.raw } : {}),
    sender,
    ...(options.isOutgoing !== undefined ? { isOutgoing: options.isOutgoing } : {}),
  }
}

describe('plugin-recall', () => {
  let recallHandler: ((event: any) => Promise<void>) | undefined
  let deleteHandler: ((update: any) => Promise<void>) | undefined
  let unloadCallback: (() => Promise<void> | void) | undefined
  let fakeChat: any
  let fakeClient: any
  let fakeQqClient: any
  let fakeTgBot: any
  let fakeInstance: any
  let ctx: any

  beforeEach(() => {
    mock.clearAllMocks()
    envMock.ENABLE_AUTO_RECALL = true
    recallHandler = undefined
    deleteHandler = undefined
    unloadCallback = undefined
    dbMocks.query.message.findMany.mockResolvedValue([])

    fakeClient = {
      getMessages: mock().mockResolvedValue([tgMessage({ text: '明天见' })]),
      editMessage: mock().mockResolvedValue({ id: TG_MSG_ID }),
      sendText: mock().mockResolvedValue({ id: 1001 }),
    }

    fakeChat = {
      deleteMessages: mock().mockResolvedValue(undefined),
      sendMessage: mock().mockResolvedValue({ id: 1001 }),
      client: fakeClient,
    }

    fakeQqClient = {
      on: mock((event: string, handler: any) => {
        if (event === 'recall') {
          recallHandler = handler
        }
      }),
      off: mock(),
      recallMessage: mock().mockResolvedValue(undefined),
    }

    fakeTgBot = {
      me: { id: SELF_ID, isBot: false },
      getChat: mock().mockResolvedValue(fakeChat),
      addDeletedMessageEventHandler: mock((handler: any) => {
        deleteHandler = handler
      }),
      removeDeletedMessageEventHandler: mock(),
    }

    fakeInstance = {
      id: 7,
      status: 'running',
      workMode: 'group',
      qqClient: fakeQqClient,
      tgBot: fakeTgBot,
    }

    ctx = {
      logger: {
        info: mock(),
        debug: mock(),
        warn: mock(),
        error: mock(),
      },
      native: {
        getInstance: mock((instanceId: number) => (instanceId === 7 ? fakeInstance : undefined)),
        getInstances: mock(() => [fakeInstance]),
      },
      on: mock((event: string, _handler: any) => {
        if (event === 'instance-status') {
          return { unsubscribe: mock() }
        }
        return { unsubscribe: mock() }
      }),
      onUnload: mock((handler: any) => {
        unloadCallback = handler
      }),
    }
  })

  afterEach(() => {
    mock.clearAllMocks()
  })

  it('attaches recall handlers for both directions', async () => {
    await plugin.install(ctx)

    expect(fakeQqClient.on).toHaveBeenCalledWith('recall', expect.any(Function))
    expect(fakeTgBot.addDeletedMessageEventHandler).toHaveBeenCalledWith(expect.any(Function))
    expect(recallHandler).toBeInstanceOf(Function)
    expect(deleteHandler).toBeInstanceOf(Function)
  })

  describe('QQ recall -> TG tombstone (text)', () => {
    it('strikes the full original text with a mtcute entity instead of HTML parseMode', async () => {
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(-10088),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
        brief: '明天',
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '123', chatId: '-10088', chatType: 'group' })

      expect(fakeClient.editMessage).toHaveBeenCalledWith({
        chatId: -10088,
        message: TG_MSG_ID,
        text: {
          text: '明天见 此消息已删除',
          entities: [{ _: 'messageEntityStrike', offset: 0, length: 3 }],
        },
      })
      // 原文来自 TG 上的真实消息，不是 50 字截断的 brief
      expect(fakeClient.editMessage.mock.calls[0][0].text.text).toContain('明天见')
      expect(fakeChat.deleteMessages).not.toHaveBeenCalled()
      expect(fakeChat.sendMessage).not.toHaveBeenCalled()
    })

    it('keeps < and & intact (entities, no HTML string)', async () => {
      fakeClient.getMessages.mockResolvedValue([tgMessage({ text: 'A<B & C' })])
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      const payload = fakeClient.editMessage.mock.calls[0][0]
      expect(payload.text.text).toBe('A<B & C 此消息已删除')
      expect(payload.text.entities).toEqual([{ _: 'messageEntityStrike', offset: 0, length: 7 }])
    })

    it('falls back to tgMessageText when the TG message cannot be read', async () => {
      fakeChat.client = {}
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
        tgMessageText: '完整原文',
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      expect(fakeChat.client.editMessage).toBeUndefined()
      // 没有编辑 API → 只补提示，绝不删除
      expect(fakeChat.deleteMessages).not.toHaveBeenCalled()
      expect(fakeChat.sendMessage).toHaveBeenCalledWith('🗑️ 此消息已被撤回', { replyTo: TG_MSG_ID })
    })

    it('never deletes when the sent message is not ours', async () => {
      fakeClient.getMessages.mockResolvedValue([tgMessage({ text: '别人的消息', senderId: 777 })])
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      expect(fakeClient.editMessage).not.toHaveBeenCalled()
      expect(fakeChat.deleteMessages).not.toHaveBeenCalled()
      expect(fakeChat.sendMessage).toHaveBeenCalledWith('🗑️ 此消息已被撤回', { replyTo: TG_MSG_ID })
    })

    it('posts a notice when the edit fails and does not delete the original', async () => {
      fakeClient.editMessage.mockRejectedValue(new Error('MESSAGE_NOT_MODIFIED'))
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      expect(fakeClient.editMessage).toHaveBeenCalled()
      expect(fakeChat.deleteMessages).not.toHaveBeenCalled()
      expect(fakeChat.sendMessage).toHaveBeenCalledWith('🗑️ 此消息已被撤回', { replyTo: TG_MSG_ID })
    })

    it('posts a notice when no full original text is available (never quotes the truncated brief)', async () => {
      fakeClient.getMessages.mockResolvedValue([tgMessage({ text: '' })])
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
        tgMessageText: null,
        brief: '只有 50 字摘要',
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      expect(fakeClient.editMessage).not.toHaveBeenCalled()
      expect(fakeChat.deleteMessages).not.toHaveBeenCalled()
      expect(fakeChat.sendMessage).toHaveBeenCalledWith('🗑️ 此消息已被撤回', { replyTo: TG_MSG_ID })
    })

    it('returns untouched without posting notice when TG message was already deleted (snapshot.exists === false)', async () => {
      fakeClient.getMessages.mockResolvedValue([null])
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
        tgMessageText: null,
        brief: '已被 /rm 删除',
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      expect(fakeClient.editMessage).not.toHaveBeenCalled()
      expect(fakeChat.deleteMessages).not.toHaveBeenCalled()
      expect(fakeChat.sendMessage).not.toHaveBeenCalled()
    })
  })

  describe('QQ recall -> TG tombstone (media)', () => {
    it('edits only the caption of a photo message, keeping the media', async () => {
      fakeClient.getMessages.mockResolvedValue([
        tgMessage({ text: '看图', media: { type: 'photo' } }),
      ])
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(-10088),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
        brief: '[图片]',
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '123', chatId: '-10088', chatType: 'group' })

      expect(fakeClient.editMessage).toHaveBeenCalledWith({
        chatId: -10088,
        message: TG_MSG_ID,
        text: '看图\n\n🗑️ 对方已撤回',
      })
      expect(fakeChat.deleteMessages).not.toHaveBeenCalled()
      expect(fakeChat.sendMessage).not.toHaveBeenCalled()
    })

    it('sets the marker as the caption when the media message has no caption', async () => {
      fakeClient.getMessages.mockResolvedValue([
        tgMessage({ text: '', media: { type: 'photo' } }),
      ])
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      expect(fakeClient.editMessage).toHaveBeenCalledWith({
        chatId: 88,
        message: TG_MSG_ID,
        text: '🗑️ 对方已撤回',
      })
      expect(fakeChat.deleteMessages).not.toHaveBeenCalled()
    })

    it('keeps the media and replies a notice when the caption edit fails', async () => {
      fakeClient.getMessages.mockResolvedValue([
        tgMessage({ text: '', media: { type: 'photo' } }),
      ])
      fakeClient.editMessage.mockRejectedValue(new Error('CHAT_FORBIDDEN'))
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      expect(fakeChat.deleteMessages).not.toHaveBeenCalled()
      expect(fakeChat.sendMessage).toHaveBeenCalledWith('🗑️ 对方已撤回', { replyTo: TG_MSG_ID })
    })

    it('renders the media type when the marker template uses {type}', async () => {
      fakeClient.getMessages.mockResolvedValue([
        tgMessage({ text: '', media: { type: 'video', isAnimation: true } }),
      ])
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
      })

      await plugin.install(ctx, { recallMediaMarker: '🗑️ 对方已撤回（原本是一张{type}）' })
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      expect(fakeClient.editMessage).toHaveBeenCalledWith(expect.objectContaining({
        text: '🗑️ 对方已撤回（原本是一张动图）',
      }))
    })

    it('treats a webpage preview as text, not as media', async () => {
      fakeClient.getMessages.mockResolvedValue([
        tgMessage({ text: '链接 https://example.com', media: { type: 'webpage' } }),
      ])
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      expect(fakeClient.editMessage).toHaveBeenCalledWith(expect.objectContaining({
        text: expect.objectContaining({
          text: '链接 https://example.com 此消息已删除',
        }),
      }))
    })
  })

  describe('config switches', () => {
    it('restores whole-message deletion when recallTombstone is false', async () => {
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
      })

      await plugin.install(ctx, { recallTombstone: false })
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      expect(fakeClient.editMessage).not.toHaveBeenCalled()
      expect(fakeChat.deleteMessages).toHaveBeenCalledWith([TG_MSG_ID])
    })

    it('honors the legacy DISABLE_DELETE_MESSAGE flag when no explicit config is given', async () => {
      fakeInstance.flags = flagsMock.DISABLE_DELETE_MESSAGE
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      expect(fakeClient.editMessage).toHaveBeenCalledTimes(1)
      expect(fakeChat.deleteMessages).not.toHaveBeenCalled()
    })

    it('uses a custom fallback notice', async () => {
      fakeClient.editMessage.mockRejectedValue(new Error('error'))
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
      })

      await plugin.install(ctx, { recallFallbackNotice: '⚠️ 对方撤回了这条消息' })
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      expect(fakeChat.sendMessage).toHaveBeenCalledWith('⚠️ 对方撤回了这条消息', { replyTo: TG_MSG_ID })
    })

    it('skips records already handled (ignoreDelete)', async () => {
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
        ignoreDelete: true,
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      expect(fakeClient.editMessage).not.toHaveBeenCalled()
      expect(fakeChat.deleteMessages).not.toHaveBeenCalled()
      expect(fakeChat.sendMessage).not.toHaveBeenCalled()
    })

    it('deduplicates repeated QQ recall events for the same message', async () => {
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      expect(fakeClient.editMessage).toHaveBeenCalledTimes(1)
      expect(dbMocks.query.message.findFirst).toHaveBeenCalledTimes(1)
    })

    it('marks the mapping handled and logs the whole chain at info level', async () => {
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 11,
        tgChatId: BigInt(88),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 123,
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '123', chatId: '88', chatType: 'group' })

      expect(updateChain.set).toHaveBeenCalledWith({ ignoreDelete: true })
      // pino 风格：logger.info(obj, msg) / logger.info(msg)
      const messages: string[] = ctx.logger.info.mock.calls.map((call: any[]) => (
        typeof call[1] === 'string' ? call[1] : String(call[0])
      ))
      expect(messages).toContain('QQ recall received')
      expect(messages).toContain('QQ recall mapping resolved')
      expect(messages).toContain('QQ recall handled')
      expect(messages.some(message => message.includes('tombstoned'))).toBe(true)
    })
  })

  describe('TG delete -> QQ recall', () => {
    const CHAT_ID = BigInt('-1001234567890')

    it('reverse-looks up the mapping and recalls the QQ message', async () => {
      dbMocks.query.message.findFirst.mockResolvedValue({
        id: 21,
        tgChatId: CHAT_ID,
        tgMsgId: BigInt(555),
        seq: 777,
      })

      await plugin.install(ctx)
      await deleteHandler?.({
        raw: { _: 'updateDeleteChannelMessages', channelId: BigInt(1234567890), messages: [555] },
        channelId: CHAT_ID,
        messageIds: [555],
      })

      expect(dbMocks.query.message.findFirst).toHaveBeenCalledTimes(1)
      expect(fakeQqClient.recallMessage).toHaveBeenCalledWith('777')
      expect(updateChain.set).toHaveBeenCalledWith({ ignoreDelete: true })
    })

    it('silently skips when no mapping is found', async () => {
      dbMocks.query.message.findFirst.mockResolvedValue(null)

      await plugin.install(ctx)
      await deleteHandler?.({ chatId: CHAT_ID, messageIds: [556] })

      expect(fakeQqClient.recallMessage).not.toHaveBeenCalled()
      expect(ctx.logger.warn).not.toHaveBeenCalled()
      expect(ctx.logger.error).not.toHaveBeenCalled()
      expect(ctx.logger.debug).toHaveBeenCalled()
    })

    it('only recalls on the instance that owns the pair', async () => {
      const instanceA = fakeInstance
      const clientB = {
        on: mock(),
        off: mock(),
        recallMessage: mock().mockResolvedValue(undefined),
      }
      let deleteHandlerB: ((update: any) => Promise<void>) | undefined
      const instanceB = {
        id: 8,
        status: 'running',
        workMode: 'group',
        qqClient: clientB,
        tgBot: {
          getChat: mock().mockResolvedValue(fakeChat),
          addDeletedMessageEventHandler: mock((handler: any) => {
            deleteHandlerB = handler
          }),
          removeDeletedMessageEventHandler: mock(),
        },
      }

      ctx.native.getInstance = mock((instanceId: number) => {
        if (instanceId === 7)
          return instanceA
        if (instanceId === 8)
          return instanceB
        return undefined
      })
      ctx.native.getInstances = mock(() => [instanceA, instanceB])

      dbMocks.query.message.findFirst.mockImplementation(async ({ where }: any) => {
        const clauses = Array.isArray(where) ? where : [where]
        const owner = clauses.find((clause: any) => clause?.left === 'instanceId')
        if (Number(owner?.right) !== 7)
          return null
        return { id: 22, tgChatId: CHAT_ID, tgMsgId: BigInt(557), seq: 888 }
      })

      await plugin.install(ctx)
      expect(deleteHandlerB).toBeInstanceOf(Function)

      const update = { channelId: CHAT_ID, messageIds: [557] }
      await deleteHandler?.(update)
      await deleteHandlerB?.(update)

      expect(fakeQqClient.recallMessage).toHaveBeenCalledTimes(1)
      expect(fakeQqClient.recallMessage).toHaveBeenCalledWith('888')
      expect(clientB.recallMessage).not.toHaveBeenCalled()
    })

    it('does not throw and only logs at debug when the QQ recall fails', async () => {
      dbMocks.query.message.findFirst.mockResolvedValue({
        id: 23,
        tgChatId: CHAT_ID,
        tgMsgId: BigInt(558),
        seq: 999,
      })
      fakeQqClient.recallMessage.mockRejectedValue(new Error('message too old or already recalled'))

      await plugin.install(ctx)
      await expect(deleteHandler?.({ chatId: CHAT_ID, messageIds: [558] })).resolves.toBeUndefined()

      expect(ctx.logger.warn).not.toHaveBeenCalled()
      expect(ctx.logger.error).not.toHaveBeenCalled()
      expect(ctx.logger.debug).toHaveBeenCalled()
      expect(updateChain.set).not.toHaveBeenCalled()
    })

    it('resolves peer-less delete updates (private chat / basic group) by tgMsgId', async () => {
      dbMocks.query.message.findMany.mockResolvedValue([
        { id: 24, tgChatId: BigInt(42), tgMsgId: BigInt(900), seq: 1234 },
      ])

      await plugin.install(ctx)
      await deleteHandler?.({
        raw: { _: 'updateDeleteMessages', messages: [900], pts: 1, ptsCount: 1 },
        messageIds: [900],
        channelId: null,
        _name: 'delete_message',
      })

      expect(fakeQqClient.recallMessage).toHaveBeenCalledWith('1234')
      expect(updateChain.set).toHaveBeenCalledWith({ ignoreDelete: true })
    })

    it('skips peer-less delete updates that match more than one chat', async () => {
      dbMocks.query.message.findMany.mockResolvedValue([
        { id: 25, tgChatId: BigInt(42), tgMsgId: BigInt(901), seq: 1 },
        { id: 26, tgChatId: BigInt(43), tgMsgId: BigInt(901), seq: 2 },
      ])

      await plugin.install(ctx)
      await deleteHandler?.({ messageIds: [901], channelId: null })

      expect(fakeQqClient.recallMessage).not.toHaveBeenCalled()
      expect(ctx.logger.warn).not.toHaveBeenCalled()
    })

    it('deduplicates repeated delete events for the same message', async () => {
      dbMocks.query.message.findFirst.mockResolvedValue({
        id: 27,
        tgChatId: CHAT_ID,
        tgMsgId: BigInt(559),
        seq: 1000,
      })

      await plugin.install(ctx)
      const update = { chatId: CHAT_ID, messageIds: [559] }
      await deleteHandler?.(update)
      await deleteHandler?.(update)

      expect(fakeQqClient.recallMessage).toHaveBeenCalledTimes(1)
    })
  })

  it('detaches handlers during unload', async () => {
    await plugin.install(ctx)
    await unloadCallback?.()

    expect(fakeQqClient.off).toHaveBeenCalledWith('recall', expect.any(Function))
    expect(fakeTgBot.removeDeletedMessageEventHandler).toHaveBeenCalledWith(expect.any(Function))
  })

  it('prefers tgUserBot delete handler, rebinds on userbot-online, and uses findMany + tgThreadId notice fallback', async () => {
    const userBotDeleteHandlers: any[] = []
    const fakeTgUserBot = {
      me: { id: SELF_ID, isBot: false },
      getChat: mock().mockResolvedValue(fakeChat),
      addDeletedMessageEventHandler: mock((handler: any) => {
        userBotDeleteHandlers.push(handler)
      }),
      removeDeletedMessageEventHandler: mock(),
    }
    const instanceListeners = new Map<string, Set<(...args: any[]) => void>>()
    fakeInstance.on = mock((evt: string, fn: (...args: any[]) => void) => {
      const set = instanceListeners.get(evt) ?? new Set()
      set.add(fn)
      instanceListeners.set(evt, set)
    })
    fakeInstance.off = mock((evt: string, fn: (...args: any[]) => void) => {
      instanceListeners.get(evt)?.delete(fn)
    })
    fakeInstance.forwardPairs = {
      findByQQ: mock(() => ({ tgThreadId: 321 })),
    }

    await plugin.install(ctx)
    expect(fakeTgBot.addDeletedMessageEventHandler).toHaveBeenCalledTimes(1)

    // Attach tgUserBot asynchronously and fire userbot-online
    fakeInstance.tgUserBot = fakeTgUserBot
    for (const listener of instanceListeners.get('userbot-online') ?? []) {
      listener()
    }
    expect(fakeTgBot.removeDeletedMessageEventHandler).toHaveBeenCalledTimes(1)
    expect(fakeTgUserBot.addDeletedMessageEventHandler).toHaveBeenCalledTimes(1)

    // Multi-bubble QQ recall processes all matching TG messages and sends notice in tgThreadId on failure
    dbMocks.query.message.findMany.mockResolvedValueOnce([
      { id: 1, tgChatId: BigInt(-10088), tgMsgId: BigInt(101), seq: 555, brief: 'first' },
      { id: 2, tgChatId: BigInt(-10088), tgMsgId: BigInt(102), seq: 555, brief: 'second' },
    ])
    fakeClient.getMessages
      .mockResolvedValueOnce([tgMessage({ id: 101, text: 'hello' })])
      .mockResolvedValueOnce([tgMessage({ id: 102, text: 'world' })])
    fakeClient.editMessage.mockResolvedValueOnce({ id: 101 }).mockRejectedValueOnce(new Error('edit blocked'))
    fakeChat.sendMessage.mockRejectedValueOnce(new Error('reply target missing')).mockResolvedValueOnce({ id: 1002 })

    await recallHandler?.({ chatId: '12345', chatType: 'group', messageId: '555' })

    expect(fakeClient.editMessage).toHaveBeenCalledTimes(2)
    expect(fakeClient.editMessage.mock.calls[0][0].message).toBe(101)
    expect(fakeClient.editMessage.mock.calls[1][0].message).toBe(102)
    expect(fakeChat.sendMessage).toHaveBeenCalledWith('🗑️ 此消息已被撤回', { replyTo: 102 })
    expect(fakeChat.sendMessage).toHaveBeenCalledWith('🗑️ 此消息已被撤回', { replyTo: 321 })
  })

  it('skips attaching TG delete listener when ENABLE_AUTO_RECALL is false while keeping QQ recall tombstone active', async () => {
    envMock.ENABLE_AUTO_RECALL = false
    const fakeTgUserBot = {
      me: { id: SELF_ID, isBot: false },
      getChat: mock().mockResolvedValue(fakeChat),
      addDeletedMessageEventHandler: mock(),
      removeDeletedMessageEventHandler: mock(),
    }
    fakeInstance.workMode = 'personal'
    fakeInstance.tgUserBot = fakeTgUserBot

    await plugin.install(ctx)

    expect(fakeQqClient.on).toHaveBeenCalledWith('recall', expect.any(Function))
    expect(fakeTgBot.addDeletedMessageEventHandler).not.toHaveBeenCalled()
    expect(fakeTgUserBot.addDeletedMessageEventHandler).not.toHaveBeenCalled()
  })

  it('ignores TG delete updates from unbound chats without querying DB when forwardPairs.findByTG is present', async () => {
    const findByTG = mock(() => undefined)
    fakeInstance.forwardPairs = { findByTG }

    await plugin.install(ctx)
    await deleteHandler?.({
      channelId: BigInt('-100999888777'),
      messageIds: [42],
    })

    expect(findByTG).toHaveBeenCalledWith(BigInt('-100999888777'), undefined, true)
    expect(dbMocks.query.message.findFirst).not.toHaveBeenCalled()
    expect(fakeQqClient.recallMessage).not.toHaveBeenCalled()
  })

  it('skips QQ recall when deleted TG message belongs to another QQ user, and recalls own messages', async () => {
    fakeQqClient.uin = 993794095
    dbMocks.query.message.findFirst
      .mockResolvedValueOnce({
        id: 31,
        qqChatType: 'group',
        qqRoomId: BigInt(1109490480),
        qqSenderId: BigInt(2301933735),
        tgChatId: BigInt(-10088),
        tgMsgId: BigInt(601),
        seq: 1111,
        ignoreDelete: false,
      })
      .mockResolvedValueOnce({
        id: 32,
        qqChatType: 'group',
        qqRoomId: BigInt(1109490480),
        qqSenderId: BigInt(993794095),
        tgChatId: BigInt(-10088),
        tgMsgId: BigInt(602),
        seq: 2222,
        ignoreDelete: false,
      })

    await plugin.install(ctx)

    // 删除群友发的消息：绝不调用 QQ 撤回（防止群主/管理员权限误撤群友消息）
    await deleteHandler?.({ channelId: BigInt(-10088), messageIds: [601] })
    expect(fakeQqClient.recallMessage).not.toHaveBeenCalled()

    // 删除自己发的消息：正常同步撤回 QQ
    await deleteHandler?.({ channelId: BigInt(-10088), messageIds: [602] })
    expect(fakeQqClient.recallMessage).toHaveBeenCalledTimes(1)
    expect(fakeQqClient.recallMessage).toHaveBeenCalledWith('2222')
  })

  it('supports RECALL_TOMBSTONE_PLACEHOLDER env override for text tombstone label', async () => {
    const prev = process.env.RECALL_TOMBSTONE_PLACEHOLDER
    process.env.RECALL_TOMBSTONE_PLACEHOLDER = '🗑️ 对方已撤回'
    try {
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 33,
        tgChatId: BigInt(-10088),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 3333,
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '3333', chatId: '-10088', chatType: 'group' })

      expect(fakeClient.editMessage).toHaveBeenCalledWith({
        chatId: -10088,
        message: TG_MSG_ID,
        text: {
          text: '明天见 🗑️ 对方已撤回',
          entities: [{ _: 'messageEntityStrike', offset: 0, length: 3 }],
        },
      })
    }
    finally {
      if (prev === undefined) {
        delete process.env.RECALL_TOMBSTONE_PLACEHOLDER
      }
      else {
        process.env.RECALL_TOMBSTONE_PLACEHOLDER = prev
      }
    }
  })

  describe('P0/P1 hardening: receiver binding, Rich Header, media/length safety, private DM, forum topic', () => {
    it('preserves db.query.message `this` receiver for findMany in both handleQQRecall and peer-less handleTGDelete', async () => {
      const originalFindMany = dbMocks.query.message.findMany
      const strictFindMany = mock(async function (this: any) {
        if (this !== dbMocks.query.message) {
          throw new TypeError("undefined is not an object (evaluating 'this.fullSchema')")
        }
        return [
          { id: 41, tgChatId: BigInt(-10088), tgMsgId: BigInt(TG_MSG_ID), seq: 4100 },
        ]
      })
      dbMocks.query.message.findMany = strictFindMany

      try {
        await plugin.install(ctx)

        // 1) handleQQRecall path
        await recallHandler?.({ messageId: '4100', chatId: '-10088', chatType: 'group' })
        expect(strictFindMany).toHaveBeenCalledTimes(1)
        expect(fakeClient.editMessage).toHaveBeenCalledTimes(1)

        // 2) peer-less handleTGDelete path (private chat / basic group, channelId: null)
        await deleteHandler?.({ messageIds: [TG_MSG_ID], channelId: null })
        expect(strictFindMany).toHaveBeenCalledTimes(2)
        expect(fakeQqClient.recallMessage).toHaveBeenCalledWith('4100')
      }
      finally {
        dbMocks.query.message.findMany = originalFindMany
      }
    })

    it('preserves record.nick as un-struck prefix when editing a Rich Header webpage text message', async () => {
      fakeClient.getMessages.mockResolvedValue([
        tgMessage({ text: '明天见', media: { type: 'webpage' } }),
      ])
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 42,
        tgChatId: BigInt(-10088),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 4200,
        nick: 'Alice',
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '4200', chatId: '-10088', chatType: 'group' })

      expect(fakeClient.editMessage).toHaveBeenCalledWith({
        chatId: -10088,
        message: TG_MSG_ID,
        text: {
          text: 'Alice: 明天见 此消息已删除',
          entities: [{ _: 'messageEntityStrike', offset: 7, length: 3 }],
        },
      })
    })

    it('leaves the companion Rich Header card untouched in a Rich Header + media multi-bubble recall', async () => {
      // Ordered id DESC: media bubble (id=2, tgMsgId=202) first, Rich Header card (id=1, tgMsgId=201) second
      dbMocks.query.message.findMany.mockResolvedValueOnce([
        { id: 2, tgChatId: BigInt(-10088), tgMsgId: BigInt(202), seq: 4300, brief: '[图片]' },
        { id: 1, tgChatId: BigInt(-10088), tgMsgId: BigInt(201), seq: 4300, brief: '[发送了图片]', nick: 'Alice' },
      ])
      fakeClient.getMessages
        .mockResolvedValueOnce([tgMessage({ id: 202, text: '', media: { type: 'photo' } })])
        .mockResolvedValueOnce([tgMessage({ id: 201, text: '[发送了图片]', media: { type: 'webpage' } })])

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '4300', chatId: '12345', chatType: 'group' })

      // Only the media bubble (202) is edited; Rich Header card (201) is untouched and no notice is sent
      expect(fakeClient.editMessage).toHaveBeenCalledTimes(1)
      expect(fakeClient.editMessage).toHaveBeenCalledWith({
        chatId: -10088,
        message: 202,
        text: '🗑️ 对方已撤回',
      })
      expect(fakeChat.sendMessage).not.toHaveBeenCalled()
      // Both DB rows are marked ignoreDelete: true
      expect(updateChain.set).toHaveBeenCalledTimes(2)
    })

    it('skips editMessage and posts notice directly for non-captionable media like sticker and round video', async () => {
      fakeClient.getMessages
        .mockResolvedValueOnce([tgMessage({ id: 301, text: '', media: { type: 'sticker' } })])
        .mockResolvedValueOnce([tgMessage({ id: 302, text: '', media: { type: 'video', isRound: true } })])
      dbMocks.query.message.findFirst
        .mockResolvedValueOnce({ id: 44, tgChatId: BigInt(-10088), tgMsgId: BigInt(301), seq: 4401 })
        .mockResolvedValueOnce({ id: 45, tgChatId: BigInt(-10088), tgMsgId: BigInt(302), seq: 4402 })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '4401', chatId: '-10088', chatType: 'group' })
      await recallHandler?.({ messageId: '4402', chatId: '-10088', chatType: 'group' })

      expect(fakeClient.editMessage).not.toHaveBeenCalled()
      expect(fakeChat.sendMessage).toHaveBeenCalledWith('🗑️ 对方已撤回', { replyTo: 301 })
      expect(fakeChat.sendMessage).toHaveBeenCalledWith('🗑️ 对方已撤回', { replyTo: 302 })
    })

    it('skips editMessage and posts notice when struck text exceeds 4096 chars or media caption exceeds 1024 chars', async () => {
      const longText = 'a'.repeat(4095)
      const longCaption = 'b'.repeat(1020)
      fakeClient.getMessages
        .mockResolvedValueOnce([tgMessage({ id: 303, text: longText })])
        .mockResolvedValueOnce([tgMessage({ id: 304, text: longCaption, media: { type: 'photo' } })])
      dbMocks.query.message.findFirst
        .mockResolvedValueOnce({ id: 46, tgChatId: BigInt(-10088), tgMsgId: BigInt(303), seq: 4501 })
        .mockResolvedValueOnce({ id: 47, tgChatId: BigInt(-10088), tgMsgId: BigInt(304), seq: 4502 })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '4501', chatId: '-10088', chatType: 'group' })
      await recallHandler?.({ messageId: '4502', chatId: '-10088', chatType: 'group' })

      expect(fakeClient.editMessage).not.toHaveBeenCalled()
      expect(fakeChat.sendMessage).toHaveBeenCalledWith('🗑️ 此消息已被撤回', { replyTo: 303 })
      expect(fakeChat.sendMessage).toHaveBeenCalledWith('🗑️ 对方已撤回', { replyTo: 304 })
    })

    it('treats snapshot with isOutgoing: true as own message even when senderId differs from tgBot.me.id', async () => {
      fakeClient.getMessages.mockResolvedValue([
        tgMessage({ text: '频道里自己发的消息', senderId: 999999, isOutgoing: true }),
      ])
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 48,
        tgChatId: BigInt(-10088),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 4600,
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '4600', chatId: '-10088', chatType: 'group' })

      expect(fakeClient.editMessage).toHaveBeenCalledTimes(1)
      expect(fakeChat.sendMessage).not.toHaveBeenCalled()
    })

    it('falls back to direct tgBot transport when tgBot.getChat throws (private DM tgChatId > 0)', async () => {
      fakeTgBot.getChat.mockRejectedValue(new Error('PEER_ID_INVALID'))
      fakeTgBot.getMessages = mock().mockResolvedValue([tgMessage({ id: 401, text: '私聊原文', isOutgoing: true })])
      fakeTgBot.editMessage = mock().mockResolvedValue({ id: 401 })
      fakeTgBot.sendText = mock().mockResolvedValue({ id: 402 })

      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 49,
        tgChatId: BigInt(123456789),
        tgMsgId: BigInt(401),
        seq: 4700,
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '4700', chatId: '123456789', chatType: 'private' })

      expect(fakeTgBot.getMessages).toHaveBeenCalledWith(123456789, 401)
      expect(fakeTgBot.editMessage).toHaveBeenCalledWith({
        chatId: 123456789,
        message: 401,
        text: {
          text: '私聊原文 此消息已删除',
          entities: [{ _: 'messageEntityStrike', offset: 0, length: 4 }],
        },
      })
    })

    it('allows Forum Topic handleTGDelete via forwardPairs.getAll() and retries after transient DB failure', async () => {
      const FORUM_CHAT_ID = BigInt('-100777666555')
      const findByTG = mock(() => undefined)
      const getAll = mock(() => [{ tgChatId: FORUM_CHAT_ID, tgThreadId: 12 }])
      fakeInstance.forwardPairs = { findByTG, getAll }

      dbMocks.query.message.findFirst
        .mockRejectedValueOnce(new Error('transient db timeout'))
        .mockResolvedValueOnce({
          id: 50,
          tgChatId: FORUM_CHAT_ID,
          tgMsgId: BigInt(701),
          seq: 4800,
          ignoreDelete: false,
        })

      await plugin.install(ctx)

      // First attempt hits transient DB error -> key must be removed from handledTgDeletes
      await deleteHandler?.({ channelId: FORUM_CHAT_ID, messageIds: [701] })
      expect(fakeQqClient.recallMessage).not.toHaveBeenCalled()

      // Retry succeeds because handledTgDeletes was not poisoned and getAll() matched FORUM_CHAT_ID
      await deleteHandler?.({ channelId: FORUM_CHAT_ID, messageIds: [701] })
      expect(getAll).toHaveBeenCalled()
      expect(findByTG).not.toHaveBeenCalled()
      expect(fakeQqClient.recallMessage).toHaveBeenCalledWith('4800')
    })

    it('does not redundantly call chat.client.sendText when chat.sendMessage fails', async () => {
      fakeClient.editMessage.mockRejectedValue(new Error('edit failed'))
      fakeChat.sendMessage.mockRejectedValue(new Error('sendMessage failed'))
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 51,
        tgChatId: BigInt(-10088),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 4900,
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '4900', chatId: '-10088', chatType: 'group' })

      expect(fakeChat.sendMessage).toHaveBeenCalledTimes(2)
      expect(fakeClient.sendText).not.toHaveBeenCalled()
    })

    it('ignores handleQQRecall events with invalid chatId or non-numeric messageId', async () => {
      await plugin.install(ctx)
      await recallHandler?.({ messageId: 'not-a-number', chatId: '-10088', chatType: 'group' })
      await recallHandler?.({ messageId: '123', chatId: 'bad-chat-id', chatType: 'group' })

      expect(dbMocks.query.message.findMany).not.toHaveBeenCalled()
      expect(dbMocks.query.message.findFirst).not.toHaveBeenCalled()
    })

    it('prefers object-native client/parent editMessage before chat wrapper to avoid MESSAGE_ID_INVALID', async () => {
      const chatEdit = mock().mockRejectedValue(new Error('400 MESSAGE_ID_INVALID'))
      const parentEdit = mock().mockResolvedValue({ id: TG_MSG_ID })
      fakeChat.editMessage = chatEdit
      fakeChat.parent = { editMessage: parentEdit }
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 52,
        tgChatId: BigInt(-10088),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 4901,
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '4901', chatId: '-10088', chatType: 'group' })

      expect(parentEdit).toHaveBeenCalledTimes(1)
      expect(chatEdit).not.toHaveBeenCalled()
      expect(ctx.logger.warn).not.toHaveBeenCalled()
    })

    it('detects raw webPageEmpty Rich Header and preserves webpage card + invertMedia on edit', async () => {
      const richHeaderUrl = 'https://az.mzdyl.xyz/richHeader/key/123?hash=abc&v=3'
      fakeClient.getMessages.mockResolvedValueOnce([
        tgMessage({
          text: '好了',
          media: null,
          raw: {
            invertMedia: true,
            media: {
              _: 'messageMediaWebPage',
              forceSmallMedia: true,
              forceLargeMedia: false,
              webpage: { _: 'webPageEmpty', url: richHeaderUrl },
            },
          },
        }),
      ])
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 53,
        tgChatId: BigInt(-10088),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 4910,
        qqChatType: 'group',
        nick: '葛冰冰',
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '4910', chatId: '-10088', chatType: 'group' })

      expect(fakeClient.editMessage).toHaveBeenCalledTimes(1)
      expect(fakeClient.editMessage).toHaveBeenCalledWith({
        chatId: -10088,
        message: TG_MSG_ID,
        text: {
          text: '好了 此消息已删除',
          entities: [{ _: 'messageEntityStrike', offset: 0, length: 2 }],
        },
        media: {
          type: 'webpage',
          url: richHeaderUrl,
          size: 'small',
          required: false,
        },
        invertMedia: true,
      })
    })

    it('falls back to plain text with un-struck sender nick when preserving Rich Header fails', async () => {
      const richHeaderUrl = 'https://az.mzdyl.xyz/richHeader/key/123?hash=abc&v=3'
      fakeClient.getMessages.mockResolvedValueOnce([
        tgMessage({
          text: '好了',
          media: null,
          raw: {
            invertMedia: true,
            media: {
              _: 'messageMediaWebPage',
              forceSmallMedia: true,
              forceLargeMedia: false,
              webpage: { _: 'webPageEmpty', url: richHeaderUrl },
            },
          },
        }),
      ])
      fakeClient.editMessage
        .mockRejectedValueOnce(new Error('400 WEBPAGE_CURL_FAILED'))
        .mockResolvedValueOnce({ id: TG_MSG_ID })
      dbMocks.query.message.findFirst.mockResolvedValueOnce({
        id: 54,
        tgChatId: BigInt(-10088),
        tgMsgId: BigInt(TG_MSG_ID),
        seq: 4911,
        qqChatType: 'group',
        nick: '葛冰冰',
      })

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '4911', chatId: '-10088', chatType: 'group' })

      expect(fakeClient.editMessage).toHaveBeenCalledTimes(2)
      expect(fakeClient.editMessage.mock.calls[1][0]).toEqual({
        chatId: -10088,
        message: TG_MSG_ID,
        text: {
          text: '葛冰冰: 好了 此消息已删除',
          entities: [{ _: 'messageEntityStrike', offset: 5, length: 2 }],
        },
      })
    })

    it('adds sender nick for plain group recalls without duplicating headers or prefixing private DMs', async () => {
      dbMocks.query.message.findFirst
        .mockResolvedValueOnce({
          id: 55,
          tgChatId: BigInt(-10088),
          tgMsgId: BigInt(501),
          seq: 4920,
          qqChatType: 'group',
          nick: '葛冰冰',
        })
        .mockResolvedValueOnce({
          id: 56,
          tgChatId: BigInt(-10088),
          tgMsgId: BigInt(502),
          seq: 4921,
          qqChatType: 'group',
          nick: '葛冰冰',
        })
        .mockResolvedValueOnce({
          id: 57,
          tgChatId: BigInt(-10088),
          tgMsgId: BigInt(503),
          seq: 4922,
          qqChatType: 'group',
          nick: '葛冰冰',
        })
        .mockResolvedValueOnce({
          id: 58,
          tgChatId: BigInt(-10089),
          tgMsgId: BigInt(504),
          seq: 4923,
          qqChatType: 'private',
          nick: '槿～辰',
        })

      fakeClient.getMessages
        .mockResolvedValueOnce([tgMessage({ id: 501, text: '好了' })])
        .mockResolvedValueOnce([tgMessage({ id: 502, text: '🔴葛冰冰:\n好了' })])
        .mockResolvedValueOnce([tgMessage({ id: 503, text: '葛冰冰真棒' })])
        .mockResolvedValueOnce([tgMessage({ id: 504, text: '私聊测试' })])

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '4920', chatId: '-10088', chatType: 'group' })
      await recallHandler?.({ messageId: '4921', chatId: '-10088', chatType: 'group' })
      await recallHandler?.({ messageId: '4922', chatId: '-10088', chatType: 'group' })
      await recallHandler?.({ messageId: '4923', chatId: '-10089', chatType: 'private' })

      expect(fakeClient.editMessage.mock.calls[0][0].text).toEqual({
        text: '葛冰冰: 好了 此消息已删除',
        entities: [{ _: 'messageEntityStrike', offset: 5, length: 2 }],
      })
      expect(fakeClient.editMessage.mock.calls[1][0].text).toEqual({
        text: '🔴葛冰冰:\n好了 此消息已删除',
        entities: [{ _: 'messageEntityStrike', offset: 0, length: 9 }],
      })
      expect(fakeClient.editMessage.mock.calls[2][0].text).toEqual({
        text: '葛冰冰: 葛冰冰真棒 此消息已删除',
        entities: [{ _: 'messageEntityStrike', offset: 5, length: 5 }],
      })
      expect(fakeClient.editMessage.mock.calls[3][0].text).toEqual({
        text: '私聊测试 此消息已删除',
        entities: [{ _: 'messageEntityStrike', offset: 0, length: 4 }],
      })
    })

    it('keeps raw webPageEmpty Rich Header bubble untouched while still tombstoning user link or photo companion bubbles', async () => {
      const richHeaderUrl = 'https://az.mzdyl.xyz/richHeader/key/123?hash=abc&v=3'
      // Case 1: Rich Header + photo
      dbMocks.query.message.findMany.mockResolvedValueOnce([
        { id: 60, tgChatId: BigInt(-10088), tgMsgId: BigInt(602), seq: 4930, brief: '[图片]' },
        { id: 59, tgChatId: BigInt(-10088), tgMsgId: BigInt(601), seq: 4930, brief: '[发送了图片]', nick: 'Alice' },
      ])
      fakeClient.getMessages
        .mockResolvedValueOnce([tgMessage({ id: 602, text: '', media: { type: 'photo' } })])
        .mockResolvedValueOnce([tgMessage({
          id: 601,
          text: '[发送了图片]',
          media: null,
          raw: {
            invertMedia: true,
            media: {
              _: 'messageMediaWebPage',
              forceSmallMedia: true,
              webpage: { _: 'webPageEmpty', url: richHeaderUrl },
            },
          },
        })])

      // Case 2: Rich Header + normal user link bubble (must NOT skip the user link bubble)
      dbMocks.query.message.findMany.mockResolvedValueOnce([
        { id: 62, tgChatId: BigInt(-10088), tgMsgId: BigInt(604), seq: 4931, qqChatType: 'group', nick: 'Alice' },
        { id: 61, tgChatId: BigInt(-10088), tgMsgId: BigInt(603), seq: 4931, brief: '[发送了链接]', nick: 'Alice' },
      ])
      fakeClient.getMessages
        .mockResolvedValueOnce([tgMessage({
          id: 604,
          text: '看这个 https://example.com',
          media: { type: 'webpage', url: 'https://example.com', size: 'large' },
        })])
        .mockResolvedValueOnce([tgMessage({
          id: 603,
          text: '[发送了链接]',
          media: null,
          raw: {
            invertMedia: true,
            media: {
              _: 'messageMediaWebPage',
              forceSmallMedia: true,
              webpage: { _: 'webPageEmpty', url: richHeaderUrl },
            },
          },
        })])

      await plugin.install(ctx)
      await recallHandler?.({ messageId: '4930', chatId: '-10088', chatType: 'group' })
      await recallHandler?.({ messageId: '4931', chatId: '-10088', chatType: 'group' })

      expect(fakeClient.editMessage).toHaveBeenCalledTimes(2)
      expect(fakeClient.editMessage.mock.calls[0][0]).toEqual({
        chatId: -10088,
        message: 602,
        text: '🗑️ 对方已撤回',
      })
      expect(fakeClient.editMessage.mock.calls[1][0]).toEqual({
        chatId: -10088,
        message: 604,
        text: {
          text: '看这个 https://example.com 此消息已删除',
          entities: [{ _: 'messageEntityStrike', offset: 0, length: 23 }],
        },
        media: {
          type: 'webpage',
          url: 'https://example.com',
          size: 'large',
          required: false,
        },
        invertMedia: true,
      })
      expect(fakeChat.sendMessage).not.toHaveBeenCalled()
    })
  })
})
