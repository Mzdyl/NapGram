import { messageConverter } from '@napgram/message-kit'
import { db } from '@napgram/db-kit'
import { env } from '@napgram/env-kit'
import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { forwardColorEmoji } from '../../utils/emoji.js'
import { describeHeaderCardBody } from '../../utils/render.js'
import { TelegramSender } from '../TelegramSender.js'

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
 * 线上故障（2026-11-29T13:30:44Z `400 MESSAGE_EMPTY`，QQ 报文 `"message": []`）：
 * 卡片的正文先后用过零宽空格 U+200B 与 Hangul Filler U+3164，两版都被 Telegram 判空
 * （本地实测 JS trim/NFKC 都吃不掉它们，判空是服务端对「无可见字形」的判定）—— 卡片整条没落地，
 * 昵称退回成 `🔴若木:` 的文字头。**不再赌任何不可见字符**，卡片正文一律是可见文案。
 *
 * 这里钉住三件事：
 *   1. 卡片正文永远是用户看得见的一句话（按内容类型给，`[发送了图片]` …），
 *      用服务端的判空尺子量也不为空；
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
   * 空白字符 + 零宽 / 不可见字符都被裁掉，裁完什么都不剩就是 400 MESSAGE_EMPTY。
   * 真机上正是这条规则把两版不可见正文整条吃掉的，测试按同一把尺子量。
   *
   * `\p{Cf}`（格式字符，含 U+200B/U+2063/U+00AD）与 `\p{Zs}`（空白分隔符，含 U+3164
   * 归一化后的空格）一律当「看不见」。
   */
  const telegramTrim = (text: string) => text
    .replace(/[\s\u200B\u200C\u200D\u2060\uFEFF\u00AD\u115F\u3164\u2800]/g, '')
    .replace(/[\p{Cf}\p{Zs}]/gu, '')
    .trim()

  it('卡片正文按内容类型给可见文案（不是空白、不是任何不可见字符）', () => {
    const cases: Array<[any[], string]> = [
      [[{ type: 'image', data: {} }], '[发送了图片]'],
      [[{ type: 'image', data: { isAnimated: true } }], '[发送了动图]'],
      // NapCat 的普通 gif 图片没有 isAnimated 字段，靠文件名认动图
      [[{ type: 'image', data: { file: 'raw300.gif' } }], '[发送了动图]'],
      [[{ type: 'video', data: {} }], '[发送了视频]'],
      [[{ type: 'audio', data: {} }], '[发送了语音]'],
      [[{ type: 'file', data: { filename: 'a.zip' } }], '[发送了文件]'],
      [[{ type: 'face', data: { id: 349 } }], '[发送了表情]'],
      [[{ type: 'sticker', data: { url: 'x' } }], '[发送了表情]'],
      [[{ type: 'location', data: { latitude: 1, longitude: 2 } }], '[发送了地址]'],
      [[{ type: 'dice', data: { emoji: '🎲' } }], '[发送了骰子]'],
      [[{ type: 'forward', data: { messages: [] } }], '[转发了消息]'],
      [[{ type: 'xml', data: {} }], '[发送了卡片]'],
      [[{ type: 'reply', data: { messageId: 1 } }], '[发送了消息]'],
      // 线上那条真实报文：一个段都没有
      [[], '[发送了消息]'],
    ]

    for (const [content, expected] of cases) {
      const body = describeHeaderCardBody(content as any)
      expect(body).toBe(expected)
      // 服务端裁完还有字 → 不可能是 MESSAGE_EMPTY
      expect(telegramTrim(body).length).toBeGreaterThan(0)
      // 钉死事故里的三个字符：一个都不许再出现
      expect(body).not.toContain('\u200B')
      expect(body).not.toContain('\u3164')
      expect(body).not.toContain('\u2800')
    }
  })

  it('纯文本消息不产出卡片类型文案（正文就是用户自己的话）', () => {
    // 只有 text 段 = 调用方把用户正文当卡片正文，这个函数只做兜底
    expect(describeHeaderCardBody([{ type: 'text', data: { text: '你好' } }] as any)).toBe('[发送了消息]')
  })

  it('合并转发：卡片 1 条（在前）+ 简报 1 条，简报里没有昵称', async () => {
    await sender.sendToTelegram(chat, message([{ type: 'forward', data: { id: 'res1', messages: FORWARD_NODES } }]), pair, undefined, '10')

    expect(chat.sendMessage).toHaveBeenCalledTimes(2)
    const [cardText, cardParams] = chat.sendMessage.mock.calls[0]
    // ① 卡片单独一条：正文是可见的类型文案，网址走 webpage 描述符（TelegramChat 会转 sendMedia）
    expect(cardText).toBe('[转发了消息]')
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

    // 卡片先落地：1 条文本（`[发送了地址]` + webpage 描述符）
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(chat.sendMessage.mock.calls[0][0]).toBe('[发送了地址]')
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

  it('不再有 MESSAGE_EMPTY 专用重试：卡片正文本身就不可能被判空', async () => {
    // 服务端仍可能因为别的原因拒绝（这里模拟一次）——此时**只回退一次**，
    // 不会再多发一条「可见昵称」重试（那条重试分支已随不可见正文一起删掉）。
    const emptyError: any = new Error('Telegram API error 400: MESSAGE_EMPTY')
    emptyError.text = 'MESSAGE_EMPTY'
    chat.sendMessage.mockRejectedValueOnce(emptyError)

    await sender.sendToTelegram(chat, message([{ type: 'forward', data: { id: 'res1', messages: FORWARD_NODES } }]), pair, undefined, '10')

    const texts = sentTexts()
    expect(texts).toHaveLength(2)
    expect(texts[0]).toBe('[转发了消息]')
    expect(texts[1].startsWith(`${forwardColorEmoji(SENDER_ID)}${SENDER_NAME}:`)).toBe(true)
    expect(texts[1]).toContain('转发的消息记录')
  })

  it('卡片真的失败（非 MESSAGE_EMPTY）时昵称只回退一次到文字头', async () => {
    chat.sendMessage.mockRejectedValueOnce(new Error('CHAT_WRITE_FORBIDDEN'))

    await sender.sendToTelegram(chat, message([{ type: 'forward', data: { id: 'res1', messages: FORWARD_NODES } }]), pair, undefined, '10')

    const texts = sentTexts()
    expect(texts).toHaveLength(2)
    expect(texts[0]).toBe('[转发了消息]')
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
