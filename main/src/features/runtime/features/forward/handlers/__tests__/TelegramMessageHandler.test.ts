import { beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'

let TelegramMessageHandler: any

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
    ;({ TelegramMessageHandler } = await import('../TelegramMessageHandler.js'))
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

  it('forwards plain text with nickname disabled', async () => {
    await handler.handleTGMessage(makeTgMsg(), makePair())
    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(1)
    const sent = deps.qqClient.sendMessage.mock.calls[0][1]
    expect(sent.platform).toBe('qq')
    expect(sent.chat).toMatchObject({ id: '20002', type: 'group' })
    expect(mapperInstance.saveTgToQqMapping).toHaveBeenCalled()
    expect(performanceMocks.recordMessage).toHaveBeenCalled()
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

  it('splits image messages into header and media sends', async () => {
    deps.getNicknameMode.mockReturnValue('11')
    await handler.handleTGMessage(makeTgMsg(), makePair(), {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content: [{ type: 'image', data: { file: 'i.jpg' } }],
    } as any)

    const firstCall = deps.qqClient.sendMessage.mock.calls[0][1]
    expect(String(firstCall.content[0].data.text)).toContain('发来一张图片')
    const mediaCall = deps.qqClient.sendMessage.mock.calls.at(-1)[1]
    expect(mediaCall.content).toEqual([{ type: 'image', data: { file: 'i.jpg' } }])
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
    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(2) // hint + fallback message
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

  // ── R12: TG 遮罩图 → QQ「闪照」卡片 ──────────────────────────────────────

  function spoilerUnified(content: any[]) {
    return {
      id: 'u1',
      platform: 'telegram',
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100400', type: 'group' },
      content,
    } as any
  }

  it('sends a spoiler image as a merged-forward card with the Q2TG prompt', async () => {
    await handler.handleTGMessage(
      makeTgMsg(),
      makePair(),
      spoilerUnified([{ type: 'image', data: { file: 'secret.jpg', isSpoiler: true } }]),
    )

    // NapCat 没有出站闪照，只有 send_*_forward_msg 的顶层 prompt 能做出「点击查看」卡片
    expect(deps.qqClient.callApi).toHaveBeenCalledTimes(1)
    const [method, params] = deps.qqClient.callApi.mock.calls[0]
    expect(method).toBe('send_group_forward_msg')
    expect(params.group_id).toBe('20002')
    expect(params.prompt).toBe('[Spoiler 图片]')
    expect(params.messages).toHaveLength(1)
    expect(params.messages[0]).toMatchObject({ type: 'node', data: { uin: '88888', name: 'Anonymous' } })
    expect(params.messages[0].data.content).toEqual([
      { type: 'image', data: { file: 'secret.jpg', isSpoiler: true } },
    ])
    // 纯遮罩图消息不再重复直发一张普通图片
    expect(deps.qqClient.sendMessage).not.toHaveBeenCalled()
    expect(deps.qqClient.sendGroupForwardMsg).not.toHaveBeenCalled()
  })

  it('falls back to the plain merged forward when the raw forward API is missing', async () => {
    delete deps.qqClient.callApi
    await handler.handleTGMessage(
      makeTgMsg(),
      makePair(),
      spoilerUnified([{ type: 'image', data: { file: 'secret.jpg', isSpoiler: true } }]),
    )

    // prompt 丢了，但卡片（节点）还在，图不会丢
    expect(deps.qqClient.sendGroupForwardMsg).toHaveBeenCalledTimes(1)
    const nodes = deps.qqClient.sendGroupForwardMsg.mock.calls[0][1]
    expect(nodes[0].data.content[0]).toMatchObject({ type: 'image' })
    expect(deps.qqClient.sendMessage).not.toHaveBeenCalled()
  })

  it('carries the prompt through sendPrivateForwardMessage for private chats', async () => {
    delete deps.qqClient.callApi
    const sendPrivateForwardMessage = mock().mockResolvedValue({ message_id: 77 })
    deps.qqClient.sendPrivateForwardMessage = sendPrivateForwardMessage

    await handler.handleTGMessage(
      makeTgMsg(),
      makePair({ qqChatType: 'private' }),
      spoilerUnified([{ type: 'image', data: { file: 'secret.jpg', isSpoiler: true } }]),
    )

    expect(sendPrivateForwardMessage).toHaveBeenCalledWith(expect.objectContaining({
      user_id: '20002',
      prompt: '[Spoiler 图片]',
      summary: '点击查看闪照',
    }))
  })

  it('degrades a broken spoiler card to a plain image instead of dropping it', async () => {
    deps.qqClient.callApi.mockRejectedValue(new Error('card boom'))
    deps.qqClient.sendGroupForwardMsg.mockRejectedValue(new Error('forward boom'))

    await handler.handleTGMessage(
      makeTgMsg(),
      makePair(),
      spoilerUnified([{ type: 'image', data: { file: 'secret.jpg', isSpoiler: true } }]),
    )

    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(1)
    expect(deps.qqClient.sendMessage.mock.calls[0][1].content).toEqual([
      { type: 'image', data: { file: 'secret.jpg', isSpoiler: true } },
    ])
    expect(logMocks.warn).toHaveBeenCalled()
    expect(
      logMocks.warn.mock.calls.some((call: any[]) => String(call[0]).includes('spoiler')),
    ).toBe(true)
  })

  it('splits a mixed message: spoiler image into the card, the rest stays inline', async () => {
    await handler.handleTGMessage(
      makeTgMsg(),
      makePair(),
      spoilerUnified([
        { type: 'text', data: { text: 'caption' } },
        { type: 'image', data: { file: 'secret.jpg', isSpoiler: true } },
      ]),
    )

    const [method, params] = deps.qqClient.callApi.mock.calls[0]
    expect(method).toBe('send_group_forward_msg')
    expect(params.messages[0].data.content).toEqual([
      { type: 'image', data: { file: 'secret.jpg', isSpoiler: true } },
    ])
    // 文本仍走原来的直发路径，且遮罩图没有被重复发出
    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(1)
    const sent = deps.qqClient.sendMessage.mock.calls[0][1]
    expect(sent.content.some((seg: any) => seg.data?.text === 'caption')).toBe(true)
    expect(sent.content.some((seg: any) => seg.type === 'image')).toBe(false)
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

    expect(deps.qqClient.sendMessage).toHaveBeenCalledTimes(2)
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
})
