import { db } from '@napgram/db-kit'
import { env } from '@napgram/env-kit'
import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { forwardColorEmoji } from '../../utils/emoji.js'
import {
  buildHeaderCardFallbackText,
  hasWebPageMedia,
  HeaderCardSelfHealer,
  HEADER_CARD_HEAL_FAILURE_THRESHOLD,
  HEADER_CARD_VERIFY_DELAY_MS,
  isRecalledTombstoneMessage,
  isWebPagePreview,
  scheduleHeaderCardCheck,
} from '../HeaderCardSelfHeal.js'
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
  normalizeUserIdentity: (value: unknown) => String(value ?? ''),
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

/**
 * 「**发送不等于成功**」—— 卡片发出去之后要回头验一次。
 *
 * 线上事故（2026-11-29T13:30:44Z）：卡片正文是不可见字符 → Telegram 回 `400 MESSAGE_EMPTY`
 * → **整条卡片被拒**，但发送代码认为成功，用户看到「没有卡片、只有文字昵称」，
 * 整轮排查靠用户截图才发现。Q2TG 的做法（`ForwardService.ts:670-685`）是 3 秒后把消息读回来，
 * 看网页预览在不在，不在就 edit 补文字头。
 *
 * 这四条是这层兜底的边界，改哪一条都等于把事故放回去：
 *   ① 卡片正常渲染 → 什么都不做（绝不 edit 已经在的消息）；
 *   ② 没渲染 → edit 成 `🔴昵称:` + 原正文的文字头（身份回来、内容不丢）；
 *   ③ 读不回来（被删 / 没权限 / 超时）→ 只 warn，不重试、不补发；
 *   ④ 短时间内大量失败 → 一条汇总 warn 后停止自愈，避免把 API 打爆。
 */
describe('headerCardSelfHeal / 发送 ≠ 成功', () => {
  const pngBytes = Uint8Array.from(atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  ), char => char.charCodeAt(0))

  const instance = { id: 1, flags: 0, tgBot: { downloadMedia: mock() } } as any
  const groupPair = { id: 1, apiKey: 'key', flags: 0, qqChatType: 'group' } as any
  const mode = '10'
  const label = () => `${forwardColorEmoji('q1')}QQUser:`

  let chat: any
  let sender: TelegramSender
  let healer: HeaderCardSelfHealer
  let warns: string[]

  /** 记录 warn（自愈器的 logger 由这里注入，不受 `@napgram/logger-kit` 的 mock 影响） */
  const collectWarn = (...args: unknown[]) => {
    warns.push(args
      .map(arg => (typeof arg === 'string' ? arg : String((arg as any)?.message ?? arg)))
      .join(' '))
  }

  /**
   * 生产里是「3 秒后的定时器」，测试里没必要等：`schedule` 直接同步起跑，
   * 再用 `healer.waitForIdle()` 等它跑完。延时本身由 `scheduleHeaderCardCheck` 的单测钉住。
   */
  const installHealer = () => {
    warns = []
    healer = new HeaderCardSelfHealer({
      logger: { debug: () => {}, warn: collectWarn },
      schedule: (task) => {
        task()
      },
    })
    ;(sender as any).headerCardSelfHealer = healer
  }

  const textMessage = (text: string) => ({
    sender: { id: 'q1', name: 'QQUser' },
    content: [{ type: 'text', data: { text } }],
  }) as any

  beforeEach(() => {
    chat = {
      id: 100,
      sendMessage: mock().mockResolvedValue({ id: 77 }),
      client: {
        sendMedia: mock().mockResolvedValue({ id: 78 }),
        sendMediaGroup: mock().mockResolvedValue([{ id: 79 }]),
        // 默认：卡片渲染正常
        getMessages: mock().mockResolvedValue([{ media: { type: 'webpage' } }]),
        editMessage: mock().mockResolvedValue({ id: 77 }),
      },
    }
    sender = new TelegramSender(instance)
    // 图片路径要用的几个归一化入口（与 HeaderCardConsistency.test.ts 同款替身）
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue(pngBytes)
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: pngBytes, fileName: 'a.png' })
    spyOn((sender as any).fileNormalizer, 'isGifMedia').mockReturnValue(false)
    spyOn((sender as any).fileNormalizer, 'ensureTelegramPhotoCompatible').mockImplementation(async (input: any) => input)
    installHealer()
  })

  it('① 卡片渲染成网页预览 → 读一次就收手，不 edit', async () => {
    await sender.sendToTelegram(chat, textMessage('hello'), groupPair, undefined, mode)
    await healer.waitForIdle()

    expect(chat.client.getMessages).toHaveBeenCalledTimes(1)
    // 读的是「这条会话里的这条消息」：`getMessages(chatId, [messageId])`（位置参数，不是对象）
    expect(chat.client.getMessages.mock.calls[0][0]).toBe(100)
    expect(chat.client.getMessages.mock.calls[0][1]).toEqual([77])
    expect(chat.client.editMessage).not.toHaveBeenCalled()
    expect(warns.join('\n')).not.toContain('已补文字头')
    expect(healer.breakerOpen).toBe(false)
  })

  it('② 没渲染成网页预览 → edit 成「🔴昵称: + 原正文」的文字头', async () => {
    chat.client.getMessages.mockResolvedValue([{ media: null }])

    await sender.sendToTelegram(chat, textMessage('hello'), groupPair, undefined, mode)
    await healer.waitForIdle()

    expect(chat.client.editMessage).toHaveBeenCalledTimes(1)
    expect(chat.client.editMessage.mock.calls[0][0]).toEqual({
      chatId: 100,
      message: 77,
      text: `${label()}\nhello`,
    })
    expect(warns.join('\n')).toContain('[Forward] 卡片未渲染成网页预览，已补文字头')
    // 不补发：气泡还是原来那一个
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('② 带媒体：卡片那条的正文是 `[发送了图片]`，补文字头时把昵称接在它前面（内容不丢）', async () => {
    chat.client.getMessages.mockResolvedValue([{ media: null }])

    await sender.sendToTelegram(chat, {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: pngBytes } }],
    } as any, groupPair, undefined, mode)
    await healer.waitForIdle()

    expect(chat.client.editMessage).toHaveBeenCalledTimes(1)
    expect(chat.client.editMessage.mock.calls[0][0].text).toBe(`${label()}\n[发送了图片]`)
  })

  it('③ 读不回来（消息被删 / 没权限 / 超时）→ 只 warn，不 edit、不补发', async () => {
    chat.client.getMessages.mockRejectedValue(new Error('MESSAGE_ID_INVALID'))

    await sender.sendToTelegram(chat, textMessage('hello'), groupPair, undefined, mode)
    await healer.waitForIdle()

    expect(chat.client.editMessage).not.toHaveBeenCalled()
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(warns.join('\n')).toContain('[Forward] 卡片校验读取失败，不重试也不补发')
  })

  it('③ 读回 null（消息已被删）→ 同样只 warn，不补发', async () => {
    chat.client.getMessages.mockResolvedValue([null])

    await sender.sendToTelegram(chat, textMessage('hello'), groupPair, undefined, mode)
    await healer.waitForIdle()

    expect(chat.client.editMessage).not.toHaveBeenCalled()
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
    expect(warns.join('\n')).toContain('读回空消息')
  })

  /**
   * 事故复现（2026-11-29T15:59/16:02Z）：读回来是 `messageMediaWebPage{webPageEmpty}`
   * （预览还在服务端跑，或这次没抓成），旧逻辑把它判成「没渲染」→ edit → 卡片消失。
   * 现在这一档必须**只留痕不动消息**：本地无从证伪，改动只能是破坏性的。
   */
  it('② 补充：读回 `messageMediaWebPage{webPageEmpty}` → accepted，绝不 edit（否则把卡片改没）', async () => {
    chat.client.getMessages.mockResolvedValue([{
      media: null,
      raw: { media: { _: 'messageMediaWebPage', webpage: { _: 'webPageEmpty' } } },
    }])

    await sender.sendToTelegram(chat, textMessage('hello'), groupPair, undefined, mode)
    await healer.waitForIdle()

    expect(chat.client.editMessage).not.toHaveBeenCalled()
    expect(warns.join('\n')).not.toContain('已补文字头')
    expect(healer.breakerOpen).toBe(false)
  })

  it('④ 连续 5 次没渲染 → 熔断：一条汇总 warn，之后连读都不读', async () => {
    chat.client.getMessages.mockResolvedValue([{ media: null }])
    let nextId = 200
    chat.sendMessage.mockImplementation(async () => ({ id: nextId++ }))

    for (let i = 0; i < HEADER_CARD_HEAL_FAILURE_THRESHOLD; i++) {
      await sender.sendToTelegram(chat, textMessage(`m${i}`), groupPair, undefined, mode)
      await healer.waitForIdle()
    }

    expect(healer.breakerOpen).toBe(true)
    expect(chat.client.editMessage).toHaveBeenCalledTimes(HEADER_CARD_HEAL_FAILURE_THRESHOLD)
    // 汇总 warn **只有一条**
    expect(warns.filter(text => text.includes('已停止自动补文字头'))).toHaveLength(1)
    expect(warns.join('\n')).toContain('5 分钟内 5 次未渲染成网页预览')

    chat.client.getMessages.mockClear()
    chat.client.editMessage.mockClear()
    await sender.sendToTelegram(chat, textMessage('after-trip'), groupPair, undefined, mode)
    await healer.waitForIdle()

    expect(chat.client.getMessages).not.toHaveBeenCalled()
    expect(chat.client.editMessage).not.toHaveBeenCalled()
    // 熔断之后也不再刷汇总 warn（一条就够）
    expect(warns.filter(text => text.includes('已停止自动补文字头'))).toHaveLength(1)
  })

  it('同一条消息只验一次：重复排队的第二次直接被挡掉', async () => {
    const saturateHealer = new HeaderCardSelfHealer({
      logger: { debug: () => {}, warn: collectWarn },
      // 定时器不跑，只看排队
      schedule: () => {},
    })
    const request = { client: chat.client, chatId: 100, messageId: 77, fallbackText: '🔴QQUser:' }

    expect(saturateHealer.scheduleVerify(request)).toBe(true)
    expect(saturateHealer.scheduleVerify(request)).toBe(false)
  })

  it('正文超长切段时，校验的是挂着卡片的第一段（不是续篇）', async () => {
    chat.sendMessage.mockReset()
    chat.sendMessage.mockResolvedValueOnce({ id: 501 }).mockResolvedValueOnce({ id: 502 })

    await sender.sendToTelegram(chat, textMessage('x'.repeat(5_000)), groupPair, undefined, mode)
    await healer.waitForIdle()

    expect(chat.sendMessage).toHaveBeenCalledTimes(2)
    expect(chat.client.getMessages.mock.calls[0][1]).toEqual([501])
  })

  it('没有 getMessages 的通道（测试替身 / 非 TG 通道）压根不排队', () => {
    const bareHealer = new HeaderCardSelfHealer({
      logger: { debug: () => {}, warn: collectWarn },
      schedule: () => {
        throw new Error('不该排定时器')
      },
    })
    expect(bareHealer.scheduleVerify({ client: {}, chatId: 100, messageId: 77, fallbackText: 'x' })).toBe(false)
    expect(bareHealer.scheduleVerify({ client: undefined, chatId: undefined, messageId: undefined as any, fallbackText: 'x' })).toBe(false)
  })

  it('默认定时器：8 秒（Telegram 抓 og:image 要到 +3s，3 秒读太早），并且 unref()（不拖住进程退出）', () => {
    const unref = mock()
    const original = globalThis.setTimeout
    const fake = mock(() => ({ unref }))
    ;(globalThis as any).setTimeout = fake
    try {
      const task = mock()
      scheduleHeaderCardCheck(task, HEADER_CARD_VERIFY_DELAY_MS)
      expect(fake.mock.calls[0][1]).toBe(8_000)
      expect(unref).toHaveBeenCalledTimes(1)
    }
    finally {
      ;(globalThis as any).setTimeout = original
    }
  })

  it('⑤ 已被撤回墓碑化（删除线/已撤回文案/shouldHeal=false）的消息不触发自愈覆盖', async () => {
    chat.client.getMessages.mockResolvedValueOnce([{
      id: 77,
      media: null,
      text: 'hello\n\n🗑️ 对方已撤回',
      entities: [{ kind: 'strikethrough', offset: 0, length: 5 }],
    }])
    await sender.sendToTelegram(chat, textMessage('hello'), groupPair, undefined, mode)
    await healer.waitForIdle()
    expect(chat.client.editMessage).not.toHaveBeenCalled()
    expect(healer.failureCount).toBe(0)

    chat.client.getMessages.mockClear()
    const outcome = await healer.verify({
      client: chat.client,
      chatId: 100,
      messageId: 78,
      fallbackText: '🔴QQUser:\nhello',
      shouldHeal: async () => false,
    })
    expect(outcome).toBe('skipped')
    expect(chat.client.getMessages).not.toHaveBeenCalled()
    expect(chat.client.editMessage).not.toHaveBeenCalled()
  })
})

describe('headerCardSelfHeal / 判据', () => {
  it('网页预览的判定：highlevel `media.type` 与原始 TL 的 pending 都算「在」', () => {
    expect(isWebPagePreview({ media: { type: 'webpage' } })).toBe(true)
    expect(isWebPagePreview({ media: null })).toBe(false)
    expect(isWebPagePreview({ media: { type: 'photo' } })).toBe(false)
    expect(isWebPagePreview({ raw: { media: { _: 'messageMediaWebPage', webpage: { _: 'webPage' } } } })).toBe(true)
    // 还在抓（`webPagePending`）：补文字头会和马上出现的卡片叠成「卡片 + 昵称」，当成功
    expect(isWebPagePreview({ raw: { media: { _: 'messageMediaWebPage', webpage: { _: 'webPagePending' } } } })).toBe(true)
    // 抓不到（`webPageEmpty`）**不能**当作「没渲染」去 edit —— 见下一条判据
    expect(isWebPagePreview({ raw: { media: { _: 'messageMediaWebPage', webpage: { _: 'webPageEmpty' } } } })).toBe(false)
    expect(isWebPagePreview(null)).toBe(false)
  })

  /**
   * 事故（2026-11-29T16:02Z）：5 条消息全被判成「没渲染」并 edit，卡片因此消失。
   * nginx access.log 同期显示 TelegramBot 抓 richHeader 10 次、抓 og:image(`/qqAvatar`) 10 次
   * ——服务端每次都真的建了预览。所以「描述符落地了」必须是**独立于**「预览已可渲染」的判据：
   * 只要消息上还挂着 `messageMediaWebPage`，就不许 edit。
   */
  it('描述符落地（任何 `messageMediaWebPage` 变体）→ 不 edit，绝不用自愈把卡片改没', () => {
    expect(hasWebPageMedia({ media: { type: 'webpage' } })).toBe(true)
    expect(hasWebPageMedia({ raw: { media: { _: 'messageMediaWebPage', webpage: { _: 'webPage' } } } })).toBe(true)
    expect(hasWebPageMedia({ raw: { media: { _: 'messageMediaWebPage', webpage: { _: 'webPageEmpty' } } } })).toBe(true)
    // 压根没有媒体 = 描述符真的没落地，这一档才允许 edit
    expect(hasWebPageMedia({ media: null })).toBe(false)
    expect(hasWebPageMedia({ raw: { media: { _: 'messageMediaEmpty' } } })).toBe(false)
  })

  it('文字头：昵称 + 正文，超长只留第一段（edit 也吃 4096 上限）', () => {
    expect(buildHeaderCardFallbackText('🔴若木:\nhello')).toBe('🔴若木:\nhello')
    expect(buildHeaderCardFallbackText('   ')).toBe('')
    const long = `🔴若木:\n${'字'.repeat(5_000)}`
    const first = buildHeaderCardFallbackText(long)
    expect(first.length).toBeLessThanOrEqual(4_096)
    expect(first.startsWith('🔴若木:')).toBe(true)
  })

  it('撤回墓碑判定：删除线实体与撤回文案都能识别', () => {
    expect(isRecalledTombstoneMessage({
      text: '当然',
      entities: [{ _: 'messageEntityStrike', offset: 0, length: 2 }],
    })).toBe(true)
    expect(isRecalledTombstoneMessage({
      text: '原消息\n\n🗑️ 对方已撤回',
    })).toBe(true)
    expect(isRecalledTombstoneMessage({
      text: '普通纯文本',
      entities: [{ _: 'messageEntityBold', offset: 0, length: 2 }],
    })).toBe(false)
  })
})
