/**
 * 相册（Telegram Media Group）的「断线排队」回归。
 *
 * 单条消息已经在 `TelegramMessageHandler` 里接上 `QQReconnectSendQueue`，但相册这条路
 * 没接：断线那一秒冲出来的相册仍然直接 `sendMessage` → NapCat 抛
 * `连接未建立，请先调用 connect() (code: -1)` → 用户收到「❌ 发送到 QQ 失败：相册（…）」，
 * 整组照片永久丢失。这里钉死补齐后的语义：
 *   ① 连接未就绪 → **整组**入队（与单条消息**同一个队列实例**），不发、不给失败回执；
 *   ② 重连（`flushReconnectQueue`）→ 整组重新走一遍 `deliverMediaGroup`，一条气泡发出去；
 *   ③ 部分已送达（逐条单发时第 1 张已经成功）→ **不入队**，只给失败回执（不重复发）；
 *   ④ 排队超时 → 丢弃并通知「QQ 连接中断，消息未送达：相册（已排队 2 分钟仍未重连成功）」；
 *   ⑤ 竞态（检查时还连着、发送时已经断了）→ 回执带 `code: -1` 时仍然整组入队。
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'

let MediaGroupHandler: any
let TelegramMessageHandler: any

mock.module('@napgram/message-kit', () => ({
  messageConverter: {
    fromTelegram: mock((msg: any) => ({
      id: String(msg?.id ?? ''),
      platform: 'telegram',
      sender: { id: String(msg?.sender?.id ?? '100'), name: 'TgUser' },
      chat: { id: String(msg?.chat?.id ?? '-100400'), type: 'group' },
      // `__content` 让每条测试自己决定转换出什么段（默认一张图）
      content: msg?.__content ?? [{ type: 'image', data: { url: `img-${msg?.id}` } }],
    })),
    toNapCat: mock(async (msg: any) =>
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

function makeTgMsg(id: number, text = '', extra: Record<string, any> = {}) {
  return {
    id,
    text,
    date: new Date('2026-12-01T12:15:00Z'),
    sender: { id: 100, displayName: 'TgUser' },
    chat: { id: -100400 },
    ...extra,
  } as any
}

function makePair() {
  return { id: 7, instanceId: 1, qqRoomId: '20002', tgChatId: '-100400', qqChatType: 'group' }
}

/** 从 `sendMessage(chatId, msg)` 的调用里取出图片段（看「整组」是否整组发出）。 */
function sentImageUrls(sendMessage: any) {
  return sendMessage.mock.calls.map((call: any[]) =>
    (call[1]?.content ?? [])
      .filter((segment: any) => segment?.type === 'image')
      .map((segment: any) => segment?.data?.url),
  )
}

describe('相册断线排队', () => {
  let qqClient: any
  let failureNotice: any
  let connected: boolean
  let built: { tg: any, mediaGroup: any }[]

  beforeEach(async () => {
    ;({ MediaGroupHandler } = await import('../MediaGroupHandler.js'))
    ;({ TelegramMessageHandler } = await import('../TelegramMessageHandler.js'))

    connected = false
    failureNotice = mock().mockResolvedValue('sent')
    qqClient = {
      uin: '88888',
      isConnected: () => connected,
      sendMessage: mock().mockResolvedValue({ success: true, messageId: '900' }),
      sendGroupForwardMsg: mock().mockResolvedValue({ success: true, messageId: '901' }),
      callApi: mock().mockResolvedValue({ message_id: 902 }),
    }
    built = []
    for (const spy of Object.values(logMocks))
      spy.mockClear()
  })

  afterEach(() => {
    for (const { mediaGroup } of built)
      mediaGroup.destroy()
  })

  /**
   * 按生产接线构造：相册先建，单条消息后建 —— 相册拿到的是**取值闭包**，
   * 队列因此只有一条（`TelegramMessageHandler.reconnectSendQueue`）。
   */
  function build(queueOptions: any = {}) {
    const holder: { tg?: any } = {}
    const mediaGroup = new MediaGroupHandler(
      qqClient,
      mock().mockResolvedValue(undefined),
      () => '00',
      undefined,
      undefined,
      failureNotice,
      () => holder.tg?.reconnectSendQueue,
    )
    holder.tg = new TelegramMessageHandler(
      qqClient,
      mediaGroup,
      { resolveTGReply: mock().mockResolvedValue(undefined) },
      mock().mockResolvedValue(undefined),
      () => 'rendered',
      () => '00',
      undefined,
      undefined,
      undefined,
      failureNotice,
      queueOptions,
    )
    const pair = { tg: holder.tg, mediaGroup }
    built.push(pair)
    return pair
  }

  it('① 断线时相册整组入队：不发送、不给失败回执', async () => {
    const { tg, mediaGroup } = build()
    const pair = makePair()

    await mediaGroup.handleMediaGroup(makeTgMsg(21, '', { mediaGroupId: 'g1' }), pair)
    await mediaGroup.handleMediaGroup(makeTgMsg(22, 'caption', { mediaGroupId: 'g1' }), pair)
    await mediaGroup.flushMediaGroup('g1')

    expect(qqClient.sendMessage).not.toHaveBeenCalled()
    // 整组一条队列项（不是两张图两条）
    expect(tg.reconnectQueueSize).toBe(1)
    expect(failureNotice).not.toHaveBeenCalled()
    expect(logTexts(logMocks.info).some(text => text.includes('QQ 连接未就绪，消息已排队 (queue=1)'))).toBe(true)
  })

  it('② 重连后整组重发：一条气泡，顺序与内容都不变', async () => {
    const { tg, mediaGroup } = build()
    const pair = makePair()

    await mediaGroup.handleMediaGroup(makeTgMsg(21, '', { mediaGroupId: 'g2' }), pair)
    await mediaGroup.handleMediaGroup(makeTgMsg(22, '', { mediaGroupId: 'g2' }), pair)
    await mediaGroup.flushMediaGroup('g2')
    expect(tg.reconnectQueueSize).toBe(1)

    connected = true
    expect(await tg.flushReconnectQueue()).toBe(1)

    expect(sentImageUrls(qqClient.sendMessage)).toEqual([['img-21', 'img-22']])
    expect(tg.reconnectQueueSize).toBe(0)
    expect(failureNotice).not.toHaveBeenCalled()
  })

  it('③ 部分已送达（逐条单发时第 1 张已成功）：不入队，只给回执', async () => {
    connected = true
    const { tg, mediaGroup } = build()
    qqClient.sendMessage
      .mockResolvedValueOnce({ success: true, messageId: '901' })
      .mockResolvedValueOnce({
        success: false,
        messageId: '',
        error: '连接已关闭: 连接未建立，请先调用 connect() (code: -1)',
      })

    // 带遮罩的相册 → 逐条单发，第 2 条撞上断线
    const messages = [
      makeTgMsg(31, '', { media: { hasSpoiler: true } }),
      makeTgMsg(32, '', { media: { hasSpoiler: true } }),
    ]
    await mediaGroup.deliverMediaGroup('g-partial', messages, makePair())

    expect(qqClient.sendMessage).toHaveBeenCalledTimes(2)
    // 已经发出去一张了，整组重放会让用户收到重复的图
    expect(tg.reconnectQueueSize).toBe(0)
    expect(failureNotice).toHaveBeenCalledTimes(1)
    const notice = failureNotice.mock.calls[0][0]
    expect(String(notice?.text)).toContain('相册')
    expect(String(notice?.text)).toContain('1/2 条未送达')
  })

  it('④ 排队超过超时：丢弃并通知「QQ 连接中断，消息未送达：相册」', async () => {
    const { tg, mediaGroup } = build({ timeoutMs: 20 })
    const pair = makePair()

    await mediaGroup.handleMediaGroup(makeTgMsg(41, '', { mediaGroupId: 'g4' }), pair)
    await mediaGroup.handleMediaGroup(makeTgMsg(42, '', { mediaGroupId: 'g4' }), pair)
    await mediaGroup.flushMediaGroup('g4')
    expect(tg.reconnectQueueSize).toBe(1)

    await new Promise(resolve => setTimeout(resolve, 60))

    expect(tg.reconnectQueueSize).toBe(0)
    expect(qqClient.sendMessage).not.toHaveBeenCalled()
    expect(failureNotice).toHaveBeenCalledTimes(1)
    const notice = failureNotice.mock.calls[0][0]
    // 文案与单条消息共用同一个出口，区别只在标签：相册
    expect(String(notice?.text)).toBe('⚠️ QQ 连接中断，消息未送达：相册（已排队 2 分钟仍未重连成功）')
    expect(notice?.chatId).toBe('-100400')
    // 回执 reply 相册里最后那条（用户在它旁边看得见）
    expect(notice?.messageId).toBe(42)
  })

  it('⑤ 竞态：检查时还连着、发送时已断（回执带 code: -1）→ 仍然整组入队', async () => {
    connected = true
    qqClient.sendMessage = mock().mockResolvedValue({
      success: false,
      messageId: '',
      error: '连接已关闭: 连接未建立，请先调用 connect() (code: -1)',
    })
    const { tg, mediaGroup } = build()
    const pair = makePair()

    await mediaGroup.handleMediaGroup(makeTgMsg(51, '', { mediaGroupId: 'g5' }), pair)
    await mediaGroup.handleMediaGroup(makeTgMsg(52, '', { mediaGroupId: 'g5' }), pair)
    await mediaGroup.flushMediaGroup('g5')

    expect(tg.reconnectQueueSize).toBe(1)
    expect(failureNotice).not.toHaveBeenCalled()

    connected = true
    qqClient.sendMessage = mock().mockResolvedValue({ success: true, messageId: '903' })
    expect(await tg.flushReconnectQueue()).toBe(1)
    expect(sentImageUrls(qqClient.sendMessage)).toEqual([['img-51', 'img-52']])
  })
})
