import { describe, expect, it } from 'bun:test'
import { Transformer } from '@napi-rs/image'
import { isAnimatedStickerSource, toTelegramStickerWebp } from '../convert.js'

const onePixelPng = Uint8Array.from(atob(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
), char => char.charCodeAt(0))

const ascii = (value: string) => Uint8Array.from(value, char => char.charCodeAt(0))

const onePixelGif = new Uint8Array([
  ...ascii('GIF89a'),
  0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
  0x00, 0x00, 0x00, 0xFF, 0xFF, 0xFF,
  0x21, 0xF9, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x2C, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0x02, 0x02, 0x44, 0x01, 0x00, 0x3B,
])

const animatedWebp = new Uint8Array([
  ...ascii('RIFF'), 0x1A, 0x00, 0x00, 0x00, ...ascii('WEBP'),
  ...ascii('VP8X'), 0x0A, 0x00, 0x00, 0x00,
  0x02, 0x00, 0x00, 0x00, // flags: bit1 = animation
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
])

describe('telegram sticker conversion', () => {
  it('encodes a static image into a 512px webp sticker', async () => {
    const webp = await toTelegramStickerWebp(onePixelPng)

    expect(new TextDecoder().decode(webp.subarray(0, 4))).toBe('RIFF')
    expect(new TextDecoder().decode(webp.subarray(8, 12))).toBe('WEBP')
    // Telegram 静态贴纸：一边正好 512px，体积 ≤512KB
    const meta = new Transformer(webp).metadataSync()
    expect(meta.format).toBe('webp')
    expect(Math.max(meta.width, meta.height)).toBe(512)
    expect(webp.length).toBeLessThanOrEqual(512 * 1024)
  })

  it('keeps the aspect ratio and caps both sides at 512', async () => {
    // 100x20 的透明 png，长边应被拉到 512，短边按比例
    const png = await new Transformer(onePixelPng).resize(100, 20, undefined, undefined).png()
    const webp = await toTelegramStickerWebp(new Uint8Array(png))
    const meta = new Transformer(webp).metadataSync()

    expect(meta.width).toBe(512)
    expect(meta.height).toBeLessThanOrEqual(512)
    expect(meta.height).toBeGreaterThan(1)
  })

  it('rejects an empty source', async () => {
    let error: unknown
    try {
      await toTelegramStickerWebp(new Uint8Array(0))
    }
    catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(Error)
  })

  it('detects animated sources that cannot become static stickers', async () => {
    expect(await isAnimatedStickerSource(onePixelGif)).toBe(true)
    expect(await isAnimatedStickerSource(animatedWebp)).toBe(true)
    expect(await isAnimatedStickerSource(onePixelPng)).toBe(false)
    expect(await isAnimatedStickerSource(ascii('not an image at all'))).toBe(false)
  })
})
