import { bytesFromUtf8 } from '../../../../../../shared/utils/binary.js'
import { messageConverter } from '@napgram/message-kit'
import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { forwardColorEmoji } from '../../utils/emoji.js'
import { TelegramSender } from '../TelegramSender.js'

mock.module('@napgram/db-kit', () => ({
  db: {
    insert: mock(() => ({
      values: mock(() => ({
        returning: mock().mockResolvedValue([{ id: 1 }]),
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
}))

mock.module('@napgram/logger-kit', () => ({
  getLogger: mock(() => ({
    debug: mock(), info: mock(), warn: mock(), error: mock(), trace: mock(),
  })),
}))

/**
 * QQ→TG 的**穷举**回归：只要卡片发得出去，`🔴昵称:` 就不许出现在任何正文里。
 *
 * 卡片（网页预览）本身就是身份，正文里再写一遍昵称，TG 就会画成「预览卡在上、
 * `🔴若木:` 在下」—— 用户截图里的重复。图片那条已经改成零宽字符载体，这里把
 * **其余所有会产出文本的出口**都钉住：位置 / 红包·转账·卡片·小程序 / 文件 /
 * 合并转发简报 / 骰子·石头剪刀布 / 语音+文本第二段 / 相册 / 空正文。
 *
 * 出口只有两处（`takeCaption()` 与 `flushPending()`），都从 `takeFallbackLabel()`
 * 取昵称：卡片落地后它返回空串，所以「卡片 + 昵称」这件事在结构上就不可能再发生。
 */
describe('qqToTg / 卡片落地后任何出口都不许再有 🔴昵称:', () => {
  const pngBytes = Uint8Array.from(atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  ), char => char.charCodeAt(0))

  const instance = { id: 1, flags: 0, tgBot: { downloadMedia: mock() } } as any
  const groupPair = { id: 1, apiKey: 'key', flags: 0, qqChatType: 'group' } as any
  const mode = '10'
  /** NapCat 报文里的发送者（converter 取 `sender.user_id` 当 UIN，圆点颜色由它决定） */
  const SENDER_ID = '1234567890'
  const label = () => `${forwardColorEmoji(SENDER_ID)}QQUser:`

  let chat: any
  let sender: TelegramSender

  beforeEach(() => {
    chat = {
      id: 100,
      sendMessage: mock().mockResolvedValue({ id: 1 }),
      client: {
        sendMedia: mock().mockResolvedValue({ id: 2 }),
        sendMediaGroup: mock().mockResolvedValue([{ id: 3 }]),
      },
    }
    sender = new TelegramSender(instance)
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue(pngBytes)
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: pngBytes, fileName: 'a.png' })
    spyOn((sender as any).fileNormalizer, 'isGifMedia').mockReturnValue(false)
    spyOn((sender as any).fileNormalizer, 'ensureTelegramPhotoCompatible').mockImplementation(async (i: any) => i)
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: bytesFromUtf8('v') })
  })

  /** 一条 NapCat 消息 → 统一消息（走真实 converter，避免手搓 content 掩盖形状差异）。 */
  const fromNapCat = (segments: any[]) => messageConverter.fromNapCat({
    message_id: 1,
    user_id: Number(SENDER_ID),
    group_id: 987654321,
    message_type: 'group',
    sender: { user_id: Number(SENDER_ID), nickname: 'QQUser' },
    time: 1700000000,
    message: segments,
    raw_message: '',
  } as any)

  const bubbles = () =>
    chat.sendMessage.mock.calls.length
    + chat.client.sendMedia.mock.calls.length
    + chat.client.sendMediaGroup.mock.calls.length
  /** 卡片那条消息的正文（第一条 sendMessage） */
  const cardBody = () => String(chat.sendMessage.mock.calls[0]?.[0] ?? '')
  const cardParams = () => chat.sendMessage.mock.calls[0]?.[1]
  /** 除卡片那条以外的所有文本：后续文本消息 + 媒体 caption + 相册每张的 caption */
  const textsOutsideCard = (): string[] => {
    const out: string[] = []
    for (let i = 1; i < chat.sendMessage.mock.calls.length; i++)
      out.push(String(chat.sendMessage.mock.calls[i][0] ?? ''))
    for (const call of chat.client.sendMedia.mock.calls)
      out.push(String(call[2]?.caption ?? ''))
    for (const call of chat.client.sendMediaGroup.mock.calls)
      for (const item of call[1] ?? [])
        out.push(String((item as any)?.caption ?? ''))
    return out
  }
  const everythingSent = () => [cardBody(), ...textsOutsideCard()]

  const expectNoLabelAnywhere = () => {
    for (const text of everythingSent()) {
      expect(text).not.toContain(label())
      expect(text).not.toContain('QQUser')
    }
  }

  const send = async (segments: any[]) => {
    await sender.sendToTelegram(chat, fromNapCat(segments) as any, groupPair, undefined, mode)
  }

  // ── 1. 位置信息 ───────────────────────────────────────────────────────────
  it('位置（venue）：卡片 + 地图，地图 caption 里没有昵称（只有高德回链）', async () => {
    await send([{ type: 'location', data: { lat: 31.2, lng: 121.4, title: '人民广场', address: '黄浦区' } }])

    expect(cardBody()).toBe('[发送了地址]')
    const media = chat.client.sendMedia.mock.calls[0][1]
    expect(media).toEqual(expect.objectContaining({ type: 'venue' }))
    // 发 TG 的坐标是 WGS-84（不再等于 QQ 给的 GCJ 值）
    expect(media.latitude).not.toBe(31.2)
    // 没有用户文字时 caption 只有一行高德回链，用的仍是原始 GCJ 坐标
    const caption = String(chat.client.sendMedia.mock.calls[0][2].caption)
    expect(caption).toStartWith('https://uri.amap.com/marker?position=121.400000,31.200000')
    expect(caption).toContain('name=')
    expectNoLabelAnywhere()
  })

  it('位置（geo，无标题）+ 预览图：卡片 + 地图 + 图，全都无昵称', async () => {
    await send([
      { type: 'json', data: { data: '{"app":"com.tencent.map","meta":{"Location.Search":{"lat":31.2,"lng":121.4}}}' } },
      { type: 'image', data: { file: pngBytes } },
    ])

    // `json` 地图卡被转换层折成 location 段 → 卡片正文说「地址」，预览图照发
    expect(cardBody()).toBe('[发送了地址]')
    expect(chat.client.sendMedia.mock.calls.length + chat.client.sendMediaGroup.mock.calls.length).toBeGreaterThan(0)
    expectNoLabelAnywhere()
  })

  it('「文字 + 位置」：文字进地图 caption，昵称只在卡片上', async () => {
    await send([
      { type: 'text', data: { text: '我在这' } },
      { type: 'location', data: { lat: 31.2, lng: 121.4, title: '人民广场' } },
    ])

    expect(cardBody()).toBe('[发送了地址]')
    // 用户正文在上，高德回链在下（回链是位置消息的固定尾巴，不是昵称）
    const lines = String(chat.client.sendMedia.mock.calls[0][2].caption).split('\n')
    expect(lines[0]).toBe('我在这')
    expect(lines[1]).toStartWith('https://uri.amap.com/marker?position=121.400000,31.200000')
    expectNoLabelAnywhere()
  })

  // ── 2. 红包 / 转账 / 卡片消息 / 小程序（文本占位） ─────────────────────────
  const cardCases: Array<[string, any]> = [
    ['红包（xml）', { type: 'xml', data: { data: '<?xml version="1.0"?><msg serviceID="146" brief="[QQ红包]恭喜发财" url="http://qianbao.qq.com"><item><title>恭喜发财，大吉大利</title></item></msg>' } }],
    ['红包（json）', { type: 'json', data: { data: '{"app":"com.tencent.troop.redpacket","prompt":"[QQ红包]恭喜发财","meta":{}}' } }],
    ['转账（xml）', { type: 'xml', data: { data: '<?xml version="1.0"?><msg serviceID="146" brief="转账 ￥90"><item><title>转账 90.00 元</title></item></msg>' } }],
    ['小程序（json）', { type: 'json', data: { data: '{"app":"com.tencent.miniapp_01","meta":{"detail_1":{"title":"哔哩哔哩","desc":"一个视频","qqdocurl":"https://m.q.qq.com/a/s/x"}}}' } }],
  ]

  for (const [name, segment] of cardCases) {
    it(`${name}：1 个气泡（卡片挂在正文上），正文只有卡片文案`, async () => {
      await send([segment])

      // 纯文本：卡片和正文同一条，正文是卡片文案本身，不是 `🔴昵称:`
      expect(bubbles()).toBe(1)
      // 纯文本卡片消息：正文是卡片文案本身，绝不可能是占位符
      expect(cardBody()).toMatch(/^\[(红包|转账|QQ音乐|分享|QQ小程序|卡片消息)\]/)
      expect(cardParams().media).toEqual(expect.objectContaining({ type: 'webpage', size: 'small' }))
      expectNoLabelAnywhere()
    })
  }

  // ── 3. 文件：文档 + 空 caption（`文件：名 (字节)` 是 TG→QQ 的文案，本方向没有） ──
  it('文件：卡片 + 文档，caption 为空', async () => {
    await send([{ type: 'file', data: { file: '/tmp/a.zip', name: 'a.zip', file_size: '123' } }])

    expect(cardBody()).toBe('[发送了文件]')
    expect(chat.client.sendMedia.mock.calls[0][1]).toEqual(expect.objectContaining({ type: 'document' }))
    expect(chat.client.sendMedia.mock.calls[0][2].caption).toBeUndefined()
    expectNoLabelAnywhere()
  })

  // ── 4. 合并转发简报 ───────────────────────────────────────────────────────
  it('合并转发：卡片 + 简报，简报里没有昵称', async () => {
    await send([{ type: 'forward', data: { id: 'res1' } }])

    expect(cardBody()).toBe('[转发了消息]')
    // 卡片 1 条 + 简报 1 条：简报第一行是「转发的消息记录」，前面没有昵称
    expect(chat.sendMessage).toHaveBeenCalledTimes(2)
    expect(String(chat.sendMessage.mock.calls[1][0])).not.toContain('QQUser')
    expectNoLabelAnywhere()
  })

  // ── 5. 骰子 / 石头剪刀布 ──────────────────────────────────────────────────
  it('骰子：卡片 + 骰子（没有 caption 通道），不补文字头', async () => {
    await send([{ type: 'dice', data: { emoji: '🎲', value: 3 } }])

    expect(cardBody()).toBe('[发送了骰子]')
    expect(chat.client.sendMedia.mock.calls[0][1]).toEqual(expect.objectContaining({ type: 'dice' }))
    expectNoLabelAnywhere()
  })

  it('石头剪刀布（TG 不支持，退文本）：卡片 + 文案，文案里没有昵称', async () => {
    await send([{ type: 'rps', data: { result: 3 } }])

    // 转换层把 rps 折成 dice 段 → 卡片正文 `[发送了骰子]`，骰子本体没有 caption 通道
    expect(cardBody()).toBe('[发送了骰子]')
    expect(String(chat.sendMessage.mock.calls[1][0])).toBe('发来一个石头剪刀布：✊ 石头')
    expectNoLabelAnywhere()
  })

  // ── 6. 语音 + 文本的第二段 ────────────────────────────────────────────────
  it('语音 + 文本：卡片 + 语音 + 独立的文本段，两段都没有昵称', async () => {
    await send([{ type: 'record', data: { file: '/tmp/a.amr' } }, { type: 'text', data: { text: '说完这句' } }])

    expect(cardBody()).toBe('[发送了语音]')
    expect(chat.client.sendMedia.mock.calls[0][2].caption).toBeUndefined()
    expect(String(chat.sendMessage.mock.calls[1][0])).toBe('说完这句')
    expectNoLabelAnywhere()
  })

  it('文本 + 语音：文字进语音 caption，只剩用户正文', async () => {
    await send([{ type: 'text', data: { text: '先说这句' } }, { type: 'record', data: { file: '/tmp/a.amr' } }])

    expect(cardBody()).toBe('[发送了语音]')
    expect(chat.client.sendMedia.mock.calls[0][2].caption).toBe('先说这句')
    expectNoLabelAnywhere()
  })

  // ── 7. 相册 ──────────────────────────────────────────────────────────────
  it('相册（3 张）：卡片 + 一组，每张 caption 都没有昵称', async () => {
    await send([
      { type: 'image', data: { file: pngBytes } },
      { type: 'image', data: { file: pngBytes } },
      { type: 'image', data: { file: pngBytes } },
    ])

    expect(cardBody()).toBe('[发送了图片]')
    expect(chat.client.sendMediaGroup).toHaveBeenCalledTimes(1)
    for (const item of chat.client.sendMediaGroup.mock.calls[0][1])
      expect(String((item as any).caption ?? '')).toBe('')
    expectNoLabelAnywhere()
  })

  it('「文字 + 相册」：文字进第一张 caption，昵称只在卡片上', async () => {
    await send([
      { type: 'text', data: { text: '图集' } },
      { type: 'image', data: { file: pngBytes } },
      { type: 'image', data: { file: pngBytes } },
    ])

    expect(cardBody()).toBe('[发送了图片]')
    expect(String(chat.client.sendMediaGroup.mock.calls[0][1][0].caption)).toBe('图集')
    expectNoLabelAnywhere()
  })

  // ── 8. 剩下的「正文为空」：以前会退化成 `🔴昵称:`，再往后是零宽字符（被判空）───
  it('空消息（`message: []`，NapCat 把元素整条丢掉 = QQ 红包）：卡片正文是 `[红包] …`，不是昵称', async () => {
    // 这条输入现在**不再**产出空 content：转换层对「显式空段数组」补了 `[红包]` 兜底文案
    // （见 message-kit 的 `DROPPED_ELEMENT_TEXT`），因为真实链路上空数组只来自
    // `ElementType.WALLET` 被丢弃。这里要守的仍然是不变量：1 个气泡、昵称只在卡片上。
    await send([])

    expect(bubbles()).toBe(1)
    expect(cardBody()).toContain('[红包]')
    expect(cardBody()).not.toContain('🔴')
    expect(cardParams().media).toEqual(expect.objectContaining({ type: 'webpage', size: 'small' }))
    expectNoLabelAnywhere()
  })

  it('空文本段：同样只发卡片（正文 `[发送了消息]`），不把昵称写成正文', async () => {
    await send([{ type: 'text', data: { text: '   ' } }])

    expect(cardBody()).toBe('[发送了消息]')
    expectNoLabelAnywhere()
  })

  it('只有 reply 段（正文是渲染出来的中性文案）：昵称照样只在卡片上', async () => {
    await send([{ type: 'reply', data: { id: '9' } }, { type: 'text', data: { text: '' } }])

    // reply 段没有配对的 TG 消息可挂 → 渲染成一行文字，和卡片同一条气泡。
    // 取不到被引用消息时是 `(回复了一条消息)`，**绝不**把内部 message_id 印出来。
    expect(cardBody()).toContain('(回复了一条消息)')
    expect(cardBody()).not.toContain('(回复 9)')
    expectNoLabelAnywhere()
  })

  // ── 卡片发不出去时：昵称**只回退一次**，不许卡片和正文两头都出现 ────────────
  it('卡片失败：红包正文回退「文字头 + 文案」，只有一次昵称', async () => {
    chat.sendMessage.mockRejectedValueOnce(new Error('card boom')).mockResolvedValue({ id: 9 })

    await send([{ type: 'xml', data: { data: '<?xml version="1.0"?><msg serviceID="146" brief="[QQ红包]恭喜发财"><item><title>恭喜发财，大吉大利</title></item></msg>' } }])

    expect(chat.sendMessage).toHaveBeenCalledTimes(2)
    const fallback = String(chat.sendMessage.mock.calls[1][0])
    expect(fallback.startsWith(label())).toBe(true)
    expect(fallback.split(label())).toHaveLength(2) // 只出现一次
  })

  it('卡片失败：位置 caption 回退文字头，也只出现一次', async () => {
    chat.sendMessage.mockRejectedValueOnce(new Error('card boom'))

    await send([{ type: 'location', data: { lat: 31.2, lng: 121.4, title: '人民广场' } }])

    const caption = String(chat.client.sendMedia.mock.calls[0][2].caption)
    const lines = caption.split('\n')
    // 第一行才是文字头；第二行是位置消息固定的高德回链
    expect(lines[0]).toBe(label())
    expect(lines[1]).toStartWith('https://uri.amap.com/marker?position=121.400000,31.200000')
    expect(caption.split(label())).toHaveLength(2)
  })
})
