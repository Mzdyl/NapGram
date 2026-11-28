import { describe, expect, it } from 'bun:test'
import {
  FORWARD_COLOR_EMOJIS,
  forwardColorEmoji,
  forwardColorIndex,
  formatSenderLabel,
} from '../emoji.js'

describe('forwardColorEmoji', () => {
  it('ships nine distinct dots in the Q2TG order', () => {
    expect(FORWARD_COLOR_EMOJIS).toHaveLength(9)
    expect(new Set(FORWARD_COLOR_EMOJIS).size).toBe(9)
    expect(FORWARD_COLOR_EMOJIS[0]).toBe('🔴')
    expect(FORWARD_COLOR_EMOJIS[8]).toBe('🟤')
  })

  it('maps a numeric uin with uin % 9, exactly like Q2TG emoji.color', () => {
    expect(forwardColorEmoji('123456789')).toBe('🔴') // 123456789 % 9 === 0
    expect(forwardColorEmoji(0)).toBe('🔴')
    expect(forwardColorEmoji(1)).toBe('🟠')
    expect(forwardColorEmoji(8)).toBe('🟤')
    expect(forwardColorEmoji(9)).toBe('🔴')
    expect(forwardColorEmoji(100)).toBe('🟠')
    expect(forwardColorEmoji(101)).toBe('🟡')
  })

  it('keeps negative chat ids inside the palette', () => {
    const index = forwardColorIndex('-100500')
    expect(index).toBeGreaterThanOrEqual(0)
    expect(index).toBeLessThan(FORWARD_COLOR_EMOJIS.length)
    expect(forwardColorEmoji('-100500')).toBe('🟢')
  })

  it('is stable for non-numeric ids (no random seed, no locale)', () => {
    expect(forwardColorEmoji('q1')).toBe('⚫️')
    expect(forwardColorEmoji('q1')).toBe(forwardColorEmoji('q1'))
    expect(forwardColorEmoji('q1')).toBe(forwardColorEmoji('q1'))
    // 同一批 id 反复求值不变，且都落在调色板内
    for (const id of ['q1', 'q2', 'qq-abc', 'telegram:42']) {
      expect(FORWARD_COLOR_EMOJIS).toContain(forwardColorEmoji(id) as any)
      expect(forwardColorEmoji(id)).toBe(forwardColorEmoji(id))
    }
  })

  it('gives consecutive uins different colours', () => {
    expect(forwardColorEmoji(100)).not.toBe(forwardColorEmoji(101))
  })

  it('handles empty and bigint inputs without throwing', () => {
    expect(forwardColorIndex(undefined)).toBe(0)
    expect(forwardColorIndex(null)).toBe(0)
    expect(forwardColorIndex('')).toBe(0)
    expect(forwardColorEmoji(100n)).toBe('🟠')
  })
})

describe('formatSenderLabel', () => {
  it('prefixes the nickname with a dot and drops the QQ number', () => {
    const label = formatSenderLabel('张三', 123456789)

    expect(label).toBe('🔴张三')
    expect(label).not.toContain('123456789')
    expect(label).not.toContain('(')
  })

  it('keeps the same dot for the same sender across calls', () => {
    expect(formatSenderLabel('张三', '123456789')).toBe(formatSenderLabel('张三', '123456789'))
    expect(formatSenderLabel('李四', '123456789')).toBe('🔴李四')
  })

  it('falls back to the uin when the nickname is missing', () => {
    expect(formatSenderLabel('', '123456789')).toBe('🔴123456789')
    expect(formatSenderLabel('   ', 42)).toBe('⚫️42') // 42 % 9 === 6
  })

  it('returns an empty label when neither name nor uin is known', () => {
    expect(formatSenderLabel(undefined, undefined)).toBe('')
    expect(formatSenderLabel('', '')).toBe('')
  })
})
