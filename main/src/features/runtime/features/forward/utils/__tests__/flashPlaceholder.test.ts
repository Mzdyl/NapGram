import type { UnifiedMessage } from '@napgram/message-kit'
import { beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * QQ 闪照回退链单测：
 * ① get_msg 返回带 url 的图片段 → 产出图片内容
 * ② get_msg 只有文本 → 回退干净文案 `[闪照]`
 * ③ get_msg 抛错 → 回退干净文案 `[闪照]`，并且只 warn 不重试
 * 另外覆盖：CQ 码兜底、原始段兜底、幂等、超时、非闪照消息不动。
 */

const warnMock = mock()
const debugMock = mock()

mock.module('@napgram/logger-kit', () => ({
  getLogger: mock(() => ({ debug: debugMock, info: mock(), warn: warnMock, error: mock(), trace: mock() })),
}))

const PLACEHOLDER = '[闪照]请使用新版手机QQ查看闪照。'

function flashMessage(overrides: Partial<UnifiedMessage> = {}): UnifiedMessage {
  return {
    id: 'flash-1',
    platform: 'qq',
    sender: { id: '111', name: 'Tester' },
    chat: { id: '222', type: 'group' },
    content: [{ type: 'text', data: { text: PLACEHOLDER } }],
    timestamp: 1_700_000_000_000,
    ...overrides,
  } as UnifiedMessage
}

let mod: typeof import('../flashPlaceholder.js')

beforeEach(async () => {
  mock.clearAllMocks()
  if (!mod)
    mod = await import('../flashPlaceholder.js')
  mod.__resetFlashProbeCache()
})

describe('flashPlaceholder text helpers', () => {
  it('detects the QQ flash placeholder text (half/full width brackets)', () => {
    expect(mod.isFlashPlaceholderText(PLACEHOLDER)).toBe(true)
    expect(mod.isFlashPlaceholderText('[闪照]')).toBe(true)
    expect(mod.isFlashPlaceholderText('［闪照］请使用新版手机QQ查看闪照。')).toBe(true)
    expect(mod.isFlashPlaceholderText('hello [闪照]')).toBe(false)
    expect(mod.isFlashPlaceholderText(undefined)).toBe(false)
  })

  it('collapses the client hint into a clean [闪照] caption', () => {
    expect(mod.cleanFlashPlaceholderText(PLACEHOLDER)).toBe('[闪照]')
    expect(mod.cleanFlashPlaceholderText('[闪照]请使用新版手机QQ查看闪照。')).toBe('[闪照]')
    expect(mod.cleanFlashPlaceholderText('[闪照]')).toBe('[闪照]')
    expect(mod.cleanFlashPlaceholderText('普通文本')).toBe('普通文本')
  })
})

describe('resolveQQFlashPlaceholder', () => {
  it('produces image content when get_msg returns an image url', async () => {
    const qqClient = {
      getMessage: mock().mockResolvedValue({
        ...flashMessage(),
        content: [{ type: 'image', data: { url: 'https://gchat.qpic.cn/gchatpic_new/flash.jpg' } }],
      }),
    }

    const msg = flashMessage({ id: 'flash-img' })
    const outcome = await mod.resolveQQFlashPlaceholder(msg, qqClient as any)

    expect(outcome).toBe('image')
    expect(qqClient.getMessage).toHaveBeenCalledWith('flash-img')
    expect(msg.content).toHaveLength(1)
    expect(msg.content[0].type).toBe('image')
    expect((msg.content[0].data as any).url).toBe('https://gchat.qpic.cn/gchatpic_new/flash.jpg')
    // 用户只要能看到图，不需要闪照语义
    expect((msg.content[0].data as any).isSpoiler).toBe(false)
  })

  it('also recovers the image from raw segments or a CQ code', async () => {
    const fromRawSegment = {
      getMessage: mock().mockResolvedValue({
        ...flashMessage(),
        metadata: {
          raw: {
            message: [
              { type: 'text', data: { text: PLACEHOLDER } },
              { type: 'flash', data: { url: 'https://multimedia.nt.qq.com.cn/flash-raw.jpg' } },
            ],
          },
        },
      }),
    }
    const msgFromRaw = flashMessage({ id: 'flash-raw' })
    expect(await mod.resolveQQFlashPlaceholder(msgFromRaw, fromRawSegment as any)).toBe('image')
    expect((msgFromRaw.content[0].data as any).url).toBe('https://multimedia.nt.qq.com.cn/flash-raw.jpg')

    const fromCq = {
      getMessage: mock().mockResolvedValue({
        ...flashMessage(),
        metadata: {
          raw: {
            message: [{ type: 'text', data: { text: PLACEHOLDER } }],
            raw_message: '&#91;闪照&#93;请使用新版手机QQ查看闪照。[CQ:flash,file=abc.image,url=https://gchat.qpic.cn/flash-cq.jpg]',
          },
        },
      }),
    }
    const msgFromCq = flashMessage({ id: 'flash-cq' })
    expect(await mod.resolveQQFlashPlaceholder(msgFromCq, fromCq as any)).toBe('image')
    expect((msgFromCq.content[0].data as any).url).toBe('https://gchat.qpic.cn/flash-cq.jpg')
  })

  it('falls back to a clean [闪照] caption when get_msg only has text', async () => {
    const qqClient = {
      getMessage: mock().mockResolvedValue({
        ...flashMessage(),
        content: [{ type: 'text', data: { text: PLACEHOLDER } }],
      }),
    }

    const msg = flashMessage({ id: 'flash-text' })
    const outcome = await mod.resolveQQFlashPlaceholder(msg, qqClient as any)

    expect(outcome).toBe('text')
    expect(msg.content).toHaveLength(1)
    expect(msg.content[0].type).toBe('text')
    expect((msg.content[0].data as any).text).toBe('[闪照]')
    expect(warnMock).not.toHaveBeenCalled()
  })

  it('falls back to a clean [闪照] caption and only warns when get_msg throws', async () => {
    const qqClient = { getMessage: mock().mockRejectedValue(new Error('消息不存在')) }

    const msg = flashMessage({ id: 'flash-error' })
    const outcome = await mod.resolveQQFlashPlaceholder(msg, qqClient as any)

    expect(outcome).toBe('text')
    expect((msg.content[0].data as any).text).toBe('[闪照]')
    expect(qqClient.getMessage).toHaveBeenCalledTimes(1)
    expect(warnMock).toHaveBeenCalledTimes(1)
  })

  it('probes each message only once (idempotent, no retry storm)', async () => {
    const qqClient = { getMessage: mock().mockRejectedValue(new Error('boom')) }

    const msg = flashMessage({ id: 'flash-once' })
    await mod.resolveQQFlashPlaceholder(msg, qqClient as any)
    const again = flashMessage({ id: 'flash-once' })
    const outcome = await mod.resolveQQFlashPlaceholder(again, qqClient as any)

    expect(outcome).toBe('text')
    expect(qqClient.getMessage).toHaveBeenCalledTimes(1)
    expect((again.content[0].data as any).text).toBe('[闪照]')
  })

  it('times out instead of blocking the forward path', async () => {
    const qqClient = { getMessage: mock().mockReturnValue(new Promise(() => {})) }

    const msg = flashMessage({ id: 'flash-timeout' })
    const startedAt = Date.now()
    const outcome = await mod.resolveQQFlashPlaceholder(msg, qqClient as any, { timeoutMs: 20 })

    expect(outcome).toBe('text')
    expect((msg.content[0].data as any).text).toBe('[闪照]')
    expect(Date.now() - startedAt).toBeLessThan(1000)
  })

  it('leaves non-flash messages untouched', async () => {
    const qqClient = { getMessage: mock() }

    const plain = flashMessage({ id: 'plain', content: [{ type: 'text', data: { text: 'hello' } }] })
    expect(await mod.resolveQQFlashPlaceholder(plain, qqClient as any)).toBe('skipped')
    expect((plain.content[0].data as any).text).toBe('hello')

    const alreadyImage = flashMessage({
      id: 'already-image',
      content: [{ type: 'image', data: { url: 'https://example.com/a.jpg' } }],
    })
    expect(await mod.resolveQQFlashPlaceholder(alreadyImage, qqClient as any)).toBe('skipped')
    expect(qqClient.getMessage).not.toHaveBeenCalled()
  })

  it('falls back to text when no QQ client is available', async () => {
    const msg = flashMessage({ id: 'flash-no-client' })
    expect(await mod.resolveQQFlashPlaceholder(msg, undefined)).toBe('text')
    expect((msg.content[0].data as any).text).toBe('[闪照]')
  })
})
