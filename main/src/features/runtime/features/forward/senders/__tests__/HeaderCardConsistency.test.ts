import { messageConverter } from '@napgram/message-kit'
import { db } from '@napgram/db-kit'
import { env } from '@napgram/env-kit'
import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { forwardColorEmoji } from '../../utils/emoji.js'
import { HEADER_CARD_BODY, isEmptyBodyError, TelegramSender } from '../TelegramSender.js'

mock.module('@napgram/db-kit', () => ({
  db: {
    insert: mock(() => ({
      values: mock(() => ({
        returning: mock().mockResolvedValue([{ id: 7 }]),
      })),
    })),
  },
  schema: { forwardMultiple: { id: 'id' } },
}))

mock.module('@napgram/env-kit', () => ({
  env: {
    ENABLE_AUTO_RECALL: true,
    TG_MEDIA_TTL_SECONDS: undefined,
    DATA_DIR: '/tmp',
    CACHE_DIR: '/tmp/cache',
    WEB_ENDPOINT: 'http://napgram-dev:8080',
    RICH_HEADER_VERSION: '2',
  },
  flags: { DISABLE_RICH_HEADER: 1 },
  normalizeUserIdentity: (value: unknown) => String(value ?? ''),
}))

mock.module('@napgram/logger-kit', () => ({
  getLogger: mock(() => ({
    debug: mock(), info: mock(), warn: mock(), error: mock(), trace: mock(),
  })),
}))

/**
 * 头部一致性回归：**每一条 QQ 消息的身份都只由那张网页预览卡片承担**。
 *
 * 线上故障（2026-11-29T05:01:11Z 合并转发 / 05:04:47Z 位置，日志里 7 次
 * `400 MESSAGE_EMPTY`）：卡片的正文是零宽空格 U+200B，服务端把它裁成空串，
 * `messages.sendMedia` 直接拒绝 —— 卡片一条都没发出去，昵称于是退回成 `🔴若木:`
 * 的文字头，压在最前面。别人都有卡片，只有合并转发 / 位置顶着文字头。
 *
 * 这里钉住三件事：
 *   1. 卡片正文必须能过 Telegram 的「空正文」判定（不是空白、不是零宽字符）；
 *   2. 合并转发 = 卡片 1 条 + 简报 1 条，简报里没有昵称；
 *   3. 位置 = 卡片 1 条（在前）+ 地图 1 条（caption 只有用户正文 + 高德回链）。
 */
describe('头部一致性 / 昵称卡片', () => {
  const instance = { id: 1, flags: 0, tgBot: { downloadMedia: mock() } } as any
  const pair = { id: 1, apiKey: 'key', flags: 0, qqChatType: 'group' } as any
  const SENDER_ID = '1020864007'
  const SENDER_NAME = '若木'
  const label = () => `${forwardColorEmoji(SENDER_ID)}${SENDER_NAME}:`

  let chat: any
  let sender: TelegramSender

  beforeEach(() => {
    ;(db.insert as any).mockReset()
    ;(db.insert as any).mockImplementation(() => ({
      values: mock(() => ({
        returning: mock().mockResolvedValue([{ id: 7 }]),
      })),
    }))
    chat = {
      id: 100,
      sendMessage: mock().mockResolvedValue({ id: 1 }),
      client: {
        sendMedia: mock().mockResolvedValue({ id: 2 }),
        sendMediaGroup: mock().mockResolvedValue([{ id: 3 }]),
      },
    }
    sender = new TelegramSender(instance)
  })

  /** 合并转发里的一条节点：简报按 `{ sender, content }` 读 */
  const FORWARD_NODES = [
    {
      id: '1',
      platform: 'qq',
      sender: { id: '123', name: '张三' },
      chat: { id: '1018676581', type: 'group' },
      content: [{ type: 'text', data: { text: '4335' } }],
      timestamp: Date.now(),
    },
  ]

  const message = (content: any[], extra: any = {}) => ({
    id: '535062307',
    platform: 'qq',
    sender: { id: SENDER_ID, name: SENDER_NAME },
    chat: { id: '1018676581', type: 'group' },
    content,
    timestamp: Date.now(),
    ...extra,
  })

  /** 每条 `chat.sendMessage` 的正文 */
  const sentTexts = () => chat.sendMessage.mock.calls.map((call: any[]) => String(call[0] ?? ''))

  /**
   * Telegram 服务端对 `messages.sendMedia`（网页预览）的「正文为空」判定：
   * 空白字符 + 零宽空格都被裁掉，裁完什么都不剩就是 400 MESSAGE_EMPTY。
   * 真机上正是这条规则把卡片整条吃掉的，测试必须按同一把尺子量。
   */
  const telegramTrim = (text: string) => text
    .replace(/[\s\u200B\u200C\u200D\u2060\uFEFF]/g, '')
    .trim()

  it('卡片正文不是空白字符、也不是零宽空格（否则整张卡被 MESSAGE_EMPTY 拒绝）', () => {
    expect(HEADER_CARD_BODY.length).toBeGreaterThan(0)
    expect(telegramTrim(HEADER_CARD_BODY).length).toBeGreaterThan(0)
    // 显式钉住事故里的那个字符：U+200B 是**不能**用的
    expect(HEADER_CARD_BODY).not.toBe('\u200B')
  })

  it('isEmptyBodyError 认得 mtcute 的 RpcError（text / message 两个位置）', () => {
    expect(isEmptyBodyError({ text: 'MESSAGE_EMPTY' })).toBe(true)
    expect(isEmptyBodyError(new Error('Telegram API error 400: MESSAGE_EMPTY'))).toBe(true)
    expect(isEmptyBodyError(new Error('FLOOD_WAIT_30'))).toBe(false)
    expect(isEmptyBodyError(undefined)).toBe(false)
  })

  it('合并转发：卡片 1 条（在前）+ 简报 1 条，简报里没有昵称', async () => {
    await sender.sendToTelegram(chat, message([{ type: 'forward', data: { id: 'res1', messages: FORWARD_NODES } }]), pair, undefined, '10')

    expect(chat.sendMessage).toHaveBeenCalledTimes(2)
    const [cardText, cardParams] = chat.sendMessage.mock.calls[0]
    // ① 卡片单独一条：正文是不可见占位符，网址走 webpage 描述符（TelegramChat 会转 sendMedia）
    expect(cardText).toBe(HEADER_CARD_BODY)
    expect(cardParams.media).toEqual(expect.objectContaining({ type: 'webpage', size: 'small' }))
    // ② 简报一条，且**没有**文字头
    const brief = String(chat.sendMessage.mock.calls[1][0])
    expect(brief.startsWith('转发的消息记录')).toBe(true)
    expect(brief).not.toContain(SENDER_NAME)
    expect(brief).not.toContain(label())
  })

  it('位置：卡片在最前，地图在后；caption 只有高德回链，没有昵称', async () => {
    await sender.sendToTelegram(
      chat,
      message([{ type: 'location', data: { latitude: 31.963222, longitude: 118.536163, title: '琼花湖千贤居', address: '江苏省南京市浦口区' } }]),
      pair,
      undefined,
      '10',
    )

    // 卡片先落地：1 条文本（不可见正文 + webpage 描述符）
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(chat.sendMessage.mock.calls[0][0]).toBe(HEADER_CARD_BODY)
    expect(chat.sendMessage.mock.calls[0][1].media).toEqual(expect.objectContaining({ type: 'webpage' }))
    // 地图后落地：venue，caption 只有高德回链（不再顶着 `🔴若木:`）
    expect(chat.client.sendMedia).toHaveBeenCalledTimes(1)
    const [peerId, input, params] = chat.client.sendMedia.mock.calls[0]
    expect(peerId).toBe(100)
    expect(input).toEqual(expect.objectContaining({ type: 'venue' }))
    expect(String(params.caption)).toStartWith('https://uri.amap.com/marker?position=118.536163,31.963222')
    expect(String(params.caption)).not.toContain(SENDER_NAME)
    expect(String(params.caption)).not.toContain(label())
  })

  it('位置：QQ 自己那句提示语照原样转发（本轮明确不过滤）', async () => {
    await sender.sendToTelegram(
      chat,
      message([{ type: 'text', data: { text: '[位置共享]请在新版手机QQ查看。' } }]),
      pair,
      undefined,
      '10',
    )

    const texts = sentTexts()
    expect(texts.some(text => text.includes('[位置共享]请在新版手机QQ查看。'))).toBe(true)
  })

  it('卡片被 MESSAGE_EMPTY 拒绝时改用可见昵称重试一次，简报仍不带文字头', async () => {
    const emptyError: any = new Error('Telegram API error 400: MESSAGE_EMPTY')
    emptyError.text = 'MESSAGE_EMPTY'
    chat.sendMessage.mockRejectedValueOnce(emptyError)

    await sender.sendToTelegram(chat, message([{ type: 'forward', data: { id: 'res1', messages: FORWARD_NODES } }]), pair, undefined, '10')

    // 第 1 次：占位正文被拒；第 2 次：可见昵称；第 3 次：简报
    const texts = sentTexts()
    expect(texts).toHaveLength(3)
    expect(texts[0]).toBe(HEADER_CARD_BODY)
    expect(texts[1]).toBe(`${forwardColorEmoji(SENDER_ID)}${SENDER_NAME}:`)
    // 卡片最终落地 → 简报里不再出现昵称
    expect(texts[2].startsWith('转发的消息记录')).toBe(true)
    expect(texts[2]).not.toContain(SENDER_NAME)
  })

  it('卡片真的失败（非 MESSAGE_EMPTY）时昵称只回退一次到文字头', async () => {
    chat.sendMessage.mockRejectedValueOnce(new Error('CHAT_WRITE_FORBIDDEN'))

    await sender.sendToTelegram(chat, message([{ type: 'forward', data: { id: 'res1', messages: FORWARD_NODES } }]), pair, undefined, '10')

    const texts = sentTexts()
    expect(texts).toHaveLength(2)
    expect(texts[0]).toBe(HEADER_CARD_BODY)
    expect(texts[1].startsWith(`${forwardColorEmoji(SENDER_ID)}${SENDER_NAME}:`)).toBe(true)
    expect(texts[1]).toContain('转发的消息记录')
    // 只出现一次
    expect(texts[1].split(SENDER_NAME)).toHaveLength(2)
  })

  /**
   * 红包「啥也没显示」的现场：真实报文走**真转换器**再走发送层，
   * 至少要落到一个可见气泡，正文里必须能读出 `[红包]`。
   *
   * 结论（本轮查证）：转换层不会产出空串 —— 红包的每一种形态都有非空文案
   * （见 `message-kit` 的 `cash cards` 用例）；所以「什么都不显示」只可能发生在
   * 转换之前的丢弃（如 `no TG pair … message dropped`）或旧构建上，不是这里。
   */
  it('红包：真实报文一定能变成一个可见气泡，正文带 [红包] 标签', async () => {
    // 走**真转换器**：手搓 content 就绕过了「红包 xml → 一行文案」这一步，测不到现场
    const redPacket: any = messageConverter.fromNapCat({
      message_id: 900001,
      user_id: Number(SENDER_ID),
      group_id: 1018676581,
      message_type: 'group',
      time: 1_700_000_000,
      sender: { user_id: Number(SENDER_ID), nickname: SENDER_NAME },
      raw_message: '',
      message: [{
        type: 'xml',
        data: {
          data: '<?xml version="1.0"?><msg serviceID="146" brief="[QQ红包]恭喜发财，大吉大利" url="https://h5.qianbao.qq.com/redpacket/index.html"><item><title>恭喜发财，大吉大利</title><summary>群红包</summary></item></msg>',
        },
      }],
    })

    await sender.sendToTelegram(chat, redPacket, pair, undefined, '10')

    const texts = sentTexts()
    expect(texts.length).toBeGreaterThan(0)
    expect(texts.some(text => text.includes('[红包]'))).toBe(true)
    expect(texts.join('\n')).toContain('[红包] 恭喜发财，大吉大利')
  })
})
