import { beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'

let TelegramMessageHandler: any
let createTgFailureNotice: any

mock.module('@napgram/message-kit', () => ({
  messageConverter: {
    fromTelegram: mock().mockReturnValue({
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content: [{ type: 'text', data: { text: 'hello' } }],
    }),
    // 冒充真实 converter：把 unified content 原样翻成 NapCat 段，
    // 这样节点内容 / 直发内容的断言才有意义。
    toNapCat: mock().mockImplementation(async (msg: any) =>
      (msg?.content ?? []).map((c: any) => ({ type: c.type, data: { ...(c.data ?? {}) } })),
    ),
  },
}))

const logMocks = {
  debug: mock(),
  info: mock(),
  warn: mock(),
  error: mock(),
  trace: mock(),
}

mock.module('../../../../capabilities/logging.js', () => ({
  getLogger: mock(() => logMocks),
}))

const performanceMocks = {
  recordMessage: mock(),
  recordError: mock(),
}

mock.module('../../../../capabilities/observability.js', () => ({
  performanceMonitor: performanceMocks,
}))

const mapperInstance: any = { saveTgToQqMapping: mock().mockResolvedValue(undefined) }

mock.module('../../services/MessageMapper.js', () => ({
  ForwardMapper: mock(function MapperMock() {
    return mapperInstance
  }),
}))

function makeDeps(overrides: Record<string, any> = {}) {
  return {
    qqClient: {
      uin: '88888',
      sendMessage: mock().mockResolvedValue({ success: true, messageId: '900' }),
      sendGroupForwardMsg: mock().mockResolvedValue({ success: true, messageId: '901' }),
      // NapCatAdapter 的 raw 通道：闪照卡片的 prompt 只能从这里带出去
      callApi: mock().mockResolvedValue({ message_id: 902 }),
      ...overrides,
    } as any,
    mediaGroupHandler: { handleMediaGroup: mock().mockResolvedValue(false) },
    replyResolver: { resolveTGReply: mock().mockResolvedValue(undefined) },
    prepareMediaForQQ: mock().mockResolvedValue(undefined),
    renderContent: (content: any) => `rendered:${JSON.stringify(content)}`,
    getNicknameMode: mock(() => '00'),
  }
}

function makePair(overrides: Record<string, any> = {}) {
  return {
    instanceId: 1,
    qqRoomId: '20002',
    tgChatId: '-100400',
    qqChatType: 'group',
    ...overrides,
  }
}

function makeTgMsg(overrides: Record<string, any> = {}) {
  return {
    id: 1001,
    chat: { id: -100400 },
    sender: { id: 100 },
    ...overrides,
  } as any
}

describe('telegramMessageHandler', () => {
  let deps: ReturnType<typeof makeDeps>
  let handler: any

  beforeAll(async () => {
    ;({ TelegramMessageHandler, createTgFailureNotice } = await import('../TelegramMessageHandler.js'))
  })

  beforeEach(() => {
    deps = makeDeps()
    handler = new TelegramMessageHandler(
      deps.qqClient,
      deps.mediaGroupHandler as any,
      deps.replyResolver as any,
      deps.prepareMediaForQQ,
      deps.renderContent,
      deps.getNicknameMode,
    )
    performanceMocks.recordMessage.mockClear()
    performanceMocks.recordError.mockClear()
    mapperInstance.saveTgToQqMapping.mockClear()
    logMocks.warn.mockClear()
  })

  it('skips a TG service message without touching QQ (no empty segment send)', async () => {
    await handler.handleTGMessage(
      makeTgMsg({ isService: true, text: undefined }),
      makePair(),
      {
        id: 'u1',
        platform: 'telegram',
        sender: { id: '100', name: 'TgUser' },
        chat: { id: '-100400', type: 'group' },
        content: [],
      } as any,
    )

    // 改群标题 / 置顶那种 service message：一条都不发，也不进媒体组
    expect(deps.qqClient.sendMessage).not.toHaveBeenCalled()
    expect(deps.mediaGroupHandler.handleMediaGroup).not.toHaveBeenCalled()
    expect(logMocks.debug).toHaveBeenCalledWith(expect.stringContaining('skip service message'))
  })

  it('passes the owning instance to messageConverter.toNapCat (sticker download ctx)', async () => {
    const { messageConverter } = await import('@napgram/message-kit')
    ;(messageConverter.toNapCat as any).mockClear()
    const instance = { id: 42, tgBot: { downloadMedia: mock() } }
    const owned = new TelegramMessageHandler(
      deps.qqClient,
      deps.mediaGroupHandler as any,
      deps.replyResolver as any,
      deps.prepareMediaForQQ,
      deps.renderContent,
      deps.getNicknameMode,
      undefined,
      instance as any,
    )

    await owned.handleTGMessage(makeTgMsg(), makePair())

    const calls = (messageConverter.toNapCat as any).mock.calls
    expect(calls.length).toBeGreaterThan(0)
    // 不传实例时贴纸下载会落到 converter 的全局单例（被别的实例覆盖 → FILE_REFERENCE_EXPIRED）
    expect(calls.at(-1)[1]).toEqual({ instance })
  })

  it('buffers media group messages without normal forwarding', async () => {
    deps.mediaGroupHandler.handleMediaGroup.mockResolvedValue(true)
    await handler.handleTGMessage(makeTgMsg(), makePair())
    expect(deps.qqClient.sendMessage).not.toHaveBeenCalled()
    expect(deps.prepareMediaForQQ).not.toHaveBeenCalled()
  })

  it('keeps a TG @mention as visible text instead of dropping it', async () => {
    // TG 的 mention entity 已经把 `@张三` 从正文里切走了，以前整个 at 段被过滤，
    // 再到末尾用正则剥一遍前缀 —— QQ 侧就只剩「你看」。
    await handler.handleTGMessage(makeTgMsg(), makePair(), {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content: [
        { type: 'at', data: { userId: '777', userName: '张三' } },
        { type: 'text', data: { text: ' 你看' } },
      ],
    } as any)

    const sent = deps.qqClient.sendMessage.mock.calls[0][1]
    const texts = sent.content.filter((seg: any) => seg.type === 'text').map((seg: any) => String(seg.data.text))
    expect(texts.join('')).toContain('@张三')
    expect(texts.join('')).toContain('你看')
  })

  it('sends a real QQ at segment only when the mention carries a QQ uin', async () => {
    await handler.handleTGMessage(makeTgMsg(), makePair(), {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content: [
        { type: 'at', data: { userId: '777', userName: '张三', qq: '123456' } },
        { type: 'text', data: { text: ' 你看' } },
      ],
    } as any)

    const sent = deps.qqClient.sendMessage.mock.calls[0][1]
    const mention = sent.content.find((seg: any) => seg.type === 'at')
    expect(mention?.data.userId).toBe('123456')
  })

  it('does not strip a leading @name from the message body', async () => {
    await handler.handleTGMessage(makeTgMsg(), makePair(), {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content: [{ type: 'text', data: { text: '@张三 你看' } }],
    } as any)

    const sent = deps.qqClient.sendMessage.mock.calls[0][1]
    const texts = sent.content.filter((seg: any) => seg.type === 'text').map((seg: any) => String(seg.data.text))
    expect(texts.join('')).toContain('@张三 你看')
  })

  it('forwards plain text with nickname disabled', async () => {
    await handler.handleTGMessage(makeTgMsg(), makePair())
    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(1)
    const sent = deps.qqClient.sendMessage.mock.calls[0][1]
    expect(sent.platform).toBe('qq')
    expect(sent.chat).toMatchObject({ id: '20002', type: 'group' })
    expect(mapperInstance.saveTgToQqMapping).toHaveBeenCalled()
    expect(performanceMocks.recordMessage).toHaveBeenCalled()
  })

  // 转换后为空 = 内容没覆盖（service message 在入口就返回了，走不到这里）。
  // NapCatAdapter 的空段守卫会跳过发送但返回 success:true —— 如果照样写映射，
  // 撤回 / 编辑就会打到一条根本没发出去的 QQ 消息上。判定放在写映射之前。
  it('skips the message mapping and warns with the original type when the converted message is empty', async () => {
    await handler.handleTGMessage(makeTgMsg({ media: { type: 'poll' } }), makePair(), {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content: [{ type: 'text', data: { text: '' } }],
    } as any)

    // 不写映射：这条 QQ 消息并不存在
    expect(mapperInstance.saveTgToQqMapping).not.toHaveBeenCalled()
    // 但也不当成失败：群里不刷 ❌，仍然记一条「已处理」
    expect(performanceMocks.recordMessage).toHaveBeenCalled()
    expect(performanceMocks.recordError).not.toHaveBeenCalled()

    const warns = logMocks.warn.mock.calls.map((args: any[]) => String(args[0])).join('\n')
    expect(warns).toContain('跳过消息映射')
    expect(warns).toContain('media=poll')
  })

  it('still writes the mapping when the converted message has real content', async () => {
    // 反向对照：正常消息的映射不能被上面的判定顺手吃掉
    await handler.handleTGMessage(makeTgMsg(), makePair())

    expect(mapperInstance.saveTgToQqMapping).toHaveBeenCalled()
  })

  it('prepends a QQ reply segment when the resolver finds the source', async () => {
    deps.replyResolver.resolveTGReply.mockResolvedValue({
      seq: '55',
      rand: 7,
      pktnum: 1,
      time: 123,
      senderUin: '10001',
      qqChatType: 'group',
      qqRoomId: '20002',
    })
    await handler.handleTGMessage(makeTgMsg(), makePair())
    const sent = deps.qqClient.sendMessage.mock.calls[0][1]
    const replySegment = sent.content.find((s: any) => s.type === 'reply')
    expect(replySegment).toBeDefined()
    expect(replySegment.data.id).toBe('55')
    expect(replySegment.data.seq).toBeUndefined()
    expect(replySegment.data.peer.chatType).toBe(2)
  })

  it('maps private pairs to chatType 1 in the reply segment', async () => {
    deps.replyResolver.resolveTGReply.mockResolvedValue({
      seq: '55',
      qqChatType: 'private',
      qqRoomId: '20002',
    })
    await handler.handleTGMessage(makeTgMsg(), makePair({ qqChatType: 'private' }))
    const sent = deps.qqClient.sendMessage.mock.calls[0][1]
    expect(sent.content.find((s: any) => s.type === 'reply').data.peer.chatType).toBe(1)
  })

  it('sends video inline instead of wrapping it in a merged forward', async () => {
    deps.getNicknameMode.mockReturnValue('11')
    await handler.handleTGMessage(makeTgMsg(), makePair(), {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content: [{ type: 'video', data: { file: 'v.mp4' } }],
    } as any)

    // A video is a first-class OneBot segment: mailing it through a merged
    // forward turns it into a "chat history" bubble on the QQ side.
    expect(deps.qqClient.sendGroupForwardMsg).not.toHaveBeenCalled()
    const videoCall = deps.qqClient.sendMessage.mock.calls.find(
      (call: any) => Array.isArray(call[1]?.content) && call[1].content.some((seg: any) => seg.type === 'video'),
    )
    expect(videoCall).toBeTruthy()
  })

  it('uses the file action text for file media', async () => {
    deps.getNicknameMode.mockReturnValue('11')
    await handler.handleTGMessage(makeTgMsg(), makePair(), {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content: [{ type: 'file', data: { file: 'f.pdf' } }],
    } as any)

    expect(String(deps.qqClient.sendMessage.mock.calls[0][1].content[0].data.text)).toContain('发来一个文件')
  })

  it('merges the action header and the image into a single message', async () => {
    deps.getNicknameMode.mockReturnValue('11')
    await handler.handleTGMessage(makeTgMsg(), makePair(), {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content: [{ type: 'image', data: { file: 'i.jpg' } }],
    } as any)

    // 一条消息、两次发送那是老行为：头像/文字头 + 媒体现在是同一条
    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(1)
    const sent = deps.qqClient.sendMessage.mock.calls[0][1]
    expect(String(sent.content[0].data.text)).toContain('发来一张图片')
    expect(sent.content.at(-1)).toEqual({ type: 'image', data: { file: 'i.jpg' } })
  })

  it('merges text + image into one message with the text on top', async () => {
    await handler.handleTGMessage(makeTgMsg(), makePair(), {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content: [
        { type: 'text', data: { text: 'hello' } },
        { type: 'image', data: { file: 'i.jpg' } },
      ],
    } as any)

    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(1)
    const sent = deps.qqClient.sendMessage.mock.calls[0][1]
    // 段顺序：文本在前、媒体在后
    const textIdx = sent.content.findIndex((seg: any) => seg.type === 'text')
    const imageIdx = sent.content.findIndex((seg: any) => seg.type === 'image')
    expect(textIdx).toBe(0)
    expect(imageIdx).toBeGreaterThan(textIdx)
    expect(String(sent.content[textIdx].data.text)).toBe('hello')
    expect(sent.content[imageIdx]).toEqual({ type: 'image', data: { file: 'i.jpg' } })
  })

  it('does not repeat the action text when the message already has real text', async () => {
    deps.getNicknameMode.mockReturnValue('11')
    await handler.handleTGMessage(makeTgMsg(), makePair(), {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content: [
        { type: 'text', data: { text: 'hello' } },
        { type: 'image', data: { file: 'i.jpg' } },
      ],
    } as any)

    const sent = deps.qqClient.sendMessage.mock.calls[0][1]
    const texts = sent.content.filter((seg: any) => seg.type === 'text').map((seg: any) => String(seg.data.text)).join('')
    expect(texts).toContain('hello')
    expect(texts).not.toContain('发来一张图片')
  })

  it('falls back to two sends when QQ rejects the merged text+media message', async () => {
    deps.qqClient.sendMessage
      .mockResolvedValueOnce({ success: false, messageId: '', error: 'MESSAGE_TOO_LONG' })
      .mockResolvedValue({ success: true, messageId: 'ok' })

    await handler.handleTGMessage(makeTgMsg(), makePair(), {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content: [
        { type: 'text', data: { text: 'hello' } },
        { type: 'image', data: { file: 'i.jpg' } },
      ],
    } as any)

    // 合并那条 + 回退的文本气泡 + 回退的媒体气泡
    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(3)
    const [merged, header, media] = deps.qqClient.sendMessage.mock.calls.map((c: any[]) => c[1])
    expect(merged.content.some((seg: any) => seg.type === 'image')).toBe(true)
    expect(String(header.content.at(-1).data.text)).toContain('hello')
    expect(header.content.some((seg: any) => seg.type === 'image')).toBe(false)
    expect(media.content).toEqual([{ type: 'image', data: { file: 'i.jpg' } }])
    expect(logMocks.debug).toHaveBeenCalledWith(expect.stringContaining('falling back to two sends'))
  })

  it('splits audio messages with the voice action text', async () => {
    deps.getNicknameMode.mockReturnValue('11')
    await handler.handleTGMessage(makeTgMsg(), makePair(), {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content: [{ type: 'audio', data: { file: 'a.mp3' } }],
    } as any)

    expect(String(deps.qqClient.sendMessage.mock.calls[0][1].content[0].data.text)).toContain('发来一条语音')
  })

  it('routes private forwards through sendPrivateForwardMessage when available', async () => {
    deps.getNicknameMode.mockReturnValue('11')
    const sendPrivateForwardMessage = mock().mockResolvedValue({ message_id: 77 })
    deps.qqClient.sendPrivateForwardMessage = sendPrivateForwardMessage
    await handler.handleTGMessage(makeTgMsg(), makePair({ qqChatType: 'private' }), {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      // files cannot be sent as a plain segment, so they keep the merged-forward path
      content: [{ type: 'file', data: { file: 'f.bin', filename: 'f.bin' } }],
    } as any)

    expect(sendPrivateForwardMessage).toHaveBeenCalledWith(expect.objectContaining({ user_id: '20002' }))
  })

  it('falls back to sendMessage for private forwards without the private API', async () => {
    deps.getNicknameMode.mockReturnValue('11')
    await handler.handleTGMessage(makeTgMsg(), makePair({ qqChatType: 'private' }), {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content: [{ type: 'video', data: { file: 'v.mp4' } }],
    } as any)

    expect(deps.qqClient.sendGroupForwardMsg).not.toHaveBeenCalled()
    // 昵称头 + 视频合成一条，不再「先发头再发媒体」
    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(1)
    const sent = deps.qqClient.sendMessage.mock.calls[0][1]
    expect(sent.content.at(-1)).toEqual({ type: 'video', data: { file: 'v.mp4' } })
  })

  it('warns on failure receipts', async () => {
    deps.qqClient.sendMessage.mockResolvedValue({ success: false, error: 'boom' })
    await handler.handleTGMessage(makeTgMsg(), makePair())
    expect(performanceMocks.recordMessage).not.toHaveBeenCalled()
  })

  it('skips success bookkeeping when a raw group-forward result lacks a success flag', async () => {
    deps.getNicknameMode.mockReturnValue('11')
    deps.qqClient.sendGroupForwardMsg = mock().mockResolvedValue({ message_id: 42 })
    await handler.handleTGMessage(makeTgMsg(), makePair(), {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content: [{ type: 'file', data: { file: 'f.bin', filename: 'f.bin' } }],
    } as any)

    // the group path returns the raw NapCat receipt; without a success flag
    // neither the success bookkeeping nor the failure warn fires
    expect(performanceMocks.recordMessage).not.toHaveBeenCalled()
    expect(performanceMocks.recordError).not.toHaveBeenCalled()
  })

  it('records the error when the QQ side throws', async () => {
    deps.qqClient.sendMessage.mockRejectedValue(new Error('send boom'))
    await handler.handleTGMessage(makeTgMsg(), makePair())
    expect(performanceMocks.recordError).toHaveBeenCalled()
  })

  // ── 失败回执：文本/图片/视频/文件/贴纸都要让用户看见 ──────────────────────

  function makeHandlerWithLifecycle(markPairDegraded: any) {
    return new TelegramMessageHandler(
      deps.qqClient,
      deps.mediaGroupHandler as any,
      deps.replyResolver as any,
      deps.prepareMediaForQQ,
      deps.renderContent,
      deps.getNicknameMode,
      undefined,
      undefined,
      { markPairDegraded },
    )
  }

  function unifiedWith(content: any[]) {
    return {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content,
    } as any
  }

  /** 第 1 次正文失败，第 2 次（回执）成功，方便断言回执文本。 */
  function failThenSucceed(error: string) {
    deps.qqClient.sendMessage
      .mockResolvedValueOnce({ success: false, messageId: '', error })
      .mockResolvedValue({ success: true, messageId: 'hint-ok' })
  }

  function hintTexts() {
    return deps.qqClient.sendMessage.mock.calls
      .map((call: any[]) => call[1]?.content?.[0]?.data?.text)
      .filter((text: any) => typeof text === 'string' && text.includes('发送失败'))
  }

  it('marks the pair degraded once and warns once for CHANNEL_PRIVATE', async () => {
    const markPairDegraded = mock().mockResolvedValue(true)
    const owned = makeHandlerWithLifecycle(markPairDegraded)
    failThenSucceed('CHANNEL_PRIVATE: the channel is private')

    await owned.handleTGMessage(makeTgMsg({ id: 1 }), makePair({ id: 10 }))
    await owned.handleTGMessage(makeTgMsg({ id: 2 }), makePair({ id: 10 }))

    // 不可重试 → 标记 + 一次告警 + 一条回执（不是 50 条）
    expect(markPairDegraded).toHaveBeenCalledTimes(1)
    expect(markPairDegraded).toHaveBeenCalledWith(
      expect.objectContaining({ id: 10 }),
      'CHANNEL_PRIVATE',
      expect.stringContaining('CHANNEL_PRIVATE'),
    )
    expect(logMocks.warn.mock.calls.filter((call: any[]) => String(call[1]).includes('发送失败'))).toHaveLength(1)
    expect(hintTexts()).toHaveLength(1)
    expect(hintTexts()[0]).toContain('文本发送失败')
    expect(hintTexts()[0]).toContain('CHANNEL_PRIVATE')
    expect(hintTexts()[0]).toContain('降级')
  })

  it('does not mark the pair for retryable errors but still receipts every lost message', async () => {
    const markPairDegraded = mock().mockResolvedValue(true)
    const owned = makeHandlerWithLifecycle(markPairDegraded)
    deps.qqClient.sendMessage.mockResolvedValue({ success: false, messageId: '', error: 'FLOOD_WAIT_30' })

    await owned.handleTGMessage(makeTgMsg({ id: 1 }), makePair({ id: 10 }))
    await owned.handleTGMessage(makeTgMsg({ id: 2 }), makePair({ id: 10 }))

    expect(markPairDegraded).not.toHaveBeenCalled()
    expect(hintTexts()).toHaveLength(2)
    expect(hintTexts()[0]).not.toContain('降级')
  })

  it.each([
    ['image', [{ type: 'image', data: { file: 'a.jpg' } }], '图片发送失败'],
    ['sticker', [{ type: 'image', data: { file: 's.webp', isSticker: true } }], '贴纸发送失败'],
    ['video', [{ type: 'video', data: { file: 'v.mp4' } }], '视频发送失败'],
  ])('receipts a lost %s with its own label', async (_kind, content, expected) => {
    deps.qqClient.sendGroupForwardMsg = mock().mockResolvedValue({ success: false, messageId: '', error: 'media rejected' })
    deps.qqClient.sendMessage.mockResolvedValue({ success: false, messageId: '', error: 'media rejected' })

    await handler.handleTGMessage(makeTgMsg(), makePair(), unifiedWith(content as any[]))

    const texts = hintTexts()
    expect(texts.length).toBeGreaterThan(0)
    expect(texts.some((text: string) => text.includes(expected))).toBe(true)
  })

  it('receipts a file that neither uploads nor merges, naming the file', async () => {
    deps.qqClient.uploadGroupFile = undefined
    deps.qqClient.sendGroupForwardMsg = mock().mockResolvedValue({ success: false, messageId: '', error: 'PEER_ID_INVALID' })
    failThenSucceed('PEER_ID_INVALID')

    await handler.handleTGMessage(makeTgMsg(), makePair(), unifiedWith([{ type: 'file', data: { file: 'f.bin', filename: '报告.pdf' } }]))

    const texts = hintTexts()
    expect(texts.some((text: string) => text.includes('文件发送失败') && text.includes('报告.pdf'))).toBe(true)
  })

  // ── R13（用户要求）: 遮罩图当普通照片发，不做卡片、不加任何标注 ──────────

  function spoilerUnified(content: any[]) {
    return {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content,
    } as any
  }

  it('sends a spoiler photo as a plain photo: no card, no flash marker', async () => {
    await handler.handleTGMessage(
      makeTgMsg(),
      makePair(),
      spoilerUnified([{ type: 'image', data: { file: 'secret.jpg', isSpoiler: true } }]),
    )

    // 不走合并转发卡片（callApi / sendGroupForwardMsg / sendPrivateForwardMessage 全都不该被碰）
    expect(deps.qqClient.callApi).not.toHaveBeenCalled()
    expect(deps.qqClient.sendGroupForwardMsg).not.toHaveBeenCalled()
    expect(deps.qqClient.sendPrivateForwardMessage).toBeUndefined()
    // 一条直发；isSpoiler 已被摘掉（message-kit 见到它才会翻成 OneBot 的 type: 'flash'）
    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(1)
    expect(deps.qqClient.sendMessage.mock.calls[0][1].content).toEqual([
      { type: 'image', data: { file: 'secret.jpg' } },
    ])
  })

  it('sends a spoiler photo with a caption as one plain message, without any annotation', async () => {
    await handler.handleTGMessage(
      makeTgMsg(),
      makePair(),
      spoilerUnified([
        { type: 'text', data: { text: 'caption' } },
        { type: 'image', data: { file: 'secret.jpg', isSpoiler: true } },
      ]),
    )

    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(1)
    const sent = deps.qqClient.sendMessage.mock.calls[0][1]
    const texts = sent.content
      .filter((seg: any) => seg.type === 'text')
      .map((seg: any) => String(seg.data.text))
      .join('')
    expect(texts).toBe('caption')
    expect(texts).not.toMatch(/Spoiler|遮罩|闪照/i)
    expect(sent.content.at(-1)).toEqual({ type: 'image', data: { file: 'secret.jpg' } })
  })

  it('sends a spoiler video as a plain video', async () => {
    await handler.handleTGMessage(
      makeTgMsg(),
      makePair(),
      spoilerUnified([{ type: 'video', data: { file: 'secret.mp4', isSpoiler: true } }]),
    )

    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(1)
    expect(deps.qqClient.sendMessage.mock.calls[0][1].content).toEqual([
      { type: 'video', data: { file: 'secret.mp4' } },
    ])
  })

  it('prepends the QQ_HEADER_IMAGE png instead of a second text bubble', async () => {
    deps.getNicknameMode.mockReturnValue('11')
    const headerPng = new Uint8Array([7, 7, 7])
    ;(handler as any).qqHeaderImage = { render: mock(async () => headerPng) }

    await handler.handleTGMessage(
      makeTgMsg(),
      makePair({ flags: 524288 }),
      spoilerUnified([{ type: 'image', data: { file: 'photo.jpg' } }]),
    )

    // 头像头 + 图片在**同一条**消息里，不再先发「名字：发来一张图片」文本气泡
    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(1)
    const sent = deps.qqClient.sendMessage.mock.calls[0][1]
    expect(sent.content).toEqual([
      { type: 'image', data: { file: headerPng, mimeType: 'image/png' } },
      { type: 'image', data: { file: 'photo.jpg' } },
    ])
    expect(sent.content.some((seg: any) => seg.type === 'text')).toBe(false)
  })

  it('falls back to the text header when the header image cannot be rendered', async () => {
    deps.getNicknameMode.mockReturnValue('11')
    ;(handler as any).qqHeaderImage = { render: mock(async () => undefined) }

    await handler.handleTGMessage(
      makeTgMsg(),
      makePair({ flags: 524288 }),
      spoilerUnified([{ type: 'image', data: { file: 'photo.jpg' } }]),
    )

    // 图头渲染失败就退回文字头，但仍然是一条消息
    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(1)
    expect(String(deps.qqClient.sendMessage.mock.calls[0][1].content[0].data.text)).toContain('发来一张图片')
  })

  it('leaves plain images on the direct path', async () => {
    await handler.handleTGMessage(
      makeTgMsg(),
      makePair(),
      spoilerUnified([{ type: 'image', data: { file: 'photo.jpg' } }]),
    )

    expect(deps.qqClient.callApi).not.toHaveBeenCalled()
    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(1)
    expect(deps.qqClient.sendMessage.mock.calls[0][1].content).toEqual([
      { type: 'image', data: { file: 'photo.jpg' } },
    ])
  })
  // ── 回执按方向选出口：TG→QQ 失败要回到 TG，不能发进他没看的 QQ 群 ────────────

  function makeHandlerWithOutlet(outlet: any) {
    return new TelegramMessageHandler(
      deps.qqClient,
      deps.mediaGroupHandler as any,
      deps.replyResolver as any,
      deps.prepareMediaForQQ,
      deps.renderContent,
      deps.getNicknameMode,
      undefined,
      undefined,
      undefined,
      outlet,
    )
  }

  /** 真实的 TG 出口 + 一个记录调用的假 tgBot。 */
  function makeOutlet(options: { windowMs?: number } = {}) {
    const tgBot = { sendMessage: mock().mockResolvedValue({ id: 7001 }) }
    return { tgBot, outlet: createTgFailureNotice(tgBot as any, options) }
  }

  it('replies the TG message when the QQ send fails, and posts no QQ receipt', async () => {
    const { tgBot, outlet } = makeOutlet()
    const owned = makeHandlerWithOutlet(outlet)
    deps.qqClient.sendMessage.mockResolvedValue({ success: false, messageId: '', error: 'CHANNEL_PRIVATE: the channel is private' })

    await owned.handleTGMessage(makeTgMsg({ id: 1001 }), makePair())

    // 出口在 TG：reply 那条原消息
    expect(tgBot.sendMessage).toHaveBeenCalledTimes(1)
    const [chatId, text, params] = tgBot.sendMessage.mock.calls[0]
    expect(String(chatId)).toBe('-100400')
    expect(String(text)).toContain('发送到 QQ 失败')
    expect(String(text)).toContain('CHANNEL_PRIVATE')
    expect(params).toMatchObject({ replyTo: 1001 })
    // 正文那一次失败之外，QQ 侧**没有**第二条回执
    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(1)
    expect(hintTexts()).toHaveLength(0)
  })

  it('keeps the QQ receipt for the QQ→TG direction', async () => {
    const { tgBot, outlet } = makeOutlet()
    const owned = makeHandlerWithOutlet(outlet)
    deps.qqClient.sendMessage.mockResolvedValue({ success: true, messageId: 'hint-ok' })

    await (owned as any).notifyFailure(
      makePair(),
      'text',
      { unified: unifiedWith([{ type: 'text', data: { text: 'hi' } }]), error: 'CHANNEL_PRIVATE', tgId: 1001 },
      'qq2tg',
    )

    // QQ→TG 失败仍然回执 QQ，而且绝不往 TG 发
    expect(tgBot.sendMessage).not.toHaveBeenCalled()
    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(1)
    const receipt = deps.qqClient.sendMessage.mock.calls[0][1]
    expect(String(receipt.content[0].data.text)).toContain('文本发送失败')
    expect(String(receipt.content[0].data.text)).toContain('CHANNEL_PRIVATE')
  })

  it('hints at most once per TG chat inside the 5-minute window', async () => {
    const { tgBot, outlet } = makeOutlet()
    const owned = makeHandlerWithOutlet(outlet)
    // 可重试错误：每次失败都会走到回执，靠出口的会话窗口去重
    deps.qqClient.sendMessage.mockResolvedValue({ success: false, messageId: '', error: 'FLOOD_WAIT_30' })

    await owned.handleTGMessage(makeTgMsg({ id: 1 }), makePair())
    await owned.handleTGMessage(makeTgMsg({ id: 2 }), makePair())

    expect(tgBot.sendMessage).toHaveBeenCalledTimes(1)
    // 被节流的第二次也不该甩到 QQ 去
    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(2)
    expect(hintTexts()).toHaveLength(0)
  })

  it('falls back to the QQ receipt when the TG outlet cannot deliver', async () => {
    const tgBot = { sendMessage: mock().mockRejectedValue(new Error('CHAT_WRITE_FORBIDDEN')) }
    const owned = makeHandlerWithOutlet(createTgFailureNotice(tgBot as any))
    failThenSucceed('CHANNEL_PRIVATE: the channel is private')

    await owned.handleTGMessage(makeTgMsg({ id: 1001 }), makePair())

    expect(tgBot.sendMessage).toHaveBeenCalledTimes(1)
    // TG 发不出去时退回 QQ 回执：宁可提示错人，也不能静默
    expect(hintTexts().length).toBeGreaterThan(0)
    expect(hintTexts()[0]).toContain('文本发送失败')
  })
})

describe('classifySendFailure / describeSendFailure', () => {
  let mod: any

  beforeAll(async () => {
    mod = await import('../TelegramMessageHandler.js')
  })

  it('treats TEXT_TOO_LONG as a length problem, not a permission problem', () => {
    // 超长重发也不会成功，但它跟配对权限无关：绝不能把配对标成 degraded
    expect(mod.classifySendFailure(new Error('400: TEXT_TOO_LONG'))).toBeNull()
    expect(mod.classifySendFailure({ text: 'MESSAGE_TOO_LONG' })).toBeNull()
  })

  it('names the real reason in the receipt copy', () => {
    expect(mod.describeSendFailure({ text: 'MESSAGE_TOO_LONG' })).toContain('消息过长')
    expect(mod.describeSendFailure(new Error('CHANNEL_PRIVATE'))).toBe('CHANNEL_PRIVATE')
  })

  it('still catches the non-retryable codes', () => {
    expect(mod.classifySendFailure(new Error('CHAT_WRITE_FORBIDDEN'))).toBe('CHAT_WRITE_FORBIDDEN')
    expect(mod.classifySendFailure(new Error('429: FLOOD_WAIT_5'))).toBeNull()
  })
})

/**
 * TG 群升级成超级群：`chat_migrate_to` 的服务消息是**唯一**能救回断联配对的信号。
 * 这里只测识别（纯函数），配对更新在 `ForwardPairChatType.test.ts` 里测。
 */
describe('extractChatMigration', () => {
  let mod: any

  beforeAll(async () => {
    mod = await import('../TelegramMessageHandler.js')
  })

  function serviceMessage(over: Record<string, any> = {}) {
    return {
      id: 42,
      isService: true,
      chat: { id: -123456 },
      action: { type: 'chat_migrate_to', id: 999000111 },
      ...over,
    }
  }

  it('认 chat_migrate_to，并把原始 channel_id 补成 -100 标记 id', () => {
    expect(mod.extractChatMigration(serviceMessage())).toEqual({
      fromChatId: -123456n,
      toChatId: -1000999000111n,
    })
  })

  it('mtcute 已经给标记 id 时原样使用（不再补前缀）', () => {
    expect(mod.extractChatMigration(serviceMessage({ action: { type: 'chat_migrate_to', id: -1001234567890 } })))
      .toEqual({ fromChatId: -123456n, toChatId: -1001234567890n })
  })

  it('chat_migrate_from 不是迁移信号：它的 id 是旧群，拿它当新群会指错', () => {
    expect(mod.extractChatMigration(serviceMessage({ action: { type: 'channel_migrate_from', id: -1001234567890, title: 'g' } })))
      .toBeUndefined()
  })

  it('非服务消息 / 无 action / 新旧同一个 id 都不认', () => {
    expect(mod.extractChatMigration({ id: 1, chat: { id: -123456 }, action: { type: 'chat_migrate_to', id: 5 } })).toBeUndefined()
    expect(mod.extractChatMigration(serviceMessage({ action: undefined }))).toBeUndefined()
    expect(mod.extractChatMigration(serviceMessage({ chat: { id: -1000999000111 }, action: { type: 'chat_migrate_to', id: 999000111 } }))).toBeUndefined()
    expect(mod.extractChatMigration(null)).toBeUndefined()
  })

  it('normalizeMigratedChatId 对垃圾输入返回 undefined（不抛）', () => {
    expect(mod.normalizeMigratedChatId(undefined)).toBeUndefined()
    expect(mod.normalizeMigratedChatId('abc')).toBeUndefined()
    expect(mod.normalizeMigratedChatId(-1001234567890)).toBe(-1001234567890n)
  })
})

describe('TelegramMessageHandler — reply realSeq fallback & multi-receipt mapping', () => {
  let TelegramMessageHandler: any

  beforeAll(async () => {
    ;({ TelegramMessageHandler } = await import('../TelegramMessageHandler.js'))
  })

  beforeEach(() => {
    mapperInstance.saveTgToQqMapping.mockClear()
  })

  it('falls back to seq: String(realSeq) on group reply when getMessage returns null', async () => {
    const deps = makeDeps({
      getMessage: mock().mockResolvedValue(null),
    })
    deps.replyResolver.resolveTGReply = mock().mockResolvedValue({
      seq: 123,
      realSeq: 9001,
      qqRoomId: 20002n,
      qqChatType: 'group',
      senderUin: '33333',
      time: 1000,
    })
    const handler = new TelegramMessageHandler(
      deps.qqClient,
      deps.mediaGroupHandler as any,
      deps.replyResolver as any,
      deps.prepareMediaForQQ,
      deps.renderContent,
      deps.getNicknameMode,
    )

    await handler.handleTGMessage(makeTgMsg({ id: 2001 }), makePair())

    const sentMsg = deps.qqClient.sendMessage.mock.calls[0][1]
    const replySeg = sentMsg.content.find((s: any) => s.type === 'reply')
    expect(replySeg).toBeDefined()
    expect(replySeg.data.seq).toBe('9001')
    expect(replySeg.data.id).toBeUndefined()
  })

  it('preserves >53-bit realSeq string verbatim in reply fallback without Number precision loss', async () => {
    const deps = makeDeps({
      getMessage: mock().mockResolvedValue(null),
    })
    deps.replyResolver.resolveTGReply = mock().mockResolvedValue({
      seq: 123,
      realSeq: '9007199254740993',
      qqRoomId: 20002n,
      qqChatType: 'group',
      senderUin: '33333',
      time: 1000,
    })
    const handler = new TelegramMessageHandler(
      deps.qqClient,
      deps.mediaGroupHandler as any,
      deps.replyResolver as any,
      deps.prepareMediaForQQ,
      deps.renderContent,
      deps.getNicknameMode,
    )

    await handler.handleTGMessage(makeTgMsg({ id: 2099 }), makePair())

    const sentMsg = deps.qqClient.sendMessage.mock.calls[0][1]
    const replySeg = sentMsg.content.find((s: any) => s.type === 'reply')
    expect(replySeg?.data?.seq).toBe('9007199254740993')
  })

  it('prepends text quote fallback on private reply when getMessage throws, and skips empty header text segment', async () => {
    const deps = makeDeps({
      getMessage: mock().mockRejectedValue(new Error('expired')),
    })
    deps.replyResolver.resolveTGReply = mock().mockResolvedValue({
      seq: 456,
      realSeq: 9002,
      qqRoomId: 55555n,
      qqChatType: 'private',
      senderUin: '55555',
      nick: 'Friend',
      brief: 'Original note',
    })
    const handler = new TelegramMessageHandler(
      deps.qqClient,
      deps.mediaGroupHandler as any,
      deps.replyResolver as any,
      deps.prepareMediaForQQ,
      deps.renderContent,
      deps.getNicknameMode,
    )

    await handler.handleTGMessage(
      makeTgMsg({ id: 2002 }),
      makePair({ qqChatType: 'private', qqRoomId: '55555' }),
      {
        id: 'u-priv',
        platform: 'telegram',
        sender: { id: '100', name: 'TgUser' },
        chat: { id: '-100400', type: 'group' },
        content: [{ type: 'text', data: { text: 'reply text' } }],
      } as any,
    )

    const sentMsg = deps.qqClient.sendMessage.mock.calls[0][1]
    expect(sentMsg.content.some((s: any) => s.type === 'reply')).toBe(false)
    expect(sentMsg.content.some((s: any) => s.type === 'text' && s.data?.text === '')).toBe(false)
    expect(sentMsg.content[0]).toEqual({ type: 'text', data: { text: '(回复 Friend：Original note)\n' } })
  })

  it('saves mapping for headerReceipt when merged text+media splits into two sends', async () => {
    const deps = makeDeps({
      sendMessage: mock()
        .mockResolvedValueOnce({ success: false, messageId: '', error: 'segment_rejected' })
        .mockResolvedValueOnce({ success: true, messageId: '8801' })
        .mockResolvedValueOnce({ success: true, messageId: '8802' }),
    })
    const handler = new TelegramMessageHandler(
      deps.qqClient,
      deps.mediaGroupHandler as any,
      deps.replyResolver as any,
      deps.prepareMediaForQQ,
      deps.renderContent,
      deps.getNicknameMode,
    )

    await handler.handleTGMessage(
      makeTgMsg({ id: 2003 }),
      makePair(),
      {
        id: 'u-split',
        platform: 'telegram',
        sender: { id: '100', name: 'TgUser' },
        chat: { id: '-100400', type: 'group' },
        content: [
          { type: 'text', data: { text: 'caption' } },
          { type: 'image', data: { file: '/tmp/a.png' } },
        ],
      } as any,
    )

    expect(mapperInstance.saveTgToQqMapping).toHaveBeenCalledTimes(2)
    expect(mapperInstance.saveTgToQqMapping.mock.calls.map((c: any[]) => c[2]?.messageId)).toEqual(['8801', '8802'])
  })
})
