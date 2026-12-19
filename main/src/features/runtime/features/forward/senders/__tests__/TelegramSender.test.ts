import { bytesFromUtf8 } from '../../../../../../shared/utils/binary.js'
import { MediaFetchError } from '../../../../../../shared/utils/qqMediaFetch.js'
import { db } from '@napgram/db-kit'
import { env } from '@napgram/env-kit'
import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { forwardColorEmoji } from '../../utils/emoji.js'
import { Transformer } from '@napi-rs/image'
import { extractSentTelegramMessages, TelegramSender, withFloodWaitRetry } from '../TelegramSender.js'

mock.module('@napgram/db-kit', () => ({
  db: {
    insert: mock(() => ({
      values: mock(() => ({
        returning: mock().mockResolvedValue([{ id: 1 }]),
      })),
    })),
  },
  schema: {
    forwardMultiple: { id: 'id' },
  },
}))

mock.module('@napgram/env-kit', () => ({
  env: {
    ENABLE_AUTO_RECALL: true,
    TG_MEDIA_TTL_SECONDS: undefined,
    DATA_DIR: '/tmp',
    CACHE_DIR: '/tmp/cache',
    WEB_ENDPOINT: 'http://napgram-dev:8080',
  },
  flags: {
    DISABLE_RICH_HEADER: 1,
    HIDE_ALL_QQ_NUMBER: 65536,
  },
  // owner 的 `tg:u:123` / `qq:u:123` 都靠它归一（真身见
  // packages/core/env-kit/src/admin-identity.ts）：mock 里必须同规则，否则命名空间测试是空的
  normalizeUserIdentity: (value: unknown) => {
    const raw = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
    if (!raw) {
      return ''
    }
    const match = raw.match(/^(qq|tg):(?:u:)?/i)
    const localId = (match ? raw.slice(match[0].length) : raw).trim()
    if (!localId || /^0+$/.test(localId)) {
      return ''
    }
    return match ? `${match[1].toLowerCase()}:${localId}` : localId
  },
}))

mock.module('@napgram/logger-kit', () => ({
  getLogger: mock(() => ({
    debug: mock(),
    info: mock(),
    warn: mock(),
    error: mock(),
    trace: mock(),
  })),
}))

describe('telegramSender', () => {
  const mockInstance = {
    id: 1,
    flags: 0,
    tgBot: {
      downloadMedia: mock(),
    },
  } as any
  const mockChat = {
    id: 100,
    sendMessage: mock().mockResolvedValue({ id: 123 }),
    client: {
      sendMedia: mock().mockResolvedValue({ id: 456 }),
    },
  } as any

  beforeEach(() => {
    mockChat.sendMessage.mockReset()
    mockChat.sendMessage.mockResolvedValue({ id: 123 })
    mockChat.client.sendMedia.mockReset()
    mockChat.client.sendMedia.mockResolvedValue({ id: 456 })
    mockInstance.tgBot.downloadMedia.mockReset()
    // Reset db.insert to default chain: insert -> values -> returning -> [{ id: 1 }]
    ;(db.insert as any).mockReset()
    ;(db.insert as any).mockImplementation(() => ({
      values: mock(() => ({
        returning: mock().mockResolvedValue([{ id: 1 }]),
      })),
    }))
  })

  it('sendToTelegram sends simple text message', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: 'hello' } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.sendMessage).toHaveBeenCalledWith('hello', expect.any(Object))
  })

  it('renders a face as the name plus a visible qq_face link that Telegram turns into a card', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'face', data: { id: 349 } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    const [text, params] = mockChat.sendMessage.mock.calls[0]
    // 正文 = 表情名 + 一条**可见**的贴纸帖链接：卡片由 Telegram 自己抓 og:image 生成。
    // 前几版把这行链接藏进 params.media 的描述符 / 干脆摘出正文 → 线上一条预览都没有。
    expect(text).toBe('[/坚强] https://t.me/qq_face/266')
    // 不带 web-page 描述符：描述符会走 client.sendMedia，把唯一的预览位占掉
    expect(params.media).toBeUndefined()
    // 预览必须开着（`disableWebPreview` 不传 → TL noWebpage:false），关了 TG 就只剩一行字
    expect(params.disableWebPreview).toBeUndefined()
    // 没有借 sendMedia 发（描述符路径才会走它）
    expect(mockChat.client.sendMedia).not.toHaveBeenCalled()
  })

  it('keeps one card for a message with several faces', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'face', data: { id: 349 } },
        { type: 'face', data: { id: 350 } },
        { type: 'face', data: { id: 5 } },
      ],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    const [text, params] = mockChat.sendMessage.mock.calls[0]
    // 三个表情名全留，只有第一个带链接（一条消息只出一张卡），且链接留在原位
    expect(text).toBe('[/坚强] https://t.me/qq_face/266 [/贴贴] [/流泪]')
    expect(params.media).toBeUndefined()
    expect(params.disableWebPreview).toBeUndefined()
    expect(mockChat.client.sendMedia).not.toHaveBeenCalled()
  })

  it('keeps the preview when the first link is a real one', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: '看这个 https://example.com/x' } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    const [, params] = mockChat.sendMessage.mock.calls[0]
    expect(params.disableWebPreview).toBeUndefined()
  })

  it('keeps the face link visible even when the user has a real link too', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: '[/坚强] https://t.me/qq_face/266 看这个 https://example.com/x' } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    const [text, params] = mockChat.sendMessage.mock.calls[0]
    // 「正文里必须有可见 URL」是硬规则：不再因为「用户自己也有链接」把表情链接摘掉
    expect(text).toBe('[/坚强] https://t.me/qq_face/266 看这个 https://example.com/x')
    expect(params.media).toBeUndefined()
    expect(params.disableWebPreview).toBeUndefined()
    expect(mockChat.client.sendMedia).not.toHaveBeenCalled()
  })

  it('sendToTelegram handles nickname mode 10 (show nickname)', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: 'hello' } }],
    }
    await sender.sendToTelegram(mockChat, msg, { apiKey: 'key' }, undefined, '10')
    // Rich header now rides on a web-page media descriptor (rendered small by
    // Telegram) instead of a zero-width link inside the text.
    expect(mockChat.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('hello'),
      expect.objectContaining({
        media: expect.objectContaining({ type: 'webpage', size: 'small' }),
      }),
    )
  })

  it('sends the nickname card as its own message so a face preview card can survive (mode 10)', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'face', data: { id: 349 } }],
    }
    await sender.sendToTelegram(mockChat, msg, { apiKey: 'key' }, undefined, '10')

    const calls = mockChat.sendMessage.mock.calls
    expect(calls.length).toBe(2)
    // 第 1 条：昵称卡片（web-page 描述符），正文是一句可见的类型文案
    expect(calls[0][1].media).toEqual(expect.objectContaining({ type: 'webpage', size: 'small' }))
    // 第 2 条：表情正文——链接可见、**不带**描述符、预览开着 → Telegram 自己抓表情卡。
    // 描述符要是留在这一条上，预览位就被它占掉，卡片永远出不来（v4 线上截图）。
    const [text, params] = calls[1]
    expect(text).toBe('[/坚强] https://t.me/qq_face/266')
    expect(params.media).toBeUndefined()
    expect(params.disableWebPreview).toBeUndefined()
    expect(mockChat.client.sendMedia).not.toHaveBeenCalled()
  })

  it('sendToTelegram handles media group (photo/video)', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'image', data: { file: bytesFromUtf8('img') } },
        { type: 'video', data: { file: bytesFromUtf8('vid') } },
      ],
    }
    // Mock mediaSender.sendMediaGroup
    const sendMediaGroupSpy = spyOn((sender as any).mediaSender, 'sendMediaGroup').mockResolvedValue({ id: 789 })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(sendMediaGroupSpy).toHaveBeenCalled()
  })

  it('sendToTelegram handles audio message', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'audio', data: { file: bytesFromUtf8('aud') } }],
    }
    // Mock sendMediaToTG indirectly
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('norm'), fileName: 'aud.ogg' })
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: bytesFromUtf8('voice') })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.client.sendMedia).toHaveBeenCalled()
    const mediaInput = mockChat.client.sendMedia.mock.calls[0][1]
    expect(mediaInput.type).toBe('voice')
  })

  it('sendToTelegram handles dice message', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'dice', data: { emoji: '🎲' } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'dice' }), expect.any(Object))
  })

  it('sendToTelegram falls back to text for unsupported dice', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'dice', data: { emoji: '🎉', value: 3 } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.sendMessage).toHaveBeenCalled()
    expect(mockChat.client.sendMedia).not.toHaveBeenCalled()
  })

  it('sendToTelegram handles forward message', async () => {
    const sender = new TelegramSender(mockInstance)
    const warnSpy = spyOn((sender as any).logger, 'warn')
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'forward', data: { id: 'f1' } }],
    }
    await sender.sendToTelegram(mockChat, msg, { id: 1 }, undefined, '00')
    expect(db.insert).not.toHaveBeenCalled()
    // 占位必须自己说清「内容取不到」：`[转发消息]` 和「转发里真的什么都没有」以前长得一样
    expect(mockChat.sendMessage).toHaveBeenCalledWith('[转发消息] 内容无法获取', { linkPreview: { disable: true } })
    // 取不到也要留下**为什么**（以前这一支是静默 return，13 小时日志里一条线索都没有）
    const warnText = warnSpy.mock.calls.map((call: any[]) => call.map(String).join(' ')).join(' | ')
    expect(warnText).toContain('getForwardMsg')
  })

  it('fetches the forward body with the injected client even when instance.qqClient is missing', async () => {
    // 线上 2026-12-01 的两条合并转发：`get_forward_msg` 一次都没被调用过（13h 日志为证），
    // 唯一的静默出口就是 `instance.qqClient` 上没有 getForwardMsg。构造注入的客户端优先。
    const qqClient = {
      getForwardMsg: mock().mockResolvedValue([
        { sender: { id: '1', name: '张三' }, content: [{ type: 'text', data: { text: '明天几点集合' } }] },
      ]),
    }
    const sender = new TelegramSender(mockInstance, undefined, undefined, qqClient as any)
    const content: any = { type: 'forward', data: { id: 'resid-injected', messages: [] } }

    await sender.sendToTelegram(mockChat, { sender: { id: 'q1', name: 'QQUser' }, content: [content] } as any, { id: 1 }, undefined, '00')

    expect(qqClient.getForwardMsg).toHaveBeenCalledWith('resid-injected', undefined, expect.any(Object))
    const sent = String(mockChat.sendMessage.mock.calls[0][0])
    expect(sent).toContain('转发的消息记录')
    expect(sent).not.toContain('内容无法获取')
  })

  it('renders a merged-forward brief instead of a bare placeholder', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{
        type: 'forward',
        data: {
          id: 'f1',
          messages: [
            { userName: '张三', segments: [{ type: 'text', data: { text: '明天几点集合' } }] },
            { userName: '李四', segments: [{ type: 'text', data: { text: '我带相机' } }] },
          ],
        },
      }],
    }

    await sender.sendToTelegram(mockChat, msg, { id: 1 }, undefined, '00')

    expect(mockChat.sendMessage).toHaveBeenCalledWith(
      '转发的消息记录\n张三: 明天几点集合\n李四: 我带相机\n共 2 条',
      expect.any(Object),
    )
  })

  it('fetches the real forward content through get_forward_msg before rendering', async () => {
    // QQ 只给 ResID：不取就是 `messages: []`，TG 侧只剩一句占位，正文全丢
    const qqClient = {
      getForwardMsg: mock().mockResolvedValue([
        { user_id: 111, nickname: '张三', time: 1_700_000_000, seq: 1, raw_message: '明天几点集合', message: [{ type: 'text', text: '明天几点集合' }] },
        { user_id: 222, nickname: '李四', time: 1_700_000_001, seq: 2, raw_message: '', message: [{ type: 'image', url: 'http://img/1.jpg' }] },
      ]),
    }
    const sender = new TelegramSender({ ...mockInstance, qqClient } as any)
    const content: any = { type: 'forward', data: { id: 'resid-1', messages: [] } }
    const msg: any = { sender: { id: 'q1', name: 'QQUser' }, content: [content] }

    await sender.sendToTelegram(mockChat, msg, { id: 1 }, undefined, '00')

    expect(qqClient.getForwardMsg).toHaveBeenCalledWith('resid-1', undefined, { timeoutMs: 8000 })
    const text = String(mockChat.sendMessage.mock.calls[0][0])
    expect(text).toContain('转发的消息记录')
    expect(text).toContain('张三: 明天几点集合')
    expect(text).toContain('李四: [图片]')
    expect(text).toContain('共 2 条')
    // 归一成 UnifiedMessage 并回填：同一 content 再发一次不再拉
    expect(content.data.messages).toHaveLength(2)
    expect(content.data.messages[0].sender).toEqual({ id: '111', name: '张三' })
    expect(content.data.messages[0].content[0]).toEqual({ type: 'text', data: { text: '明天几点集合' } })

    await sender.sendToTelegram(mockChat, msg, { id: 1 }, undefined, '00')
    expect(qqClient.getForwardMsg).toHaveBeenCalledTimes(1)
  })

  it('points the "📃查看" button at the mini app deep link when TG_MINIAPP_URL is set', async () => {
    // 用户实测：只有 `[转发消息xN]`、没有按钮、没有简报。
    // 根因是按钮写成 `{ text, url }`——mtcute 0.32 的 inline 按钮是判别联合，
    // 缺 `type` 会落到 `_toInlineButton()` 的 default 分支直接抛，整条 sendMessage 失败。
    //
    // Q2TG 的做法（ForwardService.ts:197）：普通 url 按钮 + 小程序深链
    // `${CRV_VIEWER_APP}?startapp=${hash}`；群里也能用，因为只是普通链接。
    const sender = new TelegramSender(mockInstance)
    const content: any = {
      type: 'forward',
      data: {
        id: 'resid-btn',
        messages: [
          { sender: { id: '1', name: '张三' }, content: [{ type: 'text', data: { text: '明天几点集合' } }] },
          { sender: { id: '2', name: '李四' }, content: [{ type: 'text', data: { text: '我带相机' } }] },
          { sender: { id: '3', name: '王五' }, content: [{ type: 'image', data: {} }] },
        ],
      },
    }

    const prevMini = (env as any).TG_MINIAPP_URL
    ;(env as any).TG_MINIAPP_URL = 'https://t.me/qq2tg_bot/record'
    try {
      await sender.sendToTelegram(mockChat, { sender: { id: 'q1', name: 'QQUser' }, content: [content] } as any, { id: 1 }, undefined, '00')
    }
    finally {
      ;(env as any).TG_MINIAPP_URL = prevMini
    }

    const [text, params] = mockChat.sendMessage.mock.calls[0]
    expect(text).toBe('转发的消息记录\n张三: 明天几点集合\n李四: 我带相机\n王五: [图片]\n共 3 条')
    const button = params.replyMarkup.buttons[0][0]
    // 判别式必须写全，缺了会抛 MtArgumentError
    expect(button.type).toBe('url')
    expect(button.url).toBe('https://t.me/qq2tg_bot/record?startapp=1')
  })

  it('falls back to the local chatRecord url when TG_MINIAPP_URL is not configured', async () => {
    const sender = new TelegramSender(mockInstance)
    const content: any = {
      type: 'forward',
      data: {
        id: 'resid-fallback',
        messages: [{ sender: { id: '1', name: '张三' }, content: [{ type: 'text', data: { text: '明天几点集合' } }] }],
      },
    }

    const prevMini = (env as any).TG_MINIAPP_URL
    ;(env as any).TG_MINIAPP_URL = undefined
    try {
      await sender.sendToTelegram(mockChat, { sender: { id: 'q1', name: 'QQUser' }, content: [content] } as any, { id: 1 }, undefined, '00')
    }
    finally {
      ;(env as any).TG_MINIAPP_URL = prevMini
    }

    expect(mockChat.sendMessage).toHaveBeenCalledTimes(1)
    const button = mockChat.sendMessage.mock.calls[0][1].replyMarkup.buttons[0][0]
    expect(button.type).toBe('url')
    expect(button.url).toBe('http://napgram-dev:8080/chatRecord?tgWebAppStartParam=1&uuid=1')
  })

  it('labels the button "📃查看" like Q2TG', async () => {
    const sender = new TelegramSender(mockInstance)
    const content: any = {
      type: 'forward',
      data: {
        id: 'resid-label',
        messages: [{ sender: { id: '1', name: '张三' }, content: [{ type: 'text', data: { text: '明天几点集合' } }] }],
      },
    }
    await sender.sendToTelegram(mockChat, { sender: { id: 'q1', name: 'QQUser' }, content: [content] } as any, { id: 1 }, undefined, '00')

    const button = mockChat.sendMessage.mock.calls[0][1].replyMarkup.buttons[0][0]
    expect(button.text).toBe('📃查看')
  })

  it('keeps the brief when both button attempts throw', async () => {
    // 三跳降级：url 按钮 → 无按钮 → 切分简报。前两跳都失败也要把简报发出去。
    const sender = new TelegramSender(mockInstance)
    mockChat.sendMessage
      .mockRejectedValueOnce(new Error('MT_BUTTON_INVALID'))
      .mockRejectedValueOnce(new Error('MT_BUTTON_INVALID'))

    const content: any = {
      type: 'forward',
      data: {
        id: 'resid-retry',
        messages: [{ sender: { id: '1', name: '张三' }, content: [{ type: 'text', data: { text: '明天几点集合' } }] }],
      },
    }
    await sender.sendToTelegram(mockChat, { sender: { id: 'q1', name: 'QQUser' }, content: [content] } as any, { id: 1 }, undefined, '00')

    // 第 1 跳 url 按钮被拒、第 2 跳无按钮被拒、第 3 跳切分简报接管
    expect(mockChat.sendMessage).toHaveBeenCalledTimes(3)
    const [text, params] = mockChat.sendMessage.mock.calls[2]
    expect(text).toBe('转发的消息记录\n张三: 明天几点集合\n共 1 条')
    expect(params.replyMarkup).toBeUndefined()
  })

  it('keeps the brief when writing the web entry row fails', async () => {
    // 主键默认值/外键有毛病时 db.insert 会抛：正文不能跟着一起没
    ;(db.insert as any).mockImplementationOnce(() => ({
      values: mock(() => ({
        returning: mock().mockRejectedValue(new Error('null value in column "id"')),
      })),
    }))

    const sender = new TelegramSender(mockInstance)
    const content: any = {
      type: 'forward',
      data: {
        id: 'resid-nodb',
        messages: [{ sender: { id: '1', name: '张三' }, content: [{ type: 'text', data: { text: '明天几点集合' } }] }],
      },
    }
    await sender.sendToTelegram(mockChat, { sender: { id: 'q1', name: 'QQUser' }, content: [content] } as any, { id: 1 }, undefined, '00')

    const [text, params] = mockChat.sendMessage.mock.calls[0]
    expect(text).toBe('转发的消息记录\n张三: 明天几点集合\n共 1 条')
    // 没有 uuid 就没有按钮，但正文照发
    expect(params.replyMarkup).toBeUndefined()
  })

  it('keeps the brief when insert returning() yields no row', async () => {
    ;(db.insert as any).mockImplementationOnce(() => ({
      values: mock(() => ({
        returning: mock().mockResolvedValue([]),
      })),
    }))

    const sender = new TelegramSender(mockInstance)
    const content: any = {
      type: 'forward',
      data: {
        id: 'resid-empty-row',
        messages: [{ sender: { id: '1', name: '张三' }, content: [{ type: 'text', data: { text: '明天几点集合' } }] }],
      },
    }
    await sender.sendToTelegram(mockChat, { sender: { id: 'q1', name: 'QQUser' }, content: [content] } as any, { id: 1 }, undefined, '00')

    expect(String(mockChat.sendMessage.mock.calls[0][0])).toContain('转发的消息记录')
  })

  it('degrades to the readable placeholder when get_forward_msg rejects and logs a single-line warning without creating a dead DB row', async () => {
    const qqClient = { getForwardMsg: mock().mockRejectedValue(new Error('get_forward_msg failed')) }
    const sender = new TelegramSender({ ...mockInstance, qqClient } as any)
    const warnSpy = spyOn((sender as any).logger, 'warn')
    const content: any = { type: 'forward', data: { id: 'resid-2', messages: [] } }

    await sender.sendToTelegram(mockChat, { sender: { id: 'q1', name: 'QQUser' }, content: [content] } as any, { id: 1 }, undefined, '00')

    expect(db.insert).not.toHaveBeenCalled()
    expect(mockChat.sendMessage).toHaveBeenCalledWith('[转发消息] 内容无法获取', { linkPreview: { disable: true } })
    expect(content.data.messages).toEqual([])
    expect(warnSpy).toHaveBeenCalledWith('[Forward] get_forward_msg failed for resid-2: get_forward_msg failed')
  })

  it('degrades to the readable placeholder when get_forward_msg returns nothing without attaching a broken button', async () => {
    const qqClient = { getForwardMsg: mock().mockResolvedValue([]) }
    const sender = new TelegramSender({ ...mockInstance, qqClient } as any)

    await sender.sendToTelegram(mockChat, { sender: { id: 'q1', name: 'QQUser' }, content: [{ type: 'forward', data: { id: 'resid-3', messages: [] } }] } as any, { id: 1 }, undefined, '00')

    expect(db.insert).not.toHaveBeenCalled()
    expect(mockChat.sendMessage).toHaveBeenCalledWith('[转发消息] 内容无法获取', { linkPreview: { disable: true } })
  })

  it('falls back to inline data.content or data.nodes when get_forward_msg yields empty or rejects', async () => {
    const qqClient = { getForwardMsg: mock().mockResolvedValue([]) }
    const sender = new TelegramSender({ ...mockInstance, qqClient } as any)
    const contentFromInlineContent: any = {
      type: 'forward',
      data: {
        id: 'resid-inline-1',
        messages: [],
        content: [
          { user_id: 111, nickname: '张三', message: [{ type: 'text', text: '内联内容A' }] },
        ],
      },
    }

    await sender.sendToTelegram(mockChat, { sender: { id: 'q1', name: 'QQUser' }, content: [contentFromInlineContent] } as any, { id: 1 }, undefined, '00')
    expect(db.insert).toHaveBeenCalledTimes(1)
    expect(String(mockChat.sendMessage.mock.calls[0][0])).toContain('张三: 内联内容A')

    mockChat.sendMessage.mockClear()
    const rejectingClient = { getForwardMsg: mock().mockRejectedValue(new Error('timeout')) }
    const sender2 = new TelegramSender({ ...mockInstance, qqClient: rejectingClient } as any)
    const contentFromInlineNodes: any = {
      type: 'forward',
      data: {
        id: 'resid-inline-2',
        messages: [],
        nodes: [
          { user_id: 222, nickname: '李四', message: [{ type: 'text', text: '内联节点B' }] },
        ],
      },
    }
    await sender2.sendToTelegram(mockChat, { sender: { id: 'q1', name: 'QQUser' }, content: [contentFromInlineNodes] } as any, { id: 1 }, undefined, '00')
    expect(String(mockChat.sendMessage.mock.calls[0][0])).toContain('李四: 内联节点B')
  })

  it('prefixes the nickname with a colour dot and drops the QQ number', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: '123456789', name: '张三' },
      content: [{ type: 'text', data: { text: 'hi' } }],
    }

    // flags=1 关掉富头，昵称以纯文本形式出现
    await sender.sendToTelegram(mockChat, msg, { flags: 1 }, undefined, '10')

    const text = String(mockChat.sendMessage.mock.calls[0][0])
    expect(text).toBe('🔴张三:\nhi')
    expect(text).not.toContain('123456789')
    expect(text).not.toContain('(123456789)')
  })

  it('sendToTelegram handles location message', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'location', data: { latitude: 1, longitude: 2 } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'geo' }), expect.any(Object))
  })

  it('sendToTelegram sends venue when location has title', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'location', data: { latitude: 1, longitude: 2, title: 'Place', address: 'Addr' } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'venue' }), expect.any(Object))
  })

  it('sendMediaToTG sends placeholder when file missing', async () => {
    const sender = new TelegramSender(mockInstance)
    const content: any = { type: 'file', data: { file: 'missing', filename: 'report.txt' } }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('missing')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue(undefined)

    const result = await (sender as any).sendMediaToTG(mockChat, '', content)

    expect(mockChat.sendMessage).toHaveBeenCalledWith('[文件不可用] report.txt', expect.any(Object))
    expect(mockChat.client.sendMedia).not.toHaveBeenCalled()
    expect(result).toEqual({ id: 123 })
  })

  it('sendMediaToTG retries without ttlSeconds when sendMedia fails', async () => {
    const sender = new TelegramSender(mockInstance)
    const content: any = { type: 'image', data: { file: '/tmp/test.jpg' } }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('/tmp/test.jpg')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('img'), fileName: 'test.jpg' })
    spyOn((sender as any).fileNormalizer, 'isGifMedia').mockReturnValue(false)

    const ttlValues: Array<number | undefined> = []
    mockChat.client.sendMedia.mockImplementation((_chatId: any, mediaInput: any) => {
      ttlValues.push(mediaInput.ttlSeconds)
      if (ttlValues.length === 1)
        return Promise.reject(new Error('fail'))
      return Promise.resolve({ id: 999 })
    })

    const prevTtl = env.TG_MEDIA_TTL_SECONDS
    env.TG_MEDIA_TTL_SECONDS = 5 as any
    try {
      await (sender as any).sendMediaToTG(mockChat, 'head', content)
    }
    finally {
      env.TG_MEDIA_TTL_SECONDS = prevTtl as any
    }

    expect(mockChat.client.sendMedia).toHaveBeenCalledTimes(2)
    expect(ttlValues).toEqual([5, undefined])
  })

  it('sendToTelegram sends forward without WEB_ENDPOINT', async () => {
    const sender = new TelegramSender(mockInstance)
    const prevEndpoint = env.WEB_ENDPOINT
    env.WEB_ENDPOINT = '' as any
    try {
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{
          type: 'forward',
          data: {
            id: 'f1',
            messages: [{ sender: { id: '1', name: '张三' }, content: [{ type: 'text', data: { text: 'hello' } }] }],
          },
        }],
      }
      await sender.sendToTelegram(mockChat, msg, { id: 1 }, undefined, '00')
      expect(mockChat.sendMessage).toHaveBeenCalledWith(expect.stringContaining('未配置 WEB_ENDPOINT'), expect.any(Object))
    }
    finally {
      env.WEB_ENDPOINT = prevEndpoint as any
    }
  })

  it('sendToTelegram keeps the brief when the web entry row cannot be created', async () => {
    const sender = new TelegramSender(mockInstance)
    ;(db.insert as any).mockReturnValue({
      values: mock(() => ({
        returning: mock().mockRejectedValue(new Error('fail')),
      })),
    } as any)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'forward', data: { id: 'f1', messages: ['m1'] } }],
    }
    await sender.sendToTelegram(mockChat, msg, { id: 1 }, undefined, '00')
    // 以前 insert 一失败就退回 `[转发消息x1]`：正文（简报）连同按钮一起没了。
    // 现在插入只是给按钮换 uuid，失败就不带按钮，简报照发。
    expect(String(mockChat.sendMessage.mock.calls[0][0])).toBe('转发的消息记录\n未知用户: m1\n共 1 条')
    expect(mockChat.sendMessage.mock.calls[0][1].replyMarkup).toBeUndefined()
  })

  it('sendToTelegram sends rich header for audio message', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'audio', data: { file: 'aud.amr' } }],
    }
    // Mock normalize
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('aud'), fileName: 'aud.ogg' })
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: bytesFromUtf8('voice') })

    // Setup Rich Header environment
    const pair = { apiKey: 'key', flags: 0 }

    // Create spy for richHeaderBuilder
    const buildUrlSpy = spyOn((sender as any).richHeaderBuilder, 'generateRichHeaderUrl').mockReturnValue('http://header.url')
    const applyHeaderSpy = spyOn((sender as any).richHeaderBuilder, 'applyRichHeader').mockReturnValue({ text: 'Rich', params: {} })

    await sender.sendToTelegram(mockChat, msg, pair, undefined, '10') // nickname '10' enables rich header if env present

    expect(buildUrlSpy).toHaveBeenCalled()
    // 卡片那条的正文是可见的类型文案（身份在卡片里，正文不再写一遍昵称）
    expect(applyHeaderSpy).toHaveBeenCalledWith('[发送了语音]', 'http://header.url')

    // 两条结构：卡片单独一条（身份），语音一条（caption 里不再有 `🔴昵称:`）
    expect(mockChat.sendMessage).toHaveBeenCalledTimes(1)
    expect(mockChat.client.sendMedia).toHaveBeenCalledTimes(1)
    const params = mockChat.client.sendMedia.mock.calls[0][2]
    expect(params.caption).toBeUndefined()
  })

  it('handles rich header failure gracefully', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'audio', data: { file: 'aud.amr' } }],
    }
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('aud'), fileName: 'aud.ogg' })
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: bytesFromUtf8('voice') })

    const pair = { apiKey: 'key', flags: 0 }
    spyOn((sender as any).richHeaderBuilder, 'generateRichHeaderUrl').mockReturnValue('http://header.url')
    spyOn((sender as any).richHeaderBuilder, 'applyRichHeader').mockReturnValue({ text: 'Rich', params: {} })

    // Mock header send failure
    mockChat.sendMessage.mockRejectedValueOnce(new Error('Header fail'))

    await sender.sendToTelegram(mockChat, msg, pair, undefined, '10')

    // Media should still be sent
    expect(mockChat.client.sendMedia).toHaveBeenCalled()
  })

  it('handles local file path in media', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: '/local/path/img.png' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('/local/path/img.png')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('img'), fileName: 'img.png' })
    spyOn((sender as any).fileNormalizer, 'isGifMedia').mockReturnValue(false)

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia).toHaveBeenCalled()
    const mediaInput = mockChat.client.sendMedia.mock.calls[0][1]
    expect(mediaInput.fileName).toBe('img.png')
  })

  it('sends gif bytes as a real TG animation (video + isAnimated, not document)', async () => {
    // mtcute 0.32.7 没有 InputMediaAnimation：type:'animation' 会掉进 document 兜底分支，
    // 官方 animation 形态是 { type:'video', isAnimated:true }（factories.js:1）。
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: 'anim.gif' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('anim.gif')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('gif'), fileName: 'anim.gif', fileMime: 'image/gif' })
    spyOn((sender as any).fileNormalizer, 'isGifMedia').mockReturnValue(true)
    const convertSpy = spyOn((sender as any), 'toAnimationMedia').mockResolvedValue({
      data: bytesFromUtf8('mp4'),
      mime: 'video/mp4',
      width: 256,
      height: 128,
      duration: 3,
    })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(convertSpy).toHaveBeenCalledTimes(1)
    expect(mockChat.client.sendMedia).toHaveBeenCalledTimes(1)
    expect(mockChat.client.sendMedia.mock.calls[0][1]).toEqual(expect.objectContaining({
      type: 'video',
      isAnimated: true,
      fileMime: 'video/mp4',
      fileName: 'anim.mp4',
      width: 256,
      height: 128,
      duration: 3,
    }))
  })

  it('sends png/jpeg as photo, not animation', async () => {
    const sender = new TelegramSender(mockInstance)
    const pngBytes = Uint8Array.from(atob(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    ), char => char.charCodeAt(0))
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: 'still.png' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('still.png')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: pngBytes, fileName: 'still.png', fileMime: 'image/png' })
    const convertSpy = spyOn((sender as any), 'toAnimationMedia')

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(convertSpy).not.toHaveBeenCalled()
    expect(mockChat.client.sendMedia.mock.calls[0][1]).toEqual(expect.objectContaining({ type: 'photo' }))
    expect(mockChat.client.sendMedia.mock.calls[0][1].isAnimated).toBeUndefined()
  })

  it('skips the photo tier for images over 10MB and sends document directly', async () => {
    const sender = new TelegramSender(mockInstance)
    const warnSpy = spyOn((sender as any).logger, 'warn')
    const huge = new Uint8Array(10 * 1024 * 1024 + 1)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: 'huge.png' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('huge.png')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: huge, fileName: 'huge.png', fileMime: 'image/png' })
    spyOn((sender as any).fileNormalizer, 'isGifMedia').mockReturnValue(false)
    const photoCompatibleSpy = spyOn((sender as any).fileNormalizer, 'ensureTelegramPhotoCompatible')

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    // 一次 sendMedia：document；photo 档连 build 都没跑
    expect(mockChat.client.sendMedia.mock.calls.map(call => call[1].type)).toEqual(['document'])
    expect(photoCompatibleSpy).not.toHaveBeenCalled()
    expect(warnSpy.mock.calls.some(call => String(call[0]).includes('体积') && String(call[0]).includes('10MB'))).toBe(true)
  })

  it('skips the photo tier when width/height ratio exceeds 20:1', async () => {
    const sender = new TelegramSender(mockInstance)
    const warnSpy = spyOn((sender as any).logger, 'warn')
    const onePixel = Uint8Array.from(atob(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    ), char => char.charCodeAt(0))
    const wide = new Transformer(onePixel)
    wide.resize(2100, 100)
    const widePng = new Uint8Array(await wide.png())
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: 'wide.png' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('wide.png')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: widePng, fileName: 'wide.png', fileMime: 'image/png' })
    spyOn((sender as any).fileNormalizer, 'isGifMedia').mockReturnValue(false)

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia.mock.calls.map(call => call[1].type)).toEqual(['document'])
    expect(warnSpy.mock.calls.some(call => String(call[0]).includes('宽高比'))).toBe(true)
  })

  it('skips the photo tier when width + height exceeds 10000', async () => {
    const sender = new TelegramSender(mockInstance)
    const warnSpy = spyOn((sender as any).logger, 'warn')
    const onePixel = Uint8Array.from(atob(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    ), char => char.charCodeAt(0))
    const tall = new Transformer(onePixel)
    // 501 x 9600：比例 19.2（未越界），但 w+h = 10101 > 10000
    tall.resize(501, 9600)
    const tallPng = new Uint8Array(await tall.png())
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: 'tall.png' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('tall.png')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: tallPng, fileName: 'tall.png', fileMime: 'image/png' })
    spyOn((sender as any).fileNormalizer, 'isGifMedia').mockReturnValue(false)

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia.mock.calls.map(call => call[1].type)).toEqual(['document'])
    expect(warnSpy.mock.calls.some(call => String(call[0]).includes('宽+高'))).toBe(true)
  })

  it('keeps the photo tier when dimensions cannot be read', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: 'unknown.bin' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('unknown.bin')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('not-an-image'), fileName: 'unknown.bin', fileMime: 'application/octet-stream' })
    spyOn((sender as any).fileNormalizer, 'isGifMedia').mockReturnValue(false)

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia.mock.calls.map(call => call[1].type)).toEqual(['photo'])
  })

  it('falls back to document and warns only when animation and photo both fail', async () => {
    const sender = new TelegramSender(mockInstance)
    const warnSpy = spyOn((sender as any).logger, 'warn')
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: 'anim.gif' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('anim.gif')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('gif'), fileName: 'anim.gif', fileMime: 'image/gif' })
    spyOn((sender as any).fileNormalizer, 'isGifMedia').mockReturnValue(true)
    spyOn((sender as any), 'toAnimationMedia').mockRejectedValue(new Error('ffmpeg missing'))
    spyOn((sender as any), 'toStaticFrame').mockRejectedValue(new Error('no keyframe'))

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    const marks = mockChat.client.sendMedia.mock.calls.map(call => call[1].type)
    expect(marks).toEqual(['document'])
    expect(mockChat.client.sendMedia.mock.calls[0][1]).toEqual(expect.objectContaining({
      type: 'document',
      fileName: 'anim.gif',
    }))
    expect(warnSpy.mock.calls.some(call => String(call[0]).includes('降级为 document'))).toBe(true)
  })

  it('handles video source failure', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'video', data: { file: 'bad.mp4' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('bad.mp4')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue(undefined)

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia).not.toHaveBeenCalled()
    // Error is logged and swallowed in sendToTelegram loop, but sendMediaToTG returns null
  })

  it('handles image source failure', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: 'bad.jpg' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('bad.jpg')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue(undefined)

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia).not.toHaveBeenCalled()
  })

  it('handles empty header in sendMediaToTG gracefully', async () => {
    const sender = new TelegramSender(mockInstance)
    const content: any = { type: 'audio', data: { file: 'aud.amr' } }

    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('aud'), fileName: 'aud.ogg' })
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: bytesFromUtf8('voice') })
    spyOn((sender as any).richHeaderBuilder, 'applyRichHeader').mockReturnValue({ text: '   ', params: {} }) // empty text

    await (sender as any).sendMediaToTG(mockChat, 'header_present_but_returns_empty', content)

    // Media sent, but caption is empty, sendMessage is not called in sendMediaToTG for header
    expect(mockChat.client.sendMedia).toHaveBeenCalled()
    const callArgs = mockChat.client.sendMedia.mock.calls[0][1]
    expect(callArgs.caption).toBeUndefined()
  })

  it('handles audio source failure', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'audio', data: { file: 'bad.amr' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('bad.amr')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue(undefined)

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia).not.toHaveBeenCalled()
  })

  it('routes to specific topic via replyTo when tgThreadId provided', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: 'threaded' } }],
    }
    const pair = { tgThreadId: '999' }

    await sender.sendToTelegram(mockChat, msg, pair, undefined, '00')

    expect(mockChat.sendMessage).toHaveBeenCalledWith(
      'threaded',
      expect.objectContaining({ replyTo: 999 }),
    )
  })

  it('normalizes bigint tgThreadId for Telegram topic sends', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: 'topic message' } }],
    }
    const pair = { tgThreadId: 363n }

    await sender.sendToTelegram(mockChat, msg, pair, undefined, '00')

    expect(mockChat.sendMessage).toHaveBeenCalledWith(
      'topic message',
      expect.objectContaining({ replyTo: 363 }),
    )
    expect(mockChat.sendMessage).toHaveBeenCalledWith(
      'topic message',
      expect.not.objectContaining({ replyTo: 363n }),
    )
  })
  it('handles dice fallback failure', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'dice', data: { emoji: '🎉', value: 3 } }],
    }

    // Mock sendMessage failure
    mockChat.sendMessage.mockRejectedValueOnce(new Error('Fallback fail'))

    await expect(sender.sendToTelegram(mockChat, msg, {}, undefined, '00')).rejects.toThrow('Fallback fail')
  })

  it('handles sendMedia non-ttl failure', async () => {
    const sender = new TelegramSender(mockInstance)
    const content: any = { type: 'image', data: { file: '/tmp/test.jpg' } }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('/tmp/test.jpg')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('img'), fileName: 'test.jpg' })

    mockChat.client.sendMedia.mockRejectedValueOnce(new Error('Fatal error'))

    await (sender as any).sendMediaToTG(mockChat, 'head', content)
    // Error logged
    // No throw because sendMediaToTG catches it and logs it, returning null
  })

  it('handles forward message fallback when no id', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'forward', data: { text: 'fwd text' } }], // No ID
    }
    await sender.sendToTelegram(mockChat, msg, { id: 1 }, undefined, '00')
    expect(mockChat.sendMessage).toHaveBeenCalledWith('[转发消息]', expect.any(Object))
    expect(db.insert).not.toHaveBeenCalled()
  })

  it('sendToTelegram handles file message successfully', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'file', data: { file: 'doc.pdf', filename: 'doc.pdf' } }],
    }
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('doc'), fileName: 'doc.pdf' })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'document', fileName: 'doc.pdf' }), expect.any(Object))
  })

  it('flushes text before image content', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: 'Look at this:' } },
        { type: 'image', data: { file: '/tmp/photo.jpg' } },
      ],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('/tmp/photo.jpg')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('img'), fileName: 'photo.jpg' })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    // 「字在前」并进图片 caption：1 个气泡，invert 保证文字在上、图片在下
    expect(mockChat.sendMessage).not.toHaveBeenCalled()
    expect(mockChat.client.sendMedia).toHaveBeenCalled()
    const params = mockChat.client.sendMedia.mock.calls[0][2]
    expect(params.caption).toBe('Look at this:')
    expect(params.invert).toBe(true)
  })

  it('handles audio content', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'audio', data: { file: '/tmp/audio.mp3' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('/tmp/audio.mp3')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('audio'), fileName: 'audio.mp3' })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    // Audio goes through mediaSender which determines the actual type
    expect(mockChat.client.sendMedia).toHaveBeenCalled()
  }, 15_000)

  it('handles location content', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'location', data: { latitude: 30.5, longitude: 120.1, title: 'Home' } }],
    }

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia).toHaveBeenCalled()
  })

  it('handles forward content with text before it', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: 'Check this:' } },
        { type: 'forward', data: { messages: [{ userId: '1', userName: 'User', segments: [{ type: 'text', data: { text: 'fwd' } }] }] } },
      ],
    }

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    // Text should be sent first, then forward
    expect(mockChat.sendMessage).toHaveBeenCalled()
  })

  it('handles default content type', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'sticker', data: { emoji: '😊' } }],
    }

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    // Default type renders as text
    expect(mockChat.sendMessage).toHaveBeenCalled()
  })

  it('preserves lastSent when sendMediaGroup returns null', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: 'initial' } },
        { type: 'image', data: { file: bytesFromUtf8('img') } },
        { type: 'video', data: { file: bytesFromUtf8('vid') } },
      ],
    }
    mockChat.sendMessage.mockResolvedValueOnce({ id: 'text-msg' })
    const sendMediaGroupSpy = spyOn((sender as any).mediaSender, 'sendMediaGroup').mockResolvedValue(null)

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(sendMediaGroupSpy).toHaveBeenCalled()
    // 文本并进相册 caption：不再额外单发一条
    expect(String(sendMediaGroupSpy.mock.calls[0][2])).toBe('initial')
    expect(mockChat.sendMessage).not.toHaveBeenCalled()
  })

  it('handles error when sending file placeholder fails', async () => {
    const sender = new TelegramSender(mockInstance)
    const content: any = { type: 'file', data: { file: 'missing', filename: 'report.txt' } }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('missing')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue(undefined)

    // Mock chat.sendMessage to fail
    mockChat.sendMessage.mockRejectedValueOnce(new Error('Placeholder failed'))

    const result = await (sender as any).sendMediaToTG(mockChat, '', content)

    expect(mockChat.sendMessage).toHaveBeenCalledWith('[文件不可用] report.txt', expect.any(Object))
    expect(result).toBeNull()
  })

  it('keeps reply content as text when there is no reply target', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'reply', data: { messageId: '1' } },
        { type: 'text', data: { text: 'body' } },
      ],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    const sent = mockChat.sendMessage.mock.calls[0][0]
    expect(String(sent)).toContain('body')
  })

  it('drops reply content when replying to a message', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'reply', data: { messageId: '1' } },
        { type: 'text', data: { text: 'body' } },
      ],
    }
    await sender.sendToTelegram(mockChat, msg, {}, 42, '00')
    const sent = mockChat.sendMessage.mock.calls[0][0]
    expect(String(sent)).not.toContain('reply')
  })

  it('suppresses media placeholder texts', async () => {
    // 占位符哨兵是内部字段 data.placeholder：正文恰好写「[图片]」不再被吞
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: '[图片]', placeholder: true } }],
    }
    const result = await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.sendMessage).not.toHaveBeenCalled()
    expect(result).toBeNull()
  })

  it('warns with the message id when the body comes out empty (no silent drop)', async () => {
    // 以前这条路是完全静默的：返回 null，调用方 `if (sentMsg)` 没有 else。
    const sender = new TelegramSender(mockInstance)
    const warnSpy = spyOn((sender as any).logger, 'warn')
    const msg: any = {
      id: 'qq-empty-body-1',
      chat: { id: '20002', type: 'group' },
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: '[图片]', placeholder: true } }],
    }

    const result = await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.sendMessage).not.toHaveBeenCalled()
    expect(result).toBeNull()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('空正文'))
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('qq-empty-body-1'))
  })

  it('does not cry "空正文" after a voice note was actually sent', async () => {
    // 线上 2026-12-01T17:00:31Z（qqMsgId=1810594925, types=audio）：语音明明发出去了
    // （DEBUG `QQ message 1810594925 -> TG -1006010789213 (id: 3719)`），收尾却把整条
    // 记成「空正文，未发送任何内容」—— 语音分支不写 textParts，旧判据必然误报。
    const sender = new TelegramSender(mockInstance)
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('/tmp/a.amr')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('amr'), fileName: 'a.amr' })
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: bytesFromUtf8('ogg'), duration: 1 })
    const warnSpy = spyOn((sender as any).logger, 'warn')

    const msg: any = {
      id: 'qq-voice-1',
      chat: { id: '20002', type: 'group' },
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'audio', data: { file: 'a.amr' } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia).toHaveBeenCalled()
    const warnText = warnSpy.mock.calls.map((call: any[]) => call.map(String).join(' ')).join(' | ')
    expect(warnText).not.toContain('空正文')
  })

  it('sends the "[语音获取失败]" placeholder and still stays quiet about the body', async () => {
    // 取不到语音时占位文本必须真的发出去（文案在 `qqMediaFetch.AUDIO_FETCH_FAILED_TEXT`），
    // 而且不能被 `data.placeholder` 哨兵吃掉 —— 语音分支没有这个判断，这里钉住它。
    const sender = new TelegramSender(mockInstance)
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockRejectedValue(new Error('No audio source available'))
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue(undefined)
    const warnSpy = spyOn((sender as any).logger, 'warn')

    const msg: any = {
      id: 'qq-voice-2',
      chat: { id: '20002', type: 'group' },
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'audio', data: { file: 'a.amr' } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    const sentTexts = mockChat.sendMessage.mock.calls.map((call: any[]) => String(call[0]))
    expect(sentTexts).toContain('[语音获取失败]')
    const warnText = warnSpy.mock.calls.map((call: any[]) => call.map(String).join(' ')).join(' | ')
    expect(warnText).not.toContain('空正文')
  })

  it('keeps a user-typed "[图片]" instead of swallowing it as a placeholder', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: '[图片]' } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.sendMessage).toHaveBeenCalledWith('[图片]', expect.any(Object))
  })

  it('splits an over-limit text into ordered chunks (4000 stays one, 4200 splits)', async () => {
    const sender = new TelegramSender(mockInstance)
    const sent: string[] = []
    mockChat.sendMessage.mockImplementation((text: string) => {
      sent.push(text)
      return Promise.resolve({ id: 700 + sent.length })
    })

    await sender.sendToTelegram(
      mockChat,
      { sender: { id: 'q1', name: 'QQUser' }, content: [{ type: 'text', data: { text: 'a'.repeat(4000) } }] } as any,
      {},
      undefined,
      '00',
    )
    expect(sent).toHaveLength(1) // 4000 < 4096：不切

    sent.length = 0
    mockChat.sendMessage.mockClear()
    await sender.sendToTelegram(
      mockChat,
      { sender: { id: 'q1', name: 'QQUser' }, content: [{ type: 'text', data: { text: 'b'.repeat(4200) } }] } as any,
      {},
      42,
      '00',
    )
    // 4200 超限：以前 400 MESSAGE_TOO_LONG 整条丢，现在切成两段串行发完
    expect(sent).toHaveLength(2)
    expect(sent.join('')).toBe('b'.repeat(4200))
    expect(sent[0].length).toBeLessThanOrEqual(4096)
    // replyTo 只挂第一段（续篇再挂就是两条「回复同一条消息」）
    expect(mockChat.sendMessage.mock.calls[0][1].replyTo).toBe(42)
    expect(mockChat.sendMessage.mock.calls[1][1].replyTo).toBeUndefined()
  })

  it('keeps emoji intact when a long text has to be split', async () => {
    const sender = new TelegramSender(mockInstance)
    const text = '文😀'.repeat(2100) // 4200 码点 / 6300 个 UTF-16 码元
    const sent: string[] = []
    mockChat.sendMessage.mockImplementation((chunk: string) => {
      sent.push(chunk)
      return Promise.resolve({ id: 900 + sent.length })
    })

    await sender.sendToTelegram(
      mockChat,
      { sender: { id: 'q1', name: 'QQUser' }, content: [{ type: 'text', data: { text } }] } as any,
      {},
      undefined,
      '00',
    )

    expect(sent.length).toBeGreaterThan(1)
    expect(sent.join('')).toBe(text)
    // 劈开代理对会留下孤立的半对（U+D83D 后没有 U+DE00…），正文里不该出现
    expect(sent.some(chunk => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(chunk))).toBe(false)
    expect(sent.every(chunk => chunk.length <= 4096)).toBe(true)
  })

  it('re-splits a chunk the server still rejects as too long', async () => {
    const sender = new TelegramSender(mockInstance)
    const text = 'c'.repeat(4200)
    const sent: string[] = []
    let attempts = 0
    mockChat.sendMessage.mockImplementation((chunk: string) => {
      // 第一次投递被判超长（mtcute 抛 TL 侧的 MESSAGE_TOO_LONG，Bot API 叫 TEXT_TOO_LONG）
      if (attempts++ === 0)
        return Promise.reject(Object.assign(new Error('MESSAGE_TOO_LONG'), { code: 400 }))
      sent.push(chunk)
      return Promise.resolve({ id: 1000 + sent.length })
    })

    await sender.sendToTelegram(
      mockChat,
      { sender: { id: 'q1', name: 'QQUser' }, content: [{ type: 'text', data: { text } }] } as any,
      {},
      undefined,
      '00',
    )

    // 被判超长的那段砍半重发，整条内容仍然完整落地
    expect(sent.join('')).toBe(text)
    expect(sent[0].length).toBe(2048)
    expect(sent[1].length).toBe(2048)
  })

  it('flushes the album and sends following text as its own message (no caption under media)', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'image', data: { file: bytesFromUtf8('img') } },
        { type: 'text', data: { text: 'caption text' } },
      ],
    }
    const calls: any[][] = []
    spyOn((sender as any).mediaSender, 'sendMediaGroup').mockImplementation((...args: any[]) => {
      calls.push([args[0], [...(args[1] as any[])], ...args.slice(2)])
      return Promise.resolve({ id: 7 }) as any
    })
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    // 「图在前、字在后」并成 1 条：文字进相册 caption（图片在上、文字在下），不再单发
    expect(calls).toHaveLength(1)
    expect(calls[0][1]).toEqual([msg.content[0]])
    expect(calls[0][2]).toBe('caption text')
    expect(calls[0][3]).toBe(undefined)
    expect(calls[0][4]).toEqual({})
    // caption 之后只剩 qqMsgId / sendMediaToTG / tgBotDownloader / captionAboveMedia
    expect(calls[0][5]).toBe(msg.id)
    expect(typeof calls[0][6]).toBe('function')
    expect(calls[0][7]).toBeUndefined()
    expect(calls[0][8]).toBe(false)
    expect(calls[0]).toHaveLength(9)
    expect(mockChat.sendMessage).not.toHaveBeenCalled()
  })

  it('flushes pending text before audio, location and dice content', async () => {
    const sender = new TelegramSender(mockInstance)
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('/tmp/a.mp3')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('a'), fileName: 'a.mp3' })
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: bytesFromUtf8('v') })

    const audioMsg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: 'before audio' } },
        { type: 'audio', data: { file: '/tmp/a.mp3' } },
      ],
    }
    await sender.sendToTelegram(mockChat, audioMsg, {}, undefined, '00')
    // 语音挂 caption：正文并进媒体那一条，不再单独发
    expect(String(mockChat.client.sendMedia.mock.calls.at(-1)![2].caption)).toContain('before audio')
    expect(mockChat.sendMessage).not.toHaveBeenCalled()

    mockChat.sendMessage.mockClear()
    const locationMsg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: 'before location' } },
        { type: 'location', data: { latitude: 1, longitude: 2 } },
      ],
    }
    await sender.sendToTelegram(mockChat, locationMsg, {}, undefined, '00')
    // 位置卡片同样带 caption（文字在上、地图在下）
    expect(String(mockChat.client.sendMedia.mock.calls.at(-1)![2].caption)).toContain('before location')
    expect(mockChat.client.sendMedia.mock.calls.at(-1)![2].invert).toBe(true)
    expect(mockChat.sendMessage).not.toHaveBeenCalled()

    mockChat.sendMessage.mockClear()
    const diceMsg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: 'before dice' } },
        { type: 'dice', data: { emoji: '🎲' } },
      ],
    }
    await sender.sendToTelegram(mockChat, diceMsg, {}, undefined, '00')
    expect(mockChat.sendMessage).toHaveBeenCalledWith(expect.stringContaining('before dice'), expect.any(Object))
  })

  it('sends the rich header file action text before the document', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'file', data: { file: bytesFromUtf8('doc'), filename: 'doc.pdf' } }],
    }
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('doc'), fileName: 'doc.pdf' })
    spyOn((sender as any).richHeaderBuilder, 'generateRichHeaderUrl').mockReturnValue('http://header.url')
    const applySpy = spyOn((sender as any).richHeaderBuilder, 'applyRichHeader').mockReturnValue({ text: 'Rich', params: {} })

    await sender.sendToTelegram(mockChat, msg, { apiKey: 'key', flags: 0 }, undefined, '10')

    // 卡片一条（正文 `[发送了文件]`）+ 文档一条（caption 空）：昵称不再重复进正文/caption
    expect(applySpy).toHaveBeenCalledWith('[发送了文件]', 'http://header.url')
    expect(mockChat.sendMessage).toHaveBeenCalledTimes(1)
    expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'document' }), expect.any(Object))
    expect(mockChat.client.sendMedia.mock.calls[0][2].caption).toBeUndefined()
  })

  it('falls back to the raw file/url when resolving media input throws', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'video', data: { file: bytesFromUtf8('vid'), url: 'https://example.invalid/v.mp4' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockRejectedValue(new Error('resolve boom'))
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('vid'), fileName: 'v.mp4' })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'video' }), expect.any(Object))
  })

  describe('native stickers + header placement', () => {
    const pngBytes = Uint8Array.from(atob(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    ), char => char.charCodeAt(0))
    const gifBytes = new Uint8Array([
      ...'GIF89a'.split('').map(c => c.charCodeAt(0)),
      0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
      0x00, 0x00, 0x00, 0xFF, 0xFF, 0xFF,
      0x2C, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
      0x02, 0x02, 0x44, 0x01, 0x00, 0x3B,
    ])

    const ascii = (buf: Uint8Array, start: number, end: number) => new TextDecoder().decode(buf.subarray(start, end))

    it('puts the nickname in the sticker caption instead of burning a second bubble', async () => {
      const sender = new TelegramSender(mockInstance)
      const order: string[] = []
      mockChat.sendMessage.mockImplementation(async () => {
        order.push('text')
        return { id: 11 }
      })
      mockChat.client.sendMedia.mockImplementation(async () => {
        order.push('media')
        return { id: 12 }
      })

      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'sticker', data: { file: pngBytes, emoji: '😊' } }],
      }

      // flags=1 关掉富头，昵称以纯文本形式出现
      await sender.sendToTelegram(mockChat, msg, { flags: 1 }, undefined, '10')

      // 1 个气泡：贴纸不能带 caption，所以带昵称时退成图片，文字随 caption 在上
      expect(order).toEqual(['media'])
      expect(mockChat.sendMessage).not.toHaveBeenCalled()

      const [chatId, mediaInput, params] = mockChat.client.sendMedia.mock.calls[0]
      expect(chatId).toBe(100)
      expect(mediaInput.type).toBe('photo')
      expect(mediaInput.file).toBeInstanceOf(Uint8Array)
      expect(ascii(mediaInput.file, 1, 4)).toBe('PNG')
      const headerText = String(params.caption)
      // 昵称前置 UIN 定色圆点，号码不再挂在昵称后面
      expect(headerText).toContain(`${forwardColorEmoji('q1')}QQUser:`)
      expect(headerText).not.toContain('(q1)')
      // 文字在上、媒体在下
      expect(params.invert).toBe(true)
    })

    it('treats image sub_type stickers as native stickers too', async () => {
      const sender = new TelegramSender(mockInstance)
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'image', data: { file: pngBytes, isSticker: true } }],
      }

      await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

      expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'sticker' }), expect.any(Object))
    })

    it('degrades to a photo and warns when sticker conversion fails', async () => {
      const sender = new TelegramSender(mockInstance)
      const warnSpy = spyOn((sender as any).logger, 'warn')
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'sticker', data: { file: bytesFromUtf8('definitely not an image') } }],
      }

      await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

      expect(mockChat.client.sendMedia).toHaveBeenCalledTimes(1)
      expect(mockChat.client.sendMedia.mock.calls[0][1]).toEqual(expect.objectContaining({ type: 'photo' }))
      expect(warnSpy).toHaveBeenCalled()
    })

    it('keeps animated stickers as animation (video+isAnimated) instead of forcing a webp sticker', async () => {
      const sender = new TelegramSender(mockInstance)
      spyOn((sender as any), 'toAnimationMedia').mockResolvedValue({
        data: bytesFromUtf8('mp4'),
        mime: 'video/mp4',
        width: 1,
        height: 1,
        duration: 1,
      })
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'sticker', data: { file: gifBytes } }],
      }

      await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

      expect(mockChat.client.sendMedia.mock.calls[0][1]).toEqual(expect.objectContaining({
        type: 'video',
        isAnimated: true,
        fileMime: 'video/mp4',
      }))
      expect(mockChat.client.sendMedia.mock.calls[0][1].type).not.toBe('document')
    })

    it('retries as a photo when Telegram rejects the sticker', async () => {
      const sender = new TelegramSender(mockInstance)
      mockChat.client.sendMedia
        .mockRejectedValueOnce(new Error('STICKER_INVALID'))
        .mockResolvedValueOnce({ id: 77 })
      const warnSpy = spyOn((sender as any).logger, 'warn')
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'sticker', data: { file: pngBytes } }],
      }

      await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

      expect(mockChat.client.sendMedia).toHaveBeenCalledTimes(2)
      expect(mockChat.client.sendMedia.mock.calls[0][1].type).toBe('sticker')
      expect(mockChat.client.sendMedia.mock.calls[1][1].type).toBe('photo')
      expect(warnSpy).toHaveBeenCalled()
    })

    it('adds no nickname header at all in TG private chats', async () => {
      const sender = new TelegramSender(mockInstance)
      const privateChat: any = {
        id: 500,
        type: 'user',
        sendMessage: mock().mockResolvedValue({ id: 1 }),
        client: { sendMedia: mock().mockResolvedValue({ id: 2 }) },
      }
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [
          { type: 'text', data: { text: 'hi' } },
          { type: 'image', data: { file: pngBytes } },
        ],
      }

      await sender.sendToTelegram(privateChat, msg, {}, undefined, '10')

      // 私聊：1 条消息，正文并进图片 caption，且不带昵称
      expect(privateChat.sendMessage).not.toHaveBeenCalled()
      expect(privateChat.client.sendMedia).toHaveBeenCalledTimes(1)
      expect(privateChat.client.sendMedia.mock.calls[0][2].caption).toBe('hi')
      expect(String(privateChat.client.sendMedia.mock.calls[0][2].caption)).not.toContain('QQUser')
    })

    it('keeps the header off for a friend pair even though its TG chat is a group', async () => {
      // Personal mode provisions a supergroup for friend pairs, so chat.type is
      // 'supergroup' even though the QQ side is a one-to-one chat.
      const sender = new TelegramSender(mockInstance)
      const groupChat: any = {
        id: -100500,
        chat: { id: -100500, type: 'supergroup' },
        sendMessage: mock().mockResolvedValue({ id: 1 }),
        client: { sendMedia: mock().mockResolvedValue({ id: 2 }) },
      }
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'image', data: { file: pngBytes } }],
      }
      const friendPair: any = { id: 1, qqChatType: 'private', tgChatId: -100500, flags: 0 }

      await sender.sendToTelegram(groupChat, msg, friendPair, undefined, '10')

      const texts = groupChat.sendMessage.mock.calls.map((c: any) => String(c[0]))
      expect(texts.some(t => t.includes('发来一张图片'))).toBe(false)
      expect(texts.some(t => t.includes('QQUser'))).toBe(false)
      // 好友配对连色点都不出（头像/身份在私聊里没有信息量）
      expect(texts.some(t => t.includes(forwardColorEmoji('q1')))).toBe(false)
    })

    it('detects a private chat through the TelegramChat wrapper', async () => {
      // At runtime `chat` is a TelegramChat whose mtcute Chat sits on `.chat`;
      // the header/action card must stay suppressed for that shape too.
      const sender = new TelegramSender(mockInstance)
      const privateChat: any = {
        id: 500,
        chat: { id: 500, type: 'user' },
        sendMessage: mock().mockResolvedValue({ id: 1 }),
        client: { sendMedia: mock().mockResolvedValue({ id: 2 }) },
      }
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'image', data: { file: pngBytes } }],
      }

      await sender.sendToTelegram(privateChat, msg, {}, undefined, '10')

      const texts = privateChat.sendMessage.mock.calls.map((c: any) => String(c[0]))
      expect(texts.some(t => t.includes('发来一张图片'))).toBe(false)
      expect(texts.some(t => t.includes('QQUser'))).toBe(false)
      expect(privateChat.client.sendMedia).toHaveBeenCalledTimes(1)
    })

    it('keeps header card and media in the same forum topic', async () => {
      const sender = new TelegramSender(mockInstance)
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'image', data: { file: pngBytes } }],
      }
      const pair: any = { tgThreadId: '42' }

      await sender.sendToTelegram(mockChat, msg, pair, undefined, '10')

      // 卡片和媒体是两条消息，replyTo（forum topic）各自挂在自己的那条上
      expect(mockChat.sendMessage).toHaveBeenCalledTimes(1)
      expect(mockChat.sendMessage.mock.calls[0][1].replyTo).toBe(42)
      expect(mockChat.client.sendMedia.mock.calls[0][2].replyTo).toBe(42)
    })

    it('sends the rich header card as its own message before the media', async () => {
      const sender = new TelegramSender(mockInstance)
      const order: string[] = []
      mockChat.sendMessage.mockImplementation(async () => {
        order.push('text')
        return { id: 21 }
      })
      mockChat.client.sendMedia.mockImplementation(async () => {
        order.push('media')
        return { id: 22 }
      })
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'sticker', data: { file: pngBytes } }],
      }
      const pair: any = { apiKey: 'k', flags: 0 }

      await sender.sendToTelegram(mockChat, msg, pair, undefined, '10')

      // 两条：先卡片（网页预览承担身份，正文是 `[发送了表情]`），再媒体（caption 里没有昵称头）
      expect(order).toEqual(['text', 'media'])
      const [cardText, cardParams] = mockChat.sendMessage.mock.calls[0]
      expect(String(cardText)).toBe('[发送了表情]')
      expect(String(cardText)).not.toContain(`${forwardColorEmoji('q1')}QQUser:`)
      expect(cardParams.media).toEqual(expect.objectContaining({ type: 'webpage', size: 'small', required: false }))
      const params = mockChat.client.sendMedia.mock.calls[0][2]
      expect(params.caption).toBeUndefined()
      expect(params.media).toBeUndefined()
    })

    it('puts the album nickname in the album caption (one bubble)', async () => {
      const sender = new TelegramSender(mockInstance)
      const groupSpy = spyOn((sender as any).mediaSender, 'sendMediaGroup').mockResolvedValue({ id: 9 })
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [
          { type: 'image', data: { file: pngBytes } },
          { type: 'image', data: { file: pngBytes } },
        ],
      }

      await sender.sendToTelegram(mockChat, msg, { flags: 1 }, undefined, '10')

      // 相册不再单发一条昵称：昵称直接进第一张的 caption，整组 1 个气泡
      expect(mockChat.sendMessage).not.toHaveBeenCalled()
      const albumCaption = String(groupSpy.mock.calls[0][2])
      // 昵称前置 UIN 定色圆点，号码不再挂在昵称后面
      expect(albumCaption).toContain(`${forwardColorEmoji('q1')}QQUser:`)
      expect(albumCaption).not.toContain('(q1)')
      // caption 之后只有 qqMsgId / sendMediaToTG / tgBotDownloader / captionAboveMedia：
      // MediaSender 不再收「文字头」参数，但因退回文字头需置顶 caption（aboveMedia = true）
      expect(groupSpy.mock.calls[0][7]).toBeUndefined()
      expect(groupSpy.mock.calls[0][8]).toBe(true)
      expect(groupSpy.mock.calls[0]).toHaveLength(9)
    })

    it('merges nickname and text into the media caption (one bubble, text above)', async () => {
      const sender = new TelegramSender(mockInstance)
      const groupSpy = spyOn((sender as any).mediaSender, 'sendMediaGroup').mockResolvedValue({ id: 9 })
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [
          { type: 'text', data: { text: 'hello there' } },
          { type: 'image', data: { file: pngBytes } },
        ],
      }

      await sender.sendToTelegram(mockChat, msg, { flags: 1 }, undefined, '10')

      expect(mockChat.sendMessage).not.toHaveBeenCalled()
      const caption = String(groupSpy.mock.calls[0][2])
      expect(caption).toContain(`${forwardColorEmoji('q1')}QQUser:`)
      expect(caption).not.toContain('(q1)')
      expect(caption).toContain('hello there')
      expect(caption.split('\n')[0]).toContain('QQUser:')
    })
  })

  it('sends video content through the media path', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'video', data: { file: bytesFromUtf8('vid') } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue(bytesFromUtf8('vid'))
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('vid'), fileName: 'v.mp4' })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'video', fileName: 'v.mp4' }), expect.any(Object))
  })
})

describe('telegramSender / 图片取不到时必须可见', () => {
  const instance = {
    id: 1,
    flags: 0,
    tgBot: { downloadMedia: mock() },
  } as any
  const chat = {
    id: 100,
    sendMessage: mock().mockResolvedValue({ id: 123 }),
    client: { sendMedia: mock().mockResolvedValue({ id: 456 }) },
  } as any

  it('发送图片时源不可用 → 发 [图片获取失败] 占位，并 warn 带 qqMsgId + 源地址', async () => {
    chat.sendMessage.mockReset()
    chat.sendMessage.mockResolvedValue({ id: 123 })
    chat.client.sendMedia.mockReset()

    const sender = new TelegramSender(instance)
    const content: any = {
      type: 'image',
      data: {
        url: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc.image',
        file: '/app/napcat/tmp/abc.image',
      },
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockRejectedValue(new Error('direct download failed'))
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue(undefined)
    const warnSpy = spyOn((sender as any).logger, 'warn')

    const result = await (sender as any).sendMediaToTG(
      chat,
      '',
      content,
      undefined,
      {},
      'qq-msg-42',
    )

    expect(chat.sendMessage).toHaveBeenCalledWith('[图片获取失败]', expect.any(Object))
    expect(chat.client.sendMedia).not.toHaveBeenCalled()
    expect(result).toBeNull()

    const warnText = warnSpy.mock.calls.map((call: any[]) => call.map(String).join(' ')).join(' | ')
    expect(warnText).toContain('qqMsgId=qq-msg-42')
    expect(warnText).toContain('multimedia.nt.qq.com.cn')
    expect(warnText).toContain('[图片获取失败]')
  })

  it('MediaFetchError 短路直出 [图片获取失败]：不二次下载同一死链，并在 sendToTelegram 中记录占位消息 ID', async () => {
    chat.sendMessage.mockReset()
    chat.sendMessage.mockResolvedValue({ id: 6110 })
    chat.client.sendMedia.mockReset()

    const sender = new TelegramSender(instance)
    const deadUrl = 'https://gxh.vip.qq.com/club/item/parcel/item/48/481e79d112683cc34ced19311e138e0a/raw300.gif'
    const msg: any = {
      id: '1332808535',
      sender: { id: 'q1', name: 'QQUser' },
      content: [{
        type: 'image',
        data: { url: deadUrl, file: deadUrl, isSticker: true },
      }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockRejectedValue(
      new MediaFetchError(`No image source available: ${deadUrl} (404 Not Found)`, { url: deadUrl, elapsedMs: 1214 }),
    )
    const normalizeSpy = spyOn((sender as any).fileNormalizer, 'normalizeInputFile')

    const sent = await sender.sendToTelegram(chat, msg, {}, undefined, '00')

    expect(normalizeSpy).not.toHaveBeenCalled()
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(chat.sendMessage).toHaveBeenCalledWith('[图片获取失败]', expect.any(Object))
    expect(extractSentTelegramMessages(sent).map((m: any) => m.id)).toContain(6110)
  })

  it('reuses cached qq-gif mp4 without hitting remote CDN for repeat mface stickers', async () => {
    chat.sendMessage.mockReset()
    chat.client.sendMedia.mockReset()
    chat.client.sendMedia.mockResolvedValue({ id: 7001 })

    const sender = new TelegramSender(instance)
    const gifUrl = 'https://gxh.vip.qq.com/club/item/parcel/item/0f/0f15181cacf58ed95f3b3da9f765622a/raw300.gif'
    const fakeMp4 = bytesFromUtf8('cached-mp4-bytes')
    const cacheGetSpy = spyOn((sender as any).stickerCache, 'get').mockImplementation(async (key: string, ext: string) => {
      if (key.startsWith('qq-gif-') && ext === '.mp4')
        return fakeMp4
      return undefined
    })
    const resolveSpy = spyOn((sender as any).fileNormalizer, 'resolveMediaInput')

    const msg: any = {
      id: '1007289234',
      sender: { id: '2316954406', name: '槿～辰' },
      content: [{
        type: 'image',
        data: { url: gifUrl, file: gifUrl, isSticker: true },
      }],
    }

    const sent = await sender.sendToTelegram(chat, msg, { qqChatType: 'private' }, undefined, '00')

    expect(cacheGetSpy).toHaveBeenCalled()
    expect(resolveSpy).not.toHaveBeenCalled()
    expect(chat.client.sendMedia).toHaveBeenCalledTimes(1)
    expect(chat.client.sendMedia.mock.calls[0][1]).toEqual(expect.objectContaining({
      type: 'video',
      isAnimated: true,
      file: fakeMp4,
    }))
    expect(chat.sendMessage).not.toHaveBeenCalled()
    expect(extractSentTelegramMessages(sent).map((m: any) => m.id)).toContain(7001)
  })

  it('refuses still thumbnail bytes when forwarding video or .mp4 file segments', async () => {
    chat.sendMessage.mockReset()
    chat.sendMessage.mockResolvedValue({ id: 7002 })
    chat.client.sendMedia.mockReset()

    const sender = new TelegramSender(instance)
    const jpegThumb = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10])
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue(jpegThumb)
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({
      data: jpegThumb,
      fileName: 'thumb.jpg',
      fileMime: 'image/jpeg',
    })

    await sender.sendToTelegram(chat, {
      id: 'v-thumb-1',
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'video', data: { file: 'abc.mp4' } }],
    } as any, { qqChatType: 'private' }, undefined, '00')

    expect(chat.client.sendMedia).not.toHaveBeenCalled()
    expect(chat.sendMessage).toHaveBeenCalledWith('[视频获取失败]', expect.any(Object))

    chat.sendMessage.mockClear()
    chat.client.sendMedia.mockResolvedValue({ id: 7003 })
    const fileSent = await sender.sendToTelegram(chat, {
      id: 'f-thumb-1',
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'file', data: { filename: 'gemini_generated_video_aef57dfb.mp4', file: 'gemini_generated_video_aef57dfb.mp4' } }],
    } as any, { qqChatType: 'private' }, undefined, '00')

    // 视频文件只拿到缩略图时：先发 photo 预览图并附带说明，绝不当成视频/文件发送，且返回已发送消息避免误判空正文
    expect(chat.client.sendMedia).toHaveBeenCalledWith(
      chat.id,
      expect.objectContaining({
        type: 'photo',
        file: jpegThumb,
      }),
      expect.objectContaining({
        caption: expect.stringContaining('[文件不可用] gemini_generated_video_aef57dfb.mp4（仅获取到预览图）'),
      }),
    )
    expect(chat.sendMessage).not.toHaveBeenCalled()
    expect(extractSentTelegramMessages(fileSent).map((m: any) => m.id)).toContain(7003)
  })

  it('streams large local files (>60MiB) via file:<path> and rejects files >2000MiB with explicit notice', async () => {
    chat.sendMessage.mockReset()
    chat.sendMessage.mockResolvedValue({ id: 7011 })
    chat.client.sendMedia.mockReset()
    chat.client.sendMedia.mockResolvedValue({ id: 7010 })

    const sender = new TelegramSender(instance)
    const resolveSpy = spyOn((sender as any).fileNormalizer, 'resolveMediaInput')

    // 205MiB -> disk streaming via file:<path>
    resolveSpy.mockResolvedValueOnce({
      streamPath: '/app/.config/QQ/NapCat/temp/猫猫的奇幻冒险1.mp4',
      fileName: '猫猫的奇幻冒险1.mp4',
      fileSize: 214_869_146,
    })
    const streamed = await sender.sendToTelegram(chat, {
      id: 'f-stream-1',
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'file', data: { filename: '猫猫的奇幻冒险1.mp4', file: '猫猫的奇幻冒险1.mp4', size: 214_869_146 } }],
    } as any, { qqChatType: 'private' }, undefined, '00')

    expect(chat.client.sendMedia).toHaveBeenCalledWith(
      chat.id,
      expect.objectContaining({
        type: 'document',
        file: 'file:/app/.config/QQ/NapCat/temp/猫猫的奇幻冒险1.mp4',
        fileName: '猫猫的奇幻冒险1.mp4',
        fileSize: 214_869_146,
      }),
      expect.any(Object),
    )
    expect(extractSentTelegramMessages(streamed).map((m: any) => m.id)).toContain(7010)

    // 2100MiB > 2000MiB -> clear oversized notice, returns sent notice (not null)
    const hugeSize = 2100 * 1024 * 1024
    chat.client.sendMedia.mockClear()
    resolveSpy.mockResolvedValueOnce({
      streamPath: '/app/.config/QQ/NapCat/temp/huge.mp4',
      fileName: 'huge.mp4',
      fileSize: hugeSize,
    })
    const oversized = await sender.sendToTelegram(chat, {
      id: 'f-huge-1',
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'file', data: { filename: 'huge.mp4', file: 'huge.mp4', size: hugeSize } }],
    } as any, { qqChatType: 'private' }, undefined, '00')

    expect(chat.client.sendMedia).not.toHaveBeenCalled()
    expect(chat.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('[文件过大 2100MB > 2000MB，请直接查看 QQ] huge.mp4'),
      expect.any(Object),
    )
    expect(extractSentTelegramMessages(oversized).map((m: any) => m.id)).toContain(7011)
  })
})

/**
 * QQ→TG 消息条数矩阵。
 *
 * 规则（用户明确选择的观感）：纯文本 = 1 条（卡片挂在同一条上）；
 * 带媒体 = 2 条 —— 先一条带网页预览卡片的文本（身份），再一条媒体（caption 只有正文）。
 * 相册整组只算 1 条，所以「3 张图」= 卡片 1 + mediaGroup 1 = 2 条。
 *
 * 这里不做任何 mediaSender 打桩：单张走 sendMedia、相册走 sendMediaGroup，
 * 所以「条数」= sendMessage + client.sendMedia + client.sendMediaGroup 的调用次数，
 * 数出来的就是用户在 Telegram 里真会看到几条消息。
 */
describe('telegramSender / QQ→TG 消息条数（纯文本 1 条，带媒体 = 卡片 + 媒体）', () => {
  const pngBytes = Uint8Array.from(atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  ), char => char.charCodeAt(0))

  const instance = { id: 1, flags: 0, tgBot: { downloadMedia: mock() } } as any

  let chat: any
  let sender: TelegramSender

  const bubbles = () =>
    chat.sendMessage.mock.calls.length
    + chat.client.sendMedia.mock.calls.length
    + chat.client.sendMediaGroup.mock.calls.length

  /** 从所有发出物里取「媒体那一条」的 params */
  const mediaParams = (): any => {
    if (chat.client.sendMedia.mock.calls.length > 0)
      return chat.client.sendMedia.mock.calls[0][2]
    if (chat.client.sendMediaGroup.mock.calls.length > 0)
      return chat.client.sendMediaGroup.mock.calls[0][2]
    return undefined
  }
  /** 富头卡片那条的 params（sendMessage 的第一条） */
  const cardParams = (): any => chat.sendMessage.mock.calls[0]?.[1]
  const mediaCaption = (): string => {
    if (chat.client.sendMedia.mock.calls.length > 0)
      return String(chat.client.sendMedia.mock.calls[0][2].caption ?? '')
    const items = chat.client.sendMediaGroup.mock.calls[0][1] as any[]
    return String(items[0].caption ?? '')
  }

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
    spyOn((sender as any).fileNormalizer, 'ensureTelegramPhotoCompatible').mockImplementation(async (input: any) => input)
  })

  const groupPair = { id: 1, flags: 0, qqChatType: 'group' } as any
  const mode = '10'

  it('纯文本 → 1（卡片 + 正文同一条）', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: 'hello' } }],
    } as any, groupPair, undefined, mode)

    expect(bubbles()).toBe(1)
    expect(String(chat.sendMessage.mock.calls[0][0])).toContain('hello')
    // 正文挂着网页预览卡片（身份由卡片承担）
    expect(cardParams().media).toEqual(expect.objectContaining({ type: 'webpage', size: 'small' }))
    expect(chat.client.sendMedia).not.toHaveBeenCalled()
  })

  it('单图 → 2（卡片 1 条 + 媒体 1 条，caption 无昵称头）', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: pngBytes } }],
    } as any, groupPair, undefined, mode)

    expect(bubbles()).toBe(2)
    // 先卡片：网页预览承担身份，正文是 `[发送了图片]`（不再有 `🔴昵称:` 那行重复）
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(String(chat.sendMessage.mock.calls[0][0])).toBe('[发送了图片]')
    expect(String(chat.sendMessage.mock.calls[0][0])).not.toContain(`${forwardColorEmoji('q1')}QQUser:`)
    expect(cardParams().media).toEqual(expect.objectContaining({ type: 'webpage', size: 'small' }))
    // 后媒体：caption 里不再有 `🔴昵称:`
    expect(chat.client.sendMedia).toHaveBeenCalledTimes(1)
    expect(mediaCaption()).toBe('')
  })

  it('图+文字（字在前）→ 2，caption 只有正文', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: 'caption text' } },
        { type: 'image', data: { file: pngBytes } },
      ],
    } as any, groupPair, undefined, mode)

    expect(bubbles()).toBe(2)
    expect(mediaParams().invert).toBe(true)
    // 昵称已在卡片上，caption 只剩用户自己的正文（不再「昵称换行正文」）
    expect(mediaCaption()).toBe('caption text')
  })

  it('图+文字（图在前，QQ 默认）→ 2，图片在上、文字在下', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'image', data: { file: pngBytes } },
        { type: 'text', data: { text: 'caption text' } },
      ],
    } as any, groupPair, undefined, mode)

    expect(bubbles()).toBe(2)
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(mediaParams().invert).toBeUndefined()
    expect(mediaCaption()).toBe('caption text')
  })

  it('私聊好友 图+文字（图在前）→ 1，图片在上、文字在下（不加 invert）', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: '2316954406', name: '槿～辰' },
      content: [
        { type: 'image', data: { file: pngBytes } },
        { type: 'text', data: { text: '太真实了' } },
      ],
    } as any, { id: 90, apiKey: 'k', flags: 0, qqChatType: 'private' }, undefined, mode)

    expect(bubbles()).toBe(1)
    expect(chat.sendMessage).not.toHaveBeenCalled()
    expect(mediaParams().invert).toBeUndefined()
    expect(mediaCaption()).toBe('太真实了')
  })

  it('群聊关闭富头卡片（flags=1）时图前字后退回文字头 → 仍置顶 caption（invert: true）', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'image', data: { file: pngBytes } },
        { type: 'text', data: { text: '太真实了' } },
      ],
    } as any, { id: 1, apiKey: 'key', flags: 1, qqChatType: 'group' }, undefined, mode)

    expect(bubbles()).toBe(1)
    expect(mediaCaption()).toContain('QQUser:')
    expect(mediaCaption()).toContain('太真实了')
    expect(mediaParams().invert).toBe(true)
  })

  it('相册 3 张 → 2（卡片 1 + mediaGroup 1，不是 4）', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'image', data: { file: pngBytes } },
        { type: 'image', data: { file: pngBytes } },
        { type: 'image', data: { file: pngBytes } },
      ],
    } as any, groupPair, undefined, mode)

    expect(bubbles()).toBe(2)
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    // 整组只发一次卡片、一次 mediaGroup
    expect(chat.client.sendMediaGroup).toHaveBeenCalledTimes(1)
    expect(chat.client.sendMedia).not.toHaveBeenCalled()
    expect((chat.client.sendMediaGroup.mock.calls[0][1] as any[]).length).toBe(3)
    expect(mediaCaption()).toBe('')
  })

  it('相册 3 张 + 文字（图在前）→ 2，caption 只有正文且图片在上', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'image', data: { file: pngBytes } },
        { type: 'image', data: { file: pngBytes } },
        { type: 'image', data: { file: pngBytes } },
        { type: 'text', data: { text: '九宫格' } },
      ],
    } as any, groupPair, undefined, mode)

    expect(bubbles()).toBe(2)
    expect(chat.client.sendMediaGroup).toHaveBeenCalledTimes(1)
    expect(mediaCaption()).toBe('九宫格')
    expect(mediaParams().invertMedia).toBeUndefined()
  })

  it('文字 + 相册 2 张（字在前）→ 2，caption 置顶（invertMedia: true）', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: '图集' } },
        { type: 'image', data: { file: pngBytes } },
        { type: 'image', data: { file: pngBytes } },
      ],
    } as any, groupPair, undefined, mode)

    expect(bubbles()).toBe(2)
    expect(chat.client.sendMediaGroup).toHaveBeenCalledTimes(1)
    expect(mediaCaption()).toBe('图集')
    expect(mediaParams().invertMedia).toBe(true)
  })

  it('语音 / 文件 → 各自 2（卡片 + 媒体，caption 只有正文）', async () => {
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: bytesFromUtf8('v') })

    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'audio', data: { file: '/tmp/a.amr' } }],
    } as any, groupPair, undefined, mode)

    expect(bubbles()).toBe(2)
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(mediaParams().caption).toBeUndefined()

    chat.sendMessage.mockClear()
    chat.client.sendMedia.mockClear()
    chat.client.sendMediaGroup.mockClear()

    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'file', data: { file: pngBytes, filename: 'doc.pdf' } }],
    } as any, groupPair, undefined, mode)

    expect(bubbles()).toBe(2)
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(mediaParams().caption).toBeUndefined()
  })

  it('合并转发 → 2（卡片 + 带按钮的简报，简报里没有昵称头）', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'forward', data: { id: 'f1', messages: ['m1'] } }],
    } as any, groupPair, undefined, mode)

    // 身份在卡片那条上（正文＝`[转发了消息]`），简报只放「转发的消息记录 …」
    expect(bubbles()).toBe(2)
    expect(chat.sendMessage).toHaveBeenCalledTimes(2)
    expect(String(chat.sendMessage.mock.calls[0][0])).toBe('[转发了消息]')
    expect(cardParams().media).toEqual(expect.objectContaining({ type: 'webpage', size: 'small' }))
    const brief = String(chat.sendMessage.mock.calls[1][0])
    expect(brief).toContain('转发的消息记录')
    expect(brief).not.toContain(`${forwardColorEmoji('q1')}QQUser:`)
    expect(chat.sendMessage.mock.calls[1][1].replyMarkup.buttons[0][0].text).toBe('📃查看')
  })

  it('表情包 → 2（卡片 + 媒体；无 caption 时直接发原生贴纸）', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'sticker', data: { file: pngBytes, emoji: '😊' } }],
    } as any, groupPair, undefined, mode)

    expect(bubbles()).toBe(2)
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(mediaCaption()).toBe('')
    expect(mediaParams().media).toBeUndefined()
  })

  it('连发 3 条短消息 → 3（不做 debounce）', async () => {
    for (const text of ['a', 'b', 'c']) {
      await sender.sendToTelegram(chat, {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'text', data: { text } }],
      } as any, groupPair, undefined, mode)
    }
    expect(bubbles()).toBe(3)
  })

  it('正文超过 caption 上限 1024 → 卡片 1 + 媒体 1 + 溢出文本 1，一个字都不丢', async () => {
    const body = `${'A'.repeat(1500)}END`
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'image', data: { file: pngBytes } },
        { type: 'text', data: { text: body } },
      ],
    } as any, groupPair, undefined, mode)

    // 卡片 1 + 媒体 1 + 溢出文本 1：宁可多一个气泡也不丢字
    expect(bubbles()).toBe(3)
    const caption = mediaCaption()
    expect(caption.length).toBeLessThanOrEqual(1024)
    // calls[0] 是卡片，calls[1] 才是溢出正文
    const overflow = String(chat.sendMessage.mock.calls[1][0])
    expect(overflow).toContain('END')
    // 一个字都不能丢：1500 个 A 全在（caption 里 + 溢出那条里）
    expect((`${caption}\n${overflow}`.match(/A/g) || []).length).toBe(1500)
  })
})

/**
 * 用户明确选择的观感：「网页预览卡片单独一条 + 媒体一条」。
 *
 *   卡片（小字站点名 + 大字昵称 + 方头像）
 *   [图片]   ← 单独一条媒体，caption 里不再有 `🔴昵称:`
 *
 * 三个场景各自数「发送次数 + 内容」，外加一条失败隔离。
 */
describe('telegramSender / 带媒体消息恢复「卡片 + 媒体」两条', () => {
  const pngBytes = Uint8Array.from(atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  ), char => char.charCodeAt(0))

  const instance = { id: 1, flags: 0, tgBot: { downloadMedia: mock() } } as any

  let chat: any
  let sender: TelegramSender
  let order: string[]

  const groupPair = { id: 1, flags: 0, qqChatType: 'group' } as any
  const mode = '10'
  const label = () => `${forwardColorEmoji('q1')}QQUser:`

  beforeEach(() => {
    order = []
    chat = {
      id: 100,
      sendMessage: mock().mockImplementation(async () => {
        order.push('text')
        return { id: 1 }
      }),
      client: {
        sendMedia: mock().mockImplementation(async () => {
          order.push('media')
          return { id: 2 }
        }),
        sendMediaGroup: mock().mockImplementation(async () => {
          order.push('group')
          return [{ id: 3 }]
        }),
      },
    }
    sender = new TelegramSender(instance)
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue(pngBytes)
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: pngBytes, fileName: 'a.png' })
    spyOn((sender as any).fileNormalizer, 'isGifMedia').mockReturnValue(false)
    spyOn((sender as any).fileNormalizer, 'ensureTelegramPhotoCompatible').mockImplementation(async (input: any) => input)
  })

  it('带图 → 两次发送：先卡片文本（webpage preview），后媒体（caption 无昵称头）', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: pngBytes } }],
    } as any, groupPair, undefined, mode)

    expect(order).toEqual(['text', 'media'])
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(chat.client.sendMedia).toHaveBeenCalledTimes(1)

    const [cardText, cardParams] = chat.sendMessage.mock.calls[0]
    // 卡片那条的正文是 `[发送了图片]`：预览卡在上，下面不再跟一行 `🔴昵称:`
    expect(String(cardText)).toBe('[发送了图片]')
    expect(String(cardText)).not.toContain(label())
    expect(cardParams.media).toEqual({
      type: 'webpage',
      url: expect.stringContaining('/richHeader/'),
      size: 'small',
      required: false,
    })
    expect(cardParams.invert).toBe(true)

    // 断言的重点（2026-11-29 卡片全灭的事故面）：`media` 必须真的带 url，
    // 而 `required` 必须是 **false** —— mtcute 把它映射成 TL 的 `optional: !required`
    // （normalize-input-media.js:175-183）。`optional` 的语义是「建不出预览时**要不要报错**」，
    // 不是「强制出卡」：设成 required:true 只会让 URL 抓取失败升级成 `WEBPAGE_NOT_FOUND`，
    // 把整条消息（含正文）一起打掉。
    expect(cardParams.media.url).toContain('/richHeader/')
    expect(cardParams.media.required).toBe(false)
    // 预览必须是开的：这条消息只能靠描述符出卡，任何 `disableWebPreview` 都会让卡片消失
    expect(cardParams.disableWebPreview).toBeUndefined()

    const caption = chat.client.sendMedia.mock.calls[0][2].caption
    expect(caption).toBeUndefined()
  })

  it('纯文本 → 仍是一次发送（卡片挂正文这一条）', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: 'hello' } }],
    } as any, groupPair, undefined, mode)

    expect(order).toEqual(['text'])
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(chat.client.sendMedia).not.toHaveBeenCalled()
    expect(chat.client.sendMediaGroup).not.toHaveBeenCalled()
    expect(String(chat.sendMessage.mock.calls[0][0])).toBe('hello')
    expect(chat.sendMessage.mock.calls[0][1].media).toEqual(expect.objectContaining({ type: 'webpage', size: 'small' }))
  })

  it('相册 3 张 → 卡片 1 次 + mediaGroup 1 次（共 2 次，不是 4 次）', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'image', data: { file: pngBytes } },
        { type: 'image', data: { file: pngBytes } },
        { type: 'image', data: { file: pngBytes } },
      ],
    } as any, groupPair, undefined, mode)

    expect(order).toEqual(['text', 'group'])
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(chat.client.sendMediaGroup).toHaveBeenCalledTimes(1)
    expect(chat.client.sendMedia).not.toHaveBeenCalled()
    expect((chat.client.sendMediaGroup.mock.calls[0][1] as any[]).length).toBe(3)
    // 整组一个 caption，且不含昵称头
    const items = chat.client.sendMediaGroup.mock.calls[0][1] as any[]
    expect(items[0].caption).toBeUndefined()
  })

  it('卡片发失败不阻塞媒体：昵称退回 caption，媒体照发', async () => {
    chat.sendMessage.mockRejectedValueOnce(new Error('card boom'))

    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: '正文' } },
        { type: 'image', data: { file: pngBytes } },
      ],
    } as any, groupPair, undefined, mode)

    expect(chat.client.sendMedia).toHaveBeenCalledTimes(1)
    // 卡片没落地 → 昵称退回 caption（身份信息不丢）
    expect(String(chat.client.sendMedia.mock.calls[0][2].caption)).toBe(`${label()}\n正文`)
  })
})

/**
 * 头部统一矩阵（用户验收口径）：QQ→TG 方向只要昵称开启，头部**只允许**一种形态 ——
 * 网页预览卡片（`sendMessage(昵称, {media:{type:'webpage', size:'small'}})`）。
 *
 *   纯文本              → 1 条（卡片挂在正文那一条上）
 *   图片/视频/语音/文件  → 2 条（卡片 1 + 媒体 1）
 *   相册（多图）         → 2 条（卡片 1 + 相册 1）
 *   合并转发            → 2 条（卡片 1 + 简报/按钮 1）
 *
 * 除纯文本外，媒体的 caption 和合并转发简报里都**不许**出现 `🔴昵称:`：
 * 用户截图里的「卡片已经单独发了一条，下面又冒出一行 🔴若木:」就是这条被破坏的后果。
 */
describe('telegramSender / 头部统一：卡片 + 内容，永远没有文字头', () => {
  const pngBytes = Uint8Array.from(atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  ), char => char.charCodeAt(0))

  const instance = { id: 1, flags: 0, tgBot: { downloadMedia: mock() } } as any
  const groupPair = { id: 1, flags: 0, qqChatType: 'group' } as any
  const mode = '10'
  const label = () => `${forwardColorEmoji('q1')}QQUser:`

  let chat: any
  let sender: TelegramSender

  const bubbles = () =>
    chat.sendMessage.mock.calls.length
    + chat.client.sendMedia.mock.calls.length
    + chat.client.sendMediaGroup.mock.calls.length
  const cardText = () => String(chat.sendMessage.mock.calls[0]?.[0] ?? '')
  const cardParams = () => chat.sendMessage.mock.calls[0]?.[1]
  const mediaCaption = () => {
    if (chat.client.sendMedia.mock.calls.length > 0)
      return String(chat.client.sendMedia.mock.calls[0][2].caption ?? '')
    const items = chat.client.sendMediaGroup.mock.calls[0][1] as any[]
    return String(items[0].caption ?? '')
  }
  /** 卡片那条之外的所有文本（后续文本消息 + 媒体 caption）：昵称不许出现在这里 */
  const nonCardTexts = (): string[] => {
    const out: string[] = []
    for (let i = 1; i < chat.sendMessage.mock.calls.length; i++)
      out.push(String(chat.sendMessage.mock.calls[i][0]))
    for (const call of chat.client.sendMedia.mock.calls)
      out.push(String(call[2].caption ?? ''))
    for (const call of chat.client.sendMediaGroup.mock.calls)
      for (const item of call[1])
        out.push(String((item as any).caption ?? ''))
    return out
  }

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
    spyOn((sender as any).fileNormalizer, 'ensureTelegramPhotoCompatible').mockImplementation(async (input: any) => input)
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: bytesFromUtf8('v') })
  })

  const forwardContent = () => ({
    type: 'forward',
    data: {
      id: 'res-card',
      messages: [{ sender: { id: '2', name: '张三' }, content: [{ type: 'text', data: { text: '明天几点集合' } }] }],
    },
  })

  const matrix: Array<[string, any[], number, string]> = [
    ['纯文本', [{ type: 'text', data: { text: 'hello' } }], 1, ''],
    ['图片', [{ type: 'image', data: { file: pngBytes } }], 2, '[发送了图片]'],
    ['视频', [{ type: 'video', data: { file: pngBytes } }], 2, '[发送了视频]'],
    ['语音', [{ type: 'audio', data: { file: '/tmp/a.amr' } }], 2, '[发送了语音]'],
    ['文件', [{ type: 'file', data: { file: pngBytes, filename: 'doc.pdf' } }], 2, '[发送了文件]'],
    ['相册', [
      { type: 'image', data: { file: pngBytes } },
      { type: 'image', data: { file: pngBytes } },
      { type: 'image', data: { file: pngBytes } },
    ], 2, '[发送了图片]'],
    ['合并转发', [forwardContent()], 2, '[转发了消息]'],
  ]

  for (const [name, content, expected, expectedCardBody] of matrix) {
    it(`${name} → ${expected} 条，头部只有卡片`, async () => {
      await sender.sendToTelegram(chat, { sender: { id: 'q1', name: 'QQUser' }, content } as any, groupPair, undefined, mode)

      expect(bubbles()).toBe(expected)

      if (expected === 1) {
        // 纯文本：卡片和正文同一条，1 个气泡
        expect(cardText()).toContain('hello')
        expect(cardParams().media).toEqual(expect.objectContaining({ type: 'webpage', size: 'small' }))
        return
      }

      // 其余形态：第一条必须是卡片（正文＝可见的类型文案），身份只在那里出现
      expect(cardText()).toBe(expectedCardBody)
      expect(cardText()).not.toContain(label())
      expect(cardParams().media).toEqual(expect.objectContaining({ type: 'webpage', size: 'small' }))
      for (const text of nonCardTexts()) {
        expect(text).not.toContain(forwardColorEmoji('q1'))
        expect(text).not.toContain('QQUser')
      }
    })
  }

  it('同一人的「文字 + 图片」两条消息：各自一张卡片，图片 caption 里没有昵称', async () => {
    // 用户截图里的形态：卡片单独一条 + 下面又一行 `🔴若木:`；这里把两条消息都跑一遍
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: '第一张' } }],
    } as any, groupPair, undefined, mode)
    expect(bubbles()).toBe(1)

    chat.sendMessage.mockClear()
    chat.client.sendMedia.mockClear()
    chat.client.sendMediaGroup.mockClear()

    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: pngBytes } }],
    } as any, groupPair, undefined, mode)

    expect(bubbles()).toBe(2)
    expect(cardText()).toBe('[发送了图片]')
    expect(mediaCaption()).toBe('')
    expect(chat.client.sendMedia.mock.calls[0][2].caption).toBeUndefined()
  })

  it('骰子：先卡片再骰子，没有 caption 通道也不补文字头', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'dice', data: { emoji: '🎲' } }],
    } as any, groupPair, undefined, mode)

    expect(bubbles()).toBe(2)
    expect(cardText()).toBe('[发送了骰子]')
    expect(chat.client.sendMedia.mock.calls[0][1]).toEqual(expect.objectContaining({ type: 'dice' }))
  })

  it('卡片发不出去才退文字头：合并转发简报回到「🔴昵称:」+ 简报', async () => {
    chat.sendMessage.mockRejectedValueOnce(new Error('card boom'))

    await sender.sendToTelegram(chat, { sender: { id: 'q1', name: 'QQUser' }, content: [forwardContent()] } as any, groupPair, undefined, mode)

    const brief = String(chat.sendMessage.mock.calls[1][0])
    expect(brief.startsWith(label())).toBe(true)
    expect(brief).toContain('转发的消息记录')
  })

  it('纯文本卡片发失败 → 正文退回「文字头 + 正文」再发一次，一个字都不丢', async () => {
    chat.sendMessage
      .mockRejectedValueOnce(new Error('card boom'))
      .mockResolvedValueOnce({ id: 9 })

    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: 'hello' } }],
    } as any, groupPair, undefined, mode)

    expect(chat.sendMessage).toHaveBeenCalledTimes(2)
    expect(String(chat.sendMessage.mock.calls[1][0])).toBe(`${label()}\nhello`)
  })
})

/**
 * 用户截图里的那个重复：卡片（网页预览）在上面，卡片那条消息的**正文**又把 `🔴昵称:`
 * 写了一遍，于是预览卡下面多出一行一模一样的昵称。
 *
 * 修法只有一个口子 —— `sendHeaderCard()` 的正文改成**可见的类型文案**
 * （`describeHeaderCardBody()`：`[发送了图片]` / `[转发了消息]` …）：
 *   - 带媒体：卡片那条的正文 = `[发送了图片]` 这类描述（不是 `🔴昵称:`），媒体 caption 无昵称前缀；
 *   - 纯文本：正文就是用户内容（卡片挂在正文上，**不许**换成描述文案）；
 *   - 卡片失败：昵称照旧退回 caption / 正文 / 简报（降级语义不变）。
 *
 * 为什么不再是「不可见占位符」：U+200B / U+3164 两版线上都被判空（400 MESSAGE_EMPTY），
 * 详见 `HeaderCardConsistency.test.ts` 与 `describeHeaderCardBody()` 的注释。
 */
describe('telegramSender / 卡片那条的正文是可见类型文案（不是昵称）', () => {
  const pngBytes = Uint8Array.from(atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  ), char => char.charCodeAt(0))

  const instance = { id: 1, flags: 0, tgBot: { downloadMedia: mock() } } as any
  const groupPair = { id: 1, flags: 0, qqChatType: 'group' } as any
  const mode = '10'
  const label = () => `${forwardColorEmoji('q1')}QQUser:`

  let chat: any
  let sender: TelegramSender

  const cardText = () => String(chat.sendMessage.mock.calls[0]?.[0] ?? '')
  const mediaCaption = () => String(chat.client.sendMedia.mock.calls[0][2].caption ?? '')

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
    spyOn((sender as any).fileNormalizer, 'ensureTelegramPhotoCompatible').mockImplementation(async (input: any) => input)
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: bytesFromUtf8('v') })
  })

  it('① 带媒体：卡片正文＝`[发送了图片]`，媒体 caption 没有昵称前缀', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: pngBytes } }],
    } as any, groupPair, undefined, mode)

    // 预览卡的载体：正文是一句可见的类型文案，昵称一个字都不在正文里。
    // 可见文案不可能被服务端裁成空串 —— 那正是 U+200B / U+3164 两版失败的地方。
    expect(cardText()).toBe('[发送了图片]')
    expect(cardText()).not.toContain(label())
    expect(cardText()).not.toContain('QQUser')
    // 卡片仍然挂在网页预览上（正文非空才挂得上）
    expect(chat.sendMessage.mock.calls[0][1].media).toEqual(expect.objectContaining({ type: 'webpage', size: 'small' }))
    // 媒体那条：caption 里不再有昵称
    expect(mediaCaption()).toBe('')
    expect(chat.client.sendMedia.mock.calls[0][2].caption).toBeUndefined()
  })

  it('② 纯文本：正文仍是用户自己的内容（不换成占位符）', async () => {
    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: '看这张图' } }],
    } as any, groupPair, undefined, mode)

    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(cardText()).toBe('看这张图')
    expect(cardText()).not.toContain(label())
    expect(chat.sendMessage.mock.calls[0][1].media).toEqual(expect.objectContaining({ type: 'webpage', size: 'small' }))
    expect(chat.client.sendMedia).not.toHaveBeenCalled()
  })

  it('③ 卡片发送失败：昵称回到 caption（媒体照发）', async () => {
    chat.sendMessage.mockRejectedValueOnce(new Error('card boom'))

    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: '正文' } },
        { type: 'image', data: { file: pngBytes } },
      ],
    } as any, groupPair, undefined, mode)

    expect(chat.client.sendMedia).toHaveBeenCalledTimes(1)
    expect(mediaCaption()).toBe(`${label()}\n正文`)
  })

  it('③ 卡片发送失败：纯文本回到「文字头 + 正文」，内容一个字不丢', async () => {
    chat.sendMessage
      .mockRejectedValueOnce(new Error('card boom'))
      .mockResolvedValueOnce({ id: 9 })

    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: 'hello' } }],
    } as any, groupPair, undefined, mode)

    expect(chat.sendMessage).toHaveBeenCalledTimes(2)
    expect(String(chat.sendMessage.mock.calls[1][0])).toBe(`${label()}\nhello`)
  })
})

/**
 * FLOOD_WAIT 重试的边界（C1：重试曾经把整条 `sendToTelegram` 重跑，卡片是局部状态，
 * 所以重跑就会再发一张昵称卡、并把已落地的相册/语音/位置重发一遍）。
 *
 * 现在重试下沉到「一次 API 调用」：只重放失败的那一次 sendMessage / sendMedia /
 * sendMediaGroup（`withFloodWaitRetry`）。下面每条都用真实 `sendToTelegram` 跑，
 * 只把 transport 套一层与 ForwardFeature 同形状的 retry（不 sleep）。
 */
describe('telegramSender / FLOOD_WAIT 只重放失败的那一次调用（卡片不重发）', () => {
  const pngBytes = Uint8Array.from(atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  ), char => char.charCodeAt(0))

  const instance = { id: 1, flags: 0, tgBot: { downloadMedia: mock() } } as any
  const groupPair = { id: 1, flags: 0, qqChatType: 'group' } as any
  const mode = '10'
  const label = () => `${forwardColorEmoji('q1')}QQUser:`

  /** 与 ForwardFeature.executeTelegramSendWithRetry 同形状：只重试 FLOOD_WAIT，最多 3 次 */
  const retryOnFlood = async <T>(call: () => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await call()
      }
      catch (error) {
        const message = String((error as any)?.message ?? error)
        if (!/FLOOD_WAIT[_\s]?(\d+)/i.test(message) || attempt >= 3)
          throw error
      }
    }
  }

  let chat: any
  let sender: TelegramSender

  const send = async (content: any[], withRetry = true) => {
    const target = withRetry ? withFloodWaitRetry(chat, retryOnFlood) : chat
    return await sender.sendToTelegram(target, {
      sender: { id: 'q1', name: 'QQUser' },
      content,
    } as any, groupPair, undefined, mode)
  }

  const floodOnce = () =>
    chat.client.sendMedia.mockImplementationOnce(() => Promise.reject(new Error('FLOOD_WAIT_2')))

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
    spyOn((sender as any).fileNormalizer, 'ensureTelegramPhotoCompatible').mockImplementation(async (input: any) => input)
  })

  it('① 卡片成功、媒体第一次抛 FLOOD_WAIT：只重试媒体，卡片仍然只有 1 张', async () => {
    floodOnce()

    await send([{ type: 'image', data: { file: pngBytes } }])

    // 卡片：只发一次（以前重跑整条消息会变成 2 张），正文是 `[发送了图片]` 不是昵称
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(String(chat.sendMessage.mock.calls[0][0])).toBe('[发送了图片]')
    expect(String(chat.sendMessage.mock.calls[0][0])).not.toContain(label())
    // 媒体：失败 1 次 + 重试 1 次
    expect(chat.client.sendMedia).toHaveBeenCalledTimes(2)
    // 重试的是同一个形态（photo），不是降级成 document
    expect(chat.client.sendMedia.mock.calls[1][1]).toEqual(expect.objectContaining({ type: 'photo' }))
    // 没有整条重跑 → 相册那一路没有被 second pass 再发一次
    expect(chat.client.sendMediaGroup).not.toHaveBeenCalled()
  })

  it('① 对照组：不套重试时媒体 FLOOD_WAIT 走降级链（证明上面测到的是重试，不是降级）', async () => {
    floodOnce()

    await send([{ type: 'image', data: { file: pngBytes } }], false)

    expect(chat.client.sendMedia).toHaveBeenCalledTimes(2)
    expect(chat.client.sendMedia.mock.calls[1][1]).toEqual(expect.objectContaining({ type: 'document' }))
  })

  it('② dice 抛 FLOOD_WAIT：只重试骰子，卡片仍然只有 1 张', async () => {
    floodOnce()

    await send([{ type: 'dice', data: { emoji: '🎲' } }])

    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(chat.client.sendMedia).toHaveBeenCalledTimes(2)
    expect(chat.client.sendMedia.mock.calls[1][1]).toEqual({ type: 'dice', emoji: '🎲' })
  })

  it('② location 抛 FLOOD_WAIT：只重试位置，卡片仍然只有 1 张', async () => {
    floodOnce()

    await send([{ type: 'location', data: { latitude: 1, longitude: 2 } }])

    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(chat.client.sendMedia).toHaveBeenCalledTimes(2)
    expect(chat.client.sendMedia.mock.calls[1][1]).toEqual(expect.objectContaining({ type: 'geo' }))
  })

  it('③ caption 溢出的那段文本抛 FLOOD_WAIT：只重发文本，媒体不重发', async () => {
    const longText = 'A'.repeat(1200)
    chat.sendMessage
      .mockResolvedValueOnce({ id: 1 }) // 卡片
      .mockRejectedValueOnce(new Error('FLOOD_WAIT_1')) // 溢出文本第一次
      .mockResolvedValue({ id: 2 })

    await send([
      { type: 'text', data: { text: longText } },
      { type: 'image', data: { file: pngBytes } },
    ])

    // 媒体（相册/图片）只发一次：溢出文本的重试没有把整条消息带回去重跑
    expect(chat.client.sendMedia).toHaveBeenCalledTimes(1)
    expect(chat.client.sendMediaGroup).not.toHaveBeenCalled()
    // 卡片 + 溢出文本（失败）+ 溢出文本（重试）
    expect(chat.sendMessage).toHaveBeenCalledTimes(3)
    expect(String(chat.sendMessage.mock.calls[0][0])).toBe('[发送了图片]')
    expect(String(chat.sendMessage.mock.calls[2][0])).toBe(String(chat.sendMessage.mock.calls[1][0]))
  })

  it('③ 对照组：[语音, 文本] 的第二段抛 FLOOD_WAIT，语音不会被重发', async () => {
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: pngBytes })
    chat.sendMessage
      .mockResolvedValueOnce({ id: 1 }) // 卡片
      .mockRejectedValueOnce(new Error('FLOOD_WAIT_1')) // 正文第一次
      .mockResolvedValue({ id: 2 })

    await send([
      { type: 'audio', data: { file: pngBytes } },
      { type: 'text', data: { text: 'after voice' } },
    ])

    expect(chat.client.sendMedia).toHaveBeenCalledTimes(1)
    expect(chat.sendMessage).toHaveBeenCalledTimes(3)
  })
})

/**
 * QQ 里有人 @ 本实例的 QQ 号 → 转发到 TG 的文本末尾追加一个**真提及**（Q2TG 的做法），
 * TG 才会弹出提及通知。@全体成员 / @别人 都不许追加，否则每条公告都会误报。
 */
describe('telegramSender / QQ @ 我 → 原地换成所有者的 TG 提及', () => {
  const makeInstance = (overrides: any = {}) =>
    ({
      id: 7,
      flags: 0,
      qqClient: { uin: 10001 },
      owner: 777,
      tgBot: { me: { username: 'napgram_bot' }, downloadMedia: mock() },
      tgUserBot: { me: { id: 777, username: 'pair_owner' } },
      ...overrides,
    }) as any

  const makeChat = () =>
    ({
      id: 200,
      sendMessage: mock().mockResolvedValue({ id: 1 }),
      client: { sendMedia: mock().mockResolvedValue({ id: 2 }) },
    }) as any

  /** 发出去的入参：有实体时是 `{ text, entities }`（mtcute 的 InputText），没实体时是纯字符串 */
  const sentPayload = (chat: any) => chat.sendMessage.mock.calls[0]?.[0]
  const sentText = (chat: any) => {
    const payload = sentPayload(chat)
    return typeof payload === 'string' ? payload : String((payload as any)?.text ?? '')
  }
  const sentEntities = (chat: any) => {
    const payload = sentPayload(chat)
    return typeof payload === 'string' ? [] : ((payload as any)?.entities ?? [])
  }
  /** QQ 里「@ 本实例」的 at 段（本实例 uin = 10001） */
  const selfAt = { type: 'at', data: { userId: '10001', userName: 'Mzdyl' } }

  it('① 原地替换：`@Mzdyl 666` → `@pair_owner 666`，位置仍在开头', async () => {
    const chat = makeChat()
    const sender = new TelegramSender(makeInstance())
    await sender.sendToTelegram(
      chat,
      {
        sender: { id: 'q1', name: 'QQUser' },
        content: [selfAt, { type: 'text', data: { text: '666' } }],
      } as any,
      {},
      undefined,
      '00',
    )

    const text = sentText(chat)
    // 位置不变、@ 的是所有者本人；绝不是「末尾追加 + 机器人账号」
    expect(text).toBe('@pair_owner 666')
    expect(text).not.toContain('@napgram_bot')
    // mtcute 走 entities，不是 parseMode：不许出现 HTML / Markdown 标记
    expect(text).not.toContain('<b>')
    expect(text).not.toContain('**')

    const entities = sentEntities(chat)
    expect(entities).toHaveLength(1)
    expect(entities[0]).toMatchObject({
      _: 'messageEntityMention',
      offset: 0,
      length: '@pair_owner'.length,
    })
  })

  it('① NapCat 的 at 段 userId 是数字也认（string/number 两种形态）', async () => {
    const chat = makeChat()
    const sender = new TelegramSender(makeInstance())
    await sender.sendToTelegram(
      chat,
      {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'at', data: { userId: 10001, userName: 'Mzdyl' } }, { type: 'text', data: { text: '666' } }],
      } as any,
      {},
      undefined,
      '00',
    )

    expect(sentText(chat)).toBe('@pair_owner 666')
  })

  it('① 中间位置的 @ 也留在中间（不挪到末尾）', async () => {
    const chat = makeChat()
    const sender = new TelegramSender(makeInstance())
    await sender.sendToTelegram(
      chat,
      {
        sender: { id: 'q1', name: 'QQUser' },
        content: [
          { type: 'text', data: { text: '在吗' } },
          selfAt,
          { type: 'text', data: { text: '666' } },
        ],
      } as any,
      {},
      undefined,
      '00',
    )

    const text = sentText(chat)
    expect(text).toBe('在吗 @pair_owner 666')
    expect(sentEntities(chat)[0]).toMatchObject({ offset: 3, length: '@pair_owner'.length })
  })

  it('② 拿不到 owner → 保留 QQ 原文 `@Mzdyl`，一个实体都不加', async () => {
    const chat = makeChat()
    const sender = new TelegramSender(makeInstance({ owner: 0, tgUserBot: undefined }))
    await sender.sendToTelegram(
      chat,
      {
        sender: { id: 'q1', name: 'QQUser' },
        content: [selfAt, { type: 'text', data: { text: '666' } }],
      } as any,
      {},
      undefined,
      '00',
    )

    expect(sentText(chat)).toBe('@Mzdyl 666')
    expect(typeof sentPayload(chat)).toBe('string')
    expect(sentText(chat)).not.toContain('@napgram_bot')
    expect(sentText(chat)).not.toContain('（@了你）')
  })

  it('② 只有 owner 的 TG id（没有 username）→ 保留原文，用 text_mention 指过去', async () => {
    const chat = makeChat()
    const sender = new TelegramSender(makeInstance({ owner: 777, tgUserBot: undefined }))
    await sender.sendToTelegram(
      chat,
      {
        sender: { id: 'q1', name: 'QQUser' },
        content: [selfAt, { type: 'text', data: { text: '666' } }],
      } as any,
      {},
      undefined,
      '00',
    )

    expect(sentText(chat)).toBe('@Mzdyl 666')
    expect(sentEntities(chat)[0]).toMatchObject({
      _: 'messageEntityMentionName',
      offset: 0,
      length: '@Mzdyl'.length,
      userId: 777,
    })
  })

  it('② `tg:u:` 命名空间的 owner id 用归一化函数解析（不自己剥前缀）', async () => {
    const chat = makeChat()
    const sender = new TelegramSender(makeInstance({ owner: 'tg:u:777', tgUserBot: undefined }))
    await sender.sendToTelegram(
      chat,
      {
        sender: { id: 'q1', name: 'QQUser' },
        content: [selfAt, { type: 'text', data: { text: '666' } }],
      } as any,
      {},
      undefined,
      '00',
    )

    expect(sentEntities(chat)[0]).toMatchObject({ _: 'messageEntityMentionName', userId: 777 })
  })

  it('② `qq:u:` 的 id 绝不冒充 TG id（跨平台命名空间隔离）', async () => {
    const chat = makeChat()
    const sender = new TelegramSender(makeInstance({ owner: 'qq:u:777', tgUserBot: undefined }))
    await sender.sendToTelegram(
      chat,
      {
        sender: { id: 'q1', name: 'QQUser' },
        content: [selfAt, { type: 'text', data: { text: '666' } }],
      } as any,
      {},
      undefined,
      '00',
    )

    expect(sentText(chat)).toBe('@Mzdyl 666')
    expect(sentEntities(chat)).toEqual([])
  })

  it('③ @ 的是别人 → 一个字都不动，也不加实体', async () => {
    const chat = makeChat()
    const sender = new TelegramSender(makeInstance())
    await sender.sendToTelegram(
      chat,
      {
        sender: { id: 'q1', name: 'QQUser' },
        content: [
          { type: 'text', data: { text: '看这个' } },
          { type: 'at', data: { userId: '20002', userName: '别人' } },
        ],
      } as any,
      {},
      undefined,
      '00',
    )

    const text = sentText(chat)
    expect(text).toBe('看这个 @别人')
    expect(text).not.toContain('@pair_owner')
    expect(text).not.toContain('@napgram_bot')
    expect(sentEntities(chat)).toEqual([])
  })

  it('④ @全体成员 → 保持 `@全体成员`，不当成 @我', async () => {
    const chat = makeChat()
    const sender = new TelegramSender(makeInstance())
    await sender.sendToTelegram(
      chat,
      {
        sender: { id: 'q1', name: 'QQUser' },
        content: [
          { type: 'at', data: { userId: 'all', userName: '全体成员', isAll: true } },
          { type: 'text', data: { text: '开会了' } },
        ],
      } as any,
      {},
      undefined,
      '00',
    )

    const text = sentText(chat)
    expect(text).toBe('@全体成员 开会了')
    expect(text).not.toContain('@pair_owner')
    expect(text).not.toContain('@napgram_bot')
    expect(sentEntities(chat)).toEqual([])
  })

  it('④ `-1` 形态的 @全体 同样不算 @我', async () => {
    const chat = makeChat()
    const sender = new TelegramSender(makeInstance())
    await sender.sendToTelegram(
      chat,
      {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'at', data: { userId: '-1', userName: '全体成员' } }],
      } as any,
      {},
      undefined,
      '00',
    )

    expect(sentText(chat)).toBe('@全体成员')
    expect(sentEntities(chat)).toEqual([])
  })

  it('好友配对（DM）不替换：DM 里没有「群里 @ 你」这回事', async () => {
    const chat = makeChat()
    const sender = new TelegramSender(makeInstance())
    await sender.sendToTelegram(
      chat,
      {
        sender: { id: 'q1', name: 'QQUser' },
        content: [selfAt, { type: 'text', data: { text: '666' } }],
      } as any,
      { qqChatType: 'private' },
      undefined,
      '00',
    )

    expect(sentText(chat)).toBe('@Mzdyl 666')
    expect(sentEntities(chat)).toEqual([])
  })

  it('resolveSelfQqUin treats 0 and "0" as empty and skips self-@ replacement', async () => {
    const chat = makeChat()
    const sender = new TelegramSender(makeInstance({ qqClient: { uin: '0' }, qq: { uin: 0 } }))
    await sender.sendToTelegram(
      chat,
      {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'at', data: { userId: '0', userName: 'Zero' } }, { type: 'text', data: { text: 'hi' } }],
      } as any,
      {},
      undefined,
      '00',
    )
    expect(sentText(chat)).toBe('@Zero hi')
    expect(sentEntities(chat)).toEqual([])
  })

  it('tracks multi-bubble sentMessages via extractSentTelegramMessages and masks QQ numbers with HIDE_ALL_QQ_NUMBER', async () => {
    const { extractSentTelegramMessages } = await import('../TelegramSender.js')
    let nextId = 100
    const chat = makeChat()
    chat.sendMessage = mock().mockImplementation(async () => ({ id: nextId++ }))

    const sender = new TelegramSender(makeInstance())
    const longText = 'A'.repeat(4200)
    const sent = await sender.sendToTelegram(
      chat,
      {
        sender: { id: '123456789', name: '' },
        content: [
          { type: 'at', data: { userId: '987654321', userName: '987654321' } },
          { type: 'text', data: { text: ` ${longText}` } },
        ],
      } as any,
      { flags: 65536 | 1 }, // HIDE_ALL_QQ_NUMBER | DISABLE_RICH_HEADER (mocked as 1)
      undefined,
      '10',
    )

    const tracked = extractSentTelegramMessages(sent)
    expect(tracked.length).toBeGreaterThanOrEqual(2)
    expect(tracked.map((m: any) => m.id)).toEqual([100, 101, 102])
    const allText = chat.sendMessage.mock.calls.map((c: any[]) => String(c[0])).join('\n')
    expect(allText).toContain('匿名用户')
    expect(allText).toContain('@某成员')
    expect(allText).not.toContain('123456789')
    expect(allText).not.toContain('987654321')
  })
})
