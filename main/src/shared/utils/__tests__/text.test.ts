import { describe, expect, it } from 'bun:test'
import { truncateCodePoints, truncateCodeUnits } from '../text'

describe('truncateCodeUnits', () => {
  it('returns the input untouched when it fits', () => {
    expect(truncateCodeUnits('abc', 3)).toBe('abc')
    expect(truncateCodeUnits('abc', 10)).toBe('abc')
    expect(truncateCodeUnits('', 0)).toBe('')
  })

  it('keeps `limit` UTF-16 code units and appends the ellipsis', () => {
    expect(truncateCodeUnits('abcdef', 3)).toBe('abc…')
    expect(truncateCodeUnits('https://gchat.qpic.cn/a?b=c', 8)).toBe('https://…')
  })

  it('accepts a custom ellipsis', () => {
    expect(truncateCodeUnits('abcdef', 2, '...')).toBe('ab...')
    expect(truncateCodeUnits('abcdef', 2, '')).toBe('ab')
  })

  it('is allowed to slice a surrogate pair in half (that is the log-scene contract)', () => {
    // 码元口径：'😀a'.length === 3，切 1 个码元只剩高位代理项。
    expect(truncateCodeUnits('😀a', 1)).toBe('😀a'.slice(0, 1) + '…')
  })
})

describe('truncateCodePoints', () => {
  it('returns the input untouched when it fits', () => {
    expect(truncateCodePoints('abc', 3)).toBe('abc')
    expect(truncateCodePoints('abc', 99)).toBe('abc')
  })

  it('counts code points, not code units', () => {
    // '😀😀'.length === 4，但只有 2 个码点。
    expect(truncateCodePoints('😀😀', 2)).toBe('😀😀')
    expect(truncateCodePoints('😀😀', 1)).toBe('😀…')
  })

  it('never leaves half a surrogate pair behind', () => {
    const cut = truncateCodePoints('a😀b😀c', 3)
    expect(cut).toBe('a😀b…')
    expect(Array.from(cut).some(char => char.length === 1 && char.charCodeAt(0) >= 0xD800 && char.charCodeAt(0) <= 0xDBFF)).toBe(false)
  })

  it('accepts a custom ellipsis (forward brief passes its own)', () => {
    expect(truncateCodePoints('abcdef', 4, '~')).toBe('abcd~')
  })
})
