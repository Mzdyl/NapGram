/**
 * TG→QQ「断线排队」回归（WebSocket 抖动期间的消息不能直接失败）。
 *
 * 线上现象（2026-12-01 12:15）：
 * ```
 * 12:15:23  连接关闭 (code: 1006) → 第 2 次重连失败
 * 12:15:24  ❌ 发送到 QQ 失败：文本（连接未建立，请先调用 connect() (code: -1)）
 * 12:15:38  第 4 次重连成功 → catch-up 只补进站消息
 * ```
 * 断线那 15 秒里**出站**的 TG→QQ 消息直接被扔掉。这里钉死新的语义：
 *   ① 连接未就绪 → 进队列、不抛错、不给用户失败回执；
 *   ② 重连（`flushReconnectQueue`）→ 按原顺序重发；
 *   ③ 队列超上限 → 丢最旧 + warn；
 *   ④ 排队超时 → 丢弃 + 通知「QQ 连接中断，消息未送达」；
 *   ⑤ 非连接错误（被禁言）→ 立即失败通知，绝不入队。
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test'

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

mock.module('../../../../capabilities/observability.js', () => ({
  performanceMonitor: { recordMessage: mock(), recordError: mock() },
}))

mock.module('../../services/MessageMapper.js', () => ({
  ForwardMapper: mock(function MapperMock() {
    return { saveTgToQqMapping: mock().mockResolvedValue(undefined) }
  }),
}))

/** 日志是 `(fields, message)` 两段式，断言时拼起来看。 */
const logTexts = (spy: any) => spy.mock.calls.map((call: any[]) => call.map(String).join(' '))

function makeTgMsg(id: number, text: string) {
  return {
    id,
    chat: { id: -100400 },
    sender: { id: 100 },
    text,
  } as any
}

function makeUnified(id: string, text: string) {
  return {
    id,
    platform: 'telegram',
    sender: { id: '100', name: 'TgUser' },
    chat: { id: '-100400', type: 'group' },
    content: [{ type: 'text', data: { text } }],
  } as any
}

function makePair() {
  return { id: 7, instanceId: 1, qqRoomId: '20002', tgChatId: '-100400', qqChatType: 'group' }
}

/** 从 `sendMessage(chatId, msg)` 的调用里取出正文（跳过昵称头那个空 text 段）。 */
function sentTexts(sendMessage: any) {
  return sendMessage.mock.calls
    .map((call: any[]) => (call[1]?.content ?? [])
      .filter((segment: any) => segment?.type === 'text' && String(segment?.data?.text ?? '').trim() !== '')
      .map((segment: any) => segment.data.text)
      .join(''))
}

describe('tg -> qq 断线排队', () => {
  let deps: any
  let handler: any
  let failureNotice: any
  let connected: boolean

  beforeEach(async () => {
    ;({ TelegramMessageHandler } = await import('../TelegramMessageHandler.js'))

    connected = false
    failureNotice = mock().mockResolvedValue('sent')
    deps = {
      qqClient: {
        uin: '88888',
        isConnected: () => connected,
        sendMessage: mock().mockResolvedValue({ success: true, messageId: '900' }),
        sendGroupForwardMsg: mock().mockResolvedValue({ success: true, messageId: '901' }),
        callApi: mock().mockResolvedValue({ message_id: 902 }),
      },
      mediaGroupHandler: { handleMediaGroup: mock().mockResolvedValue(false) },
      replyResolver: { resolveTGReply: mock().mockResolvedValue(undefined) },
      prepareMediaForQQ: mock().mockResolvedValue(undefined),
      renderContent: () => 'rendered',
      getNicknameMode: () => '00',
    }
    logMocks.debug.mockClear()
    logMocks.info.mockClear()
    logMocks.warn.mockClear()
    logMocks.error.mockClear()
  })

  function build(options: any = {}) {
    return new TelegramMessageHandler(
      deps.qqClient,
      deps.mediaGroupHandler,
      deps.replyResolver,
      deps.prepareMediaForQQ,
      deps.renderContent,
      deps.getNicknameMode,
      undefined,
      undefined,
      undefined,
      failureNotice,
      options,
    )
  }

  it('① 连接未就绪时发送：进队列、不发送、不抛错、不发失败回执', async () => {
    handler = build()

    await handler.handleTGMessage(makeTgMsg(1, 'hi'), makePair(), makeUnified('u1', 'hi'))

    expect(deps.qqClient.sendMessage).not.toHaveBeenCalled()
    expect(handler.reconnectQueueSize).toBe(1)
    expect(failureNotice).not.toHaveBeenCalled()
    expect(logTexts(logMocks.info).some(text => text.includes('QQ 连接未就绪，消息已排队 (queue=1)'))).toBe(true)
  })

  it('② 重连成功后按原顺序重发', async () => {
    handler = build()

    await handler.handleTGMessage(makeTgMsg(1, 'first'), makePair(), makeUnified('u1', 'first'))
    await handler.handleTGMessage(makeTgMsg(2, 'second'), makePair(), makeUnified('u2', 'second'))
    expect(handler.reconnectQueueSize).toBe(2)
    expect(deps.qqClient.sendMessage).not.toHaveBeenCalled()

    connected = true
    expect(await handler.flushReconnectQueue()).toBe(2)

    expect(sentTexts(deps.qqClient.sendMessage)).toEqual(['first', 'second'])
    expect(handler.reconnectQueueSize).toBe(0)
    expect(logTexts(logMocks.info).some(text => text.includes('[Forward] 重连后重发 2 条'))).toBe(true)
    // 重发成功就是成功：不能反过来再给用户一条失败回执
    expect(failureNotice).not.toHaveBeenCalled()
  })

  it('③ 队列超上限：丢最旧的一条并 warn（用户也能看到哪条被丢了）', async () => {
    handler = build({ maxSize: 2 })

    for (const [index, text] of ['a', 'b', 'c'].entries())
      await handler.handleTGMessage(makeTgMsg(index + 1, text), makePair(), makeUnified(`u${index}`, text))

    expect(handler.reconnectQueueSize).toBe(2)
    expect(logTexts(logMocks.warn).some(text => text.includes('QQ 发送队列已满，丢弃最旧的一条'))).toBe(true)
    expect(failureNotice).toHaveBeenCalledTimes(1)
    expect(String(failureNotice.mock.calls[0]?.[0]?.text)).toContain('最旧的一条已丢弃')

    connected = true
    await handler.flushReconnectQueue()
    expect(sentTexts(deps.qqClient.sendMessage)).toEqual(['b', 'c'])
  })

  it('④ 排队超过超时上限：丢弃并通知「QQ 连接中断，消息未送达」', async () => {
    handler = build({ timeoutMs: 20 })

    await handler.handleTGMessage(makeTgMsg(1, 'hi'), makePair(), makeUnified('u1', 'hi'))
    expect(handler.reconnectQueueSize).toBe(1)

    await new Promise(resolve => setTimeout(resolve, 60))

    expect(handler.reconnectQueueSize).toBe(0)
    expect(deps.qqClient.sendMessage).not.toHaveBeenCalled()
    expect(failureNotice).toHaveBeenCalledTimes(1)
    const notice = failureNotice.mock.calls[0]?.[0]
    expect(String(notice?.text)).toContain('QQ 连接中断，消息未送达')
    expect(notice?.chatId).toBe('-100400')
    expect(notice?.messageId).toBe(1)
  })

  it('⑤ 非连接错误（被禁言）：立即失败通知，不进队列', async () => {
    connected = true
    deps.qqClient.sendMessage = mock().mockResolvedValue({ success: false, messageId: '', error: '你已被禁言，无法发言' })
    handler = build()

    await handler.handleTGMessage(makeTgMsg(1, 'hi'), makePair(), makeUnified('u1', 'hi'))

    expect(handler.reconnectQueueSize).toBe(0)
    expect(failureNotice).toHaveBeenCalledTimes(1)
    const notice = failureNotice.mock.calls[0]?.[0]
    expect(String(notice?.text)).toContain('你已被禁言')
    expect(String(notice?.text)).not.toContain('QQ 连接中断')
  })

  it('竞态：检查时还连着，发送时已经断了（NapCat 回执带 code: -1）→ 仍然排队', async () => {
    connected = true
    deps.qqClient.sendMessage = mock().mockResolvedValue({
      success: false,
      messageId: '',
      error: '连接已关闭: 连接未建立，请先调用 connect() (code: -1)',
    })
    handler = build()

    await handler.handleTGMessage(makeTgMsg(1, 'hi'), makePair(), makeUnified('u1', 'hi'))

    expect(handler.reconnectQueueSize).toBe(1)
    expect(failureNotice).not.toHaveBeenCalled()
  })

  it('连接类错误真的没救回来时，回执文案和「被禁言」区分开', async () => {
    // 部分已送达（这里用「发了一半」不可能构造，直接验文案出口）
    expect((await import('../TelegramMessageHandler.js')).describeSendFailure(
      '连接已关闭: 连接未建立，请先调用 connect() (code: -1)',
    )).toBe('QQ 连接中断（可重试，重连后会自动补发）')
    expect((await import('../TelegramMessageHandler.js')).describeSendFailure('你已被禁言'))
      .toBeNull()
  })
})
