import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * QQ→TG 两个最贵的转码各自的缓存（`research/reports/cmp-media-detail.md` #1 / #8）：
 *   1. QQ 表情 → TG 原生贴纸：`toTelegramStickerWebp`（sharp 解码 + 最多 6 次 webp 重编码）
 *      命中 `CACHE_DIR/qq-sticker-<id>.webp` 就一次编码都不跑；
 *   2. QQ 动图 → MP4：`toTelegramAnimationMp4` 必须拿到 `qq-gif-<id>` 这个稳定键
 *      （否则它只能在临时文件里全量重转，产物用完即删）。
 *
 * 这里把 `@napgram/media-kit` 的两个编码函数包一层计数：真实的编码实现不参与，
 * 数的是「调用了几次」——这正是缓存要消灭的成本。
 */

const cacheDir = mkdtempSync(join(tmpdir(), 'napgram-sticker-cache-'))
const dataDir = mkdtempSync(join(tmpdir(), 'napgram-sticker-data-'))

const encodeCalls = { sticker: 0, animation: 0, animationKeys: [] as Array<string | undefined> }

const realMediaKit = await import('@napgram/media-kit')

const STICKER_WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])

mock.module('@napgram/media-kit', () => ({
  ...realMediaKit,
  toTelegramStickerWebp: mock(async () => {
    encodeCalls.sticker++
    return STICKER_WEBP
  }),
  toTelegramAnimationMp4: mock(async (_source: Uint8Array | string, options?: { cacheKey?: string }) => {
    encodeCalls.animation++
    encodeCalls.animationKeys.push(options?.cacheKey)
    return { data: new Uint8Array([0x00, 0x00, 0x00, 0x18]), mime: 'video/mp4', width: 32, height: 32, duration: 1 }
  }),
}))

mock.module('@napgram/env-kit', () => ({
  env: {
    CACHE_DIR: cacheDir,
    DATA_DIR: dataDir,
    ENABLE_AUTO_RECALL: true,
    TG_MEDIA_TTL_SECONDS: undefined,
    WEB_ENDPOINT: 'http://napgram-dev:8080',
  },
  flags: { DISABLE_RICH_HEADER: 1 },
  normalizeUserIdentity: (value: unknown) => String(value ?? '').trim(),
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

const realDbKit = await import('@napgram/db-kit')

mock.module('@napgram/db-kit', () => ({
  ...realDbKit,
  db: {
    insert: mock(() => ({
      values: mock(() => ({
        returning: mock().mockResolvedValue([{ id: 1 }]),
      })),
    })),
  },
  schema: { forwardMultiple: { id: 'id' } },
}))

const { TelegramSender } = await import('../TelegramSender.js')

/** 一个 1x1 PNG 的签名（`fileTypeFromBuffer` 只认头，够 `isAnimatedStickerSource` 判静态） */
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D])

const STICKER_URL = 'https://gchat.qpic.cn/gchatpic_new/0/0-0-CAFEBABE01/0?term=2'

function makeSender() {
  return new TelegramSender({ id: 1, flags: 0, tgBot: { downloadMedia: mock() } } as any)
}

describe('QQ→TG 贴纸 / 动图的编码缓存', () => {
  beforeEach(() => {
    encodeCalls.sticker = 0
    encodeCalls.animation = 0
    encodeCalls.animationKeys.length = 0
    rmSync(cacheDir, { recursive: true, force: true })
  })

  afterAll(() => {
    rmSync(cacheDir, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('同一个 file 第二次调用不再重新编码（走 CACHE_DIR/qq-sticker-*.webp）', async () => {
    const sender = makeSender() as any
    const content = { type: 'sticker', data: { file: STICKER_URL, isSticker: true } }
    const normalized = { fileName: 'CAFEBABE01.png', data: PNG_BYTES }

    const first = await sender.buildStickerMedia(normalized, content)
    expect(encodeCalls.sticker).toBe(1)
    expect(first.type).toBe('sticker')
    expect(first.fileMime).toBe('image/webp')
    expect(Array.from(first.file)).toEqual(Array.from(STICKER_WEBP))

    const second = await sender.buildStickerMedia(normalized, content)
    expect(encodeCalls.sticker).toBe(1)
    expect(Array.from(second.file)).toEqual(Array.from(STICKER_WEBP))
    // 键来自 URL 的内容身份（不是恒为 `/0` 的 basename）
    expect(second.fileName).toBe('CAFEBABE01.webp')
  })

  it('另一张表情不会读到上一张的缓存（键不同）', async () => {
    const sender = makeSender() as any
    await sender.buildStickerMedia(
      { fileName: 'A.png', data: PNG_BYTES },
      { type: 'sticker', data: { file: 'https://gchat.qpic.cn/gchatpic_new/0/0-0-AAAA1111/0?term=2', isSticker: true } },
    )
    await sender.buildStickerMedia(
      { fileName: 'B.png', data: PNG_BYTES },
      { type: 'sticker', data: { file: 'https://gchat.qpic.cn/gchatpic_new/0/0-0-BBBB2222/0?term=2', isSticker: true } },
    )

    expect(encodeCalls.sticker).toBe(2)
  })

  it('拿不到稳定键（源是内存字节）时走原逻辑：每次都编码、不缓存', async () => {
    const sender = makeSender() as any
    const content = { type: 'sticker', data: { isSticker: true } }
    const normalized = { fileName: 'inline.png', data: PNG_BYTES }

    await sender.buildStickerMedia(normalized, content)
    await sender.buildStickerMedia(normalized, content)

    expect(encodeCalls.sticker).toBe(2)
  })

  it('QQ 动图转 mp4 必须带 qq-gif-<稳定 id> 这个键（否则没有缓存可命）', async () => {
    const sender = makeSender() as any

    await sender.toAnimationMedia(
      { fileName: 'CAFEBABE01.gif', data: PNG_BYTES },
      { type: 'image', data: { file: 'https://gchat.qpic.cn/gchatpic_new/0/0-0-AAAA1111/0?term=2' } },
    )

    expect(encodeCalls.animation).toBe(1)
    expect(encodeCalls.animationKeys[0]).toBe('qq-gif-gchat.qpic.cn_gchatpic_new_0_0-0-AAAA1111_0')
  })

  it('动图源没有稳定身份时不传 cacheKey（宁可重转，也不写一次性键进 CACHE_DIR）', async () => {
    const sender = makeSender() as any

    await sender.toAnimationMedia({ fileName: 'x.gif', data: PNG_BYTES } as any)

    expect(encodeCalls.animation).toBe(1)
    expect(encodeCalls.animationKeys[0]).toBeUndefined()
  })
})
