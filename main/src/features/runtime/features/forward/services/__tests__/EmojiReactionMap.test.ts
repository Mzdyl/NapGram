import { describe, expect, it } from 'bun:test'
import {
  ALLOWED_TG_REACTIONS,
  normalizeTgEmoji,
  qqEmojiIdToTgEmoji,
  tgEmojiToQqEmojiId,
} from '../EmojiReactionMap.js'

describe('EmojiReactionMap', () => {
  it('normalizes TG emoji by stripping FE0F variation selector and trimming', () => {
    expect(normalizeTgEmoji(' ❤️ ')).toBe('❤')
    expect(normalizeTgEmoji('❤️‍🔥')).toBe('❤‍🔥')
    expect(normalizeTgEmoji('👍')).toBe('👍')
  })

  it('contains normalized standard TG reactions without FE0F', () => {
    expect(ALLOWED_TG_REACTIONS.has('👍')).toBe(true)
    expect(ALLOWED_TG_REACTIONS.has('❤')).toBe(true)
    expect(ALLOWED_TG_REACTIONS.has('❤‍🔥')).toBe(true)
    for (const emoji of ALLOWED_TG_REACTIONS) {
      expect(emoji.includes('\uFE0F')).toBe(false)
    }
  })

  describe('tgEmojiToQqEmojiId', () => {
    it('maps curated TG reactions including FE0F and multi-codepoint variants', () => {
      expect(tgEmojiToQqEmojiId('👍')).toBe('128077')
      expect(tgEmojiToQqEmojiId('👎')).toBe('128078')
      expect(tgEmojiToQqEmojiId('❤️')).toBe('10084')
      expect(tgEmojiToQqEmojiId('❤‍🔥')).toBe('128293')
      expect(tgEmojiToQqEmojiId('❤️‍🔥')).toBe('128293')
      expect(tgEmojiToQqEmojiId('🔥')).toBe('128293')
      expect(tgEmojiToQqEmojiId('⚡')).toBe('9889')
      expect(tgEmojiToQqEmojiId('🫡')).toBe('129761')
      expect(tgEmojiToQqEmojiId('🤯')).toBe('129327')
    })

    it('falls back to decimal codepoint for other single-codepoint emojis >= 9728', () => {
      expect(tgEmojiToQqEmojiId('🐳')).toBe(String('🐳'.codePointAt(0)))
      expect(tgEmojiToQqEmojiId('🍌')).toBe(String('🍌'.codePointAt(0)))
    })

    it('returns undefined for empty, ASCII, or unmapped multi-codepoint strings', () => {
      expect(tgEmojiToQqEmojiId('')).toBeUndefined()
      expect(tgEmojiToQqEmojiId('A')).toBeUndefined()
      expect(tgEmojiToQqEmojiId('👨‍💻')).toBeUndefined()
    })
  })

  describe('qqEmojiIdToTgEmoji', () => {
    it('maps curated QFace IDs (<= 999) to valid TG reactions', () => {
      expect(qqEmojiIdToTgEmoji('76')).toBe('👍')
      expect(qqEmojiIdToTgEmoji(201)).toBe('👍')
      expect(qqEmojiIdToTgEmoji('124')).toBe('👌')
      expect(qqEmojiIdToTgEmoji('66')).toBe('❤')
      expect(qqEmojiIdToTgEmoji('319')).toBe('❤')
      expect(qqEmojiIdToTgEmoji('320')).toBe('🎉')
      expect(qqEmojiIdToTgEmoji('424')).toBe('🔥')
      expect(qqEmojiIdToTgEmoji('212')).toBe('👀')
      expect(qqEmojiIdToTgEmoji('86')).toBe('😡')
      expect(qqEmojiIdToTgEmoji('178')).toBe('😎')
      expect(qqEmojiIdToTgEmoji('999')).toBeUndefined()
    })

    it('maps Unicode decimal codepoints (>= 1000) and normalizes near-equivalents', () => {
      expect(qqEmojiIdToTgEmoji('128077')).toBe('👍')
      expect(qqEmojiIdToTgEmoji(10084)).toBe('❤')
      // 😂 -> 🤣
      expect(qqEmojiIdToTgEmoji(0x1F602)).toBe('🤣')
      // 😊 / 😄 / 😆 -> 😁
      expect(qqEmojiIdToTgEmoji(0x1F60A)).toBe('😁')
      expect(qqEmojiIdToTgEmoji(0x1F604)).toBe('😁')
      expect(qqEmojiIdToTgEmoji(0x1F606)).toBe('😁')
      // ✨ / 🎊 -> 🎉
      expect(qqEmojiIdToTgEmoji(0x2728)).toBe('🎉')
      expect(qqEmojiIdToTgEmoji(0x1F38A)).toBe('🎉')
      // 💖 / 💕 / 💗 -> ❤
      expect(qqEmojiIdToTgEmoji(0x1F496)).toBe('❤')
      expect(qqEmojiIdToTgEmoji(0x1F495)).toBe('❤')
      expect(qqEmojiIdToTgEmoji(0x1F497)).toBe('❤')
    })

    it('rejects disallowed Unicode emojis and invalid IDs', () => {
      // 🚀 is not in standard Telegram reaction set
      expect(qqEmojiIdToTgEmoji(0x1F680)).toBeUndefined()
      expect(qqEmojiIdToTgEmoji('abc')).toBeUndefined()
      expect(qqEmojiIdToTgEmoji(-1)).toBeUndefined()
      expect(qqEmojiIdToTgEmoji(0x110000)).toBeUndefined()
    })
  })
})
