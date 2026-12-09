import { describe, expect, it, mock } from 'bun:test'
import {
  hydrateIncomingMedia,
  isHttpMediaUrl,
  MEDIA_HYDRATION_TIMEOUT_MS,
  needsMediaHydration,
  normalizeSegmentMediaUrls,
  segmentsNeedingHydration,
} from '../mediaHydration.js'

/**
 * 入站媒体补全的回归背景（实证）：
 *   NapCat 的 `get_file` → `downloadRichMedia` 会在 NTEvent 上卡几十秒，
 *   Naplink 侧还是 30s × 4 次重试；而这段逻辑跑在消息事件里，整条消息被拖住，
 *   超时抛错时事件根本不 emit —— 图就是这么「静默消失」的。
 *
 * 铁律：
 *   ① 段里已有 http(s) 直链 → 一次 get_file 都不发
 *   ② 缺直链才补，且整批最多等 8s，失败只 warn
 *   ③ 已带直链里的 `&amp;` 必须还原（带签名的 QQ CDN 地址多转义一次就 403）
 */

function loggerSpy() {
  return {
    debug: mock(),
    warn: mock(),
    error: mock(),
    info: mock(),
  }
}

describe('needsMediaHydration', () => {
  it('已有 http(s) url 的图片段不需要补全', () => {
    expect(needsMediaHydration({
      type: 'image',
      data: { url: 'https://multimedia.nt.qq.com.cn/download?fileid=x', file: 'ABC.image' },
    })).toBe(false)
  })

  it('file 本身是 http 直链时也不需要补全', () => {
    expect(needsMediaHydration({
      type: 'image',
      data: { file: 'https://gchat.qpic.cn/gchatpic_new/0/0-0-ABC/0' },
    })).toBe(false)
  })

  it('只有 NapCat file id 的图片段需要补全，非图片段（video/record/audio/file）不进水合', () => {
    expect(needsMediaHydration({ type: 'image', data: { file: 'ABC.image' } })).toBe(true)
    expect(needsMediaHydration({ type: 'image', data: { file_id: 'ABC.image' } })).toBe(true)
    expect(needsMediaHydration({ type: 'file', data: { file_id: '/app/napcat/tmp/a.pdf' } })).toBe(false)
    expect(needsMediaHydration({ type: 'video', data: { file: 'v.mp4' } })).toBe(false)
    expect(needsMediaHydration({ type: 'record', data: { file: 'r.amr' } })).toBe(false)
    expect(needsMediaHydration({ type: 'audio', data: { file: 'a.mp3' } })).toBe(false)
  })

  it('非媒体段 / 空段直接跳过', () => {
    expect(needsMediaHydration({ type: 'text', data: { text: 'hi' } })).toBe(false)
    expect(needsMediaHydration({ type: 'image', data: null })).toBe(false)
    expect(needsMediaHydration(null)).toBe(false)
  })

  it('isHttpMediaUrl 认协议相对地址', () => {
    expect(isHttpMediaUrl('//gchat.qpic.cn/a.jpg')).toBe(true)
    expect(isHttpMediaUrl('/app/napcat/tmp/a.jpg')).toBe(false)
    expect(isHttpMediaUrl('ABC.image')).toBe(false)
  })
})

describe('normalizeSegmentMediaUrls', () => {
  it('把 &amp; 还原成 &（否则签名地址 403）', () => {
    const segments: any[] = [
      { type: 'image', data: { url: 'https://gchat.qpic.cn/a?x=1&amp;y=2', file: 'a.jpg' } },
      { type: 'image', data: { url: 'https://gchat.qpic.cn/plain?x=1&y=2' } },
    ]
    expect(normalizeSegmentMediaUrls(segments)).toBe(1)
    expect(segments[0].data.url).toBe('https://gchat.qpic.cn/a?x=1&y=2')
    expect(segments[1].data.url).toBe('https://gchat.qpic.cn/plain?x=1&y=2')
  })
})

describe('hydrateIncomingMedia', () => {
  it('① 全是带直链的图片 → 一次 NapCat 都不调', async () => {
    const client = { hydrateMessage: mock() }
    const segments: any[] = [
      { type: 'image', data: { url: 'https://multimedia.nt.qq.com.cn/a?x=1&amp;y=2', file: 'a.image' } },
      { type: 'image', data: { url: 'https://gchat.qpic.cn/b.jpg', file: 'b.image' } },
      { type: 'text', data: { text: 'hi' } },
    ]

    const result = await hydrateIncomingMedia(client, segments, loggerSpy())

    expect(client.hydrateMessage).not.toHaveBeenCalled()
    expect(result.pending).toBe(0)
    expect(result.skipped).toBe(3)
  })

  it('② 只有缺直链的段才进补全队列', async () => {
    const client = { hydrateMessage: mock().mockResolvedValue(undefined) }
    const missing = { type: 'image', data: { file: 'C.image' } }
    const segments: any[] = [
      { type: 'image', data: { url: 'https://gchat.qpic.cn/a.jpg', file: 'a.image' } },
      missing,
    ]

    const result = await hydrateIncomingMedia(client, segments, loggerSpy())

    expect(client.hydrateMessage).toHaveBeenCalledTimes(1)
    expect(client.hydrateMessage.mock.calls[0][0]).toEqual([missing])
    expect(result.pending).toBe(1)
  })

  it('③ 补全超时 → 只 warn，绝不把事件抛掉', async () => {
    const client = { hydrateMessage: mock(() => new Promise(() => {})) }
    const logger = loggerSpy()
    const segments: any[] = [{ type: 'image', data: { file: 'D.image' } }]

    const startedAt = Date.now()
    const result = await hydrateIncomingMedia(client, segments, logger, { timeoutMs: 50 })
    const elapsed = Date.now() - startedAt

    expect(result.timedOut).toBe(true)
    expect(elapsed).toBeLessThan(2_000)
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('④ 补全抛错（NapCat 断开等）→ 同样只 warn，消息照常继续', async () => {
    const client = { hydrateMessage: mock().mockRejectedValue(new Error('get_file failed')) }
    const logger = loggerSpy()
    const segments: any[] = [{ type: 'image', data: { file: 'E.image' } }]

    const result = await hydrateIncomingMedia(client, segments, logger)

    expect(result.timedOut).toBe(false)
    expect(result.pending).toBe(1)
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('没有任何 hydrateMessage 能力时安静跳过', async () => {
    const logger = loggerSpy()
    const segments: any[] = [{ type: 'image', data: { file: 'F.image' } }]

    const result = await hydrateIncomingMedia({}, segments, logger)

    expect(result.pending).toBe(1)
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('默认预算就是 8s（不是 Naplink 的 30s × 4）', () => {
    expect(MEDIA_HYDRATION_TIMEOUT_MS).toBe(8_000)
  })

  it('segments 不是数组时不炸', () => {
    expect(segmentsNeedingHydration(undefined)).toEqual([])
    expect(normalizeSegmentMediaUrls(undefined)).toBe(0)
  })

  it('存在 apiClient.call 时优先用 get_file + retries:0 补全图片，超时后不写回迟到结果', async () => {
    const call = mock().mockResolvedValue({
      data: { url: 'https://gchat.qpic.cn/hydrated?a=1&amp;b=2', file: 'hydrated.jpg' },
    })
    const hydrateMessage = mock()
    const seg: any = { type: 'image', data: { file: 'IMG_1.image' } }

    const res = await hydrateIncomingMedia(
      { apiClient: { call }, hydrateMessage } as any,
      [seg],
      loggerSpy(),
      { timeoutMs: 2_000 },
    )

    expect(call).toHaveBeenCalledWith('get_file', { file: 'IMG_1.image' }, { timeout: 2_000, retries: 0 })
    expect(hydrateMessage).not.toHaveBeenCalled()
    expect(res.timedOut).toBe(false)
    expect(seg.data.url).toBe('https://gchat.qpic.cn/hydrated?a=1&b=2')
    expect(seg.data.file).toBe('hydrated.jpg')

    // 超时后迟到回包不应覆盖原段数据
    let resolveLate!: (v: any) => void
    const lateCall = mock(() => new Promise(resolve => { resolveLate = resolve }))
    const lateSeg: any = { type: 'image', data: { file: 'LATE.image' } }
    const lateRes = await hydrateIncomingMedia(
      { apiClient: { call: lateCall } } as any,
      [lateSeg],
      loggerSpy(),
      { timeoutMs: 25 },
    )
    expect(lateRes.timedOut).toBe(true)
    resolveLate({ url: 'https://gchat.qpic.cn/late.jpg', file: 'late.jpg' })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(lateSeg.data.url).toBeUndefined()
    expect(lateSeg.data.file).toBe('LATE.image')
  })
})
