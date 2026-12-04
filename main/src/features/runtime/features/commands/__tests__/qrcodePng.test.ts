import { describe, expect, it } from 'bun:test'
import { encodeQrMatrix, renderQrCodePng } from '../utils/qrcodePng.js'

const PNG_MAGIC = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]

describe('qrcodePng', () => {
  it('encodes a square boolean QR matrix with standard finder patterns', () => {
    const matrix = encodeQrMatrix('https://xui.ptlogin2.qq.com/ssl/ptqrlogin?test=1')
    expect(matrix.length).toBeGreaterThanOrEqual(21)
    expect((matrix.length - 17) % 4).toBe(0)
    for (const row of matrix) {
      expect(row).toHaveLength(matrix.length)
    }

    // Top-left 7x7 finder pattern outer ring is dark, center 3x3 is dark
    for (let i = 0; i < 7; i++) {
      expect(matrix[0]![i]).toBe(true)
      expect(matrix[6]![i]).toBe(true)
      expect(matrix[i]![0]).toBe(true)
      expect(matrix[i]![6]).toBe(true)
    }
    expect(matrix[1]![1]).toBe(false)
    expect(matrix[3]![3]).toBe(true)
  })

  it('encodes UTF-8 strings without throwing', () => {
    const matrix = encodeQrMatrix('你好 NapGram 扫码登录')
    expect(matrix.length).toBeGreaterThanOrEqual(21)
  })

  it('throws on empty text', () => {
    expect(() => encodeQrMatrix('')).toThrow()
  })

  it('renders a valid PNG buffer with expected IHDR dimensions', async () => {
    const text = 'https://ssl.ptlogin2.qq.com/qr?sig=abcdef123456'
    const matrix = encodeQrMatrix(text)
    const scale = 6
    const margin = 3
    const png = await renderQrCodePng(text, { scale, margin })

    expect(png.length).toBeGreaterThan(64)
    expect(Array.from(png.subarray(0, 8))).toEqual(PNG_MAGIC)

    // PNG IHDR chunk starts at byte 8: [len(4), 'IHDR'(4), width(4), height(4)]
    expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR')
    const width = png.readUInt32BE(16)
    const height = png.readUInt32BE(20)
    const expectedSize = (matrix.length + margin * 2) * scale
    expect(width).toBe(expectedSize)
    expect(height).toBe(expectedSize)
  })
})
