import { describe, expect, it } from 'bun:test'
import { getQqFaceChannelLink, getQqFaceChannelPost, QQ_FACE_CHANNEL } from '../qfaceChannel.js'

describe('qfaceChannel', () => {
  it('points at the public qq_face sticker channel', () => {
    expect(QQ_FACE_CHANNEL).toBe('qq_face')
  })

  it('maps common QQ faces to channel posts', () => {
    expect(getQqFaceChannelPost(0)).toBe(4)
    expect(getQqFaceChannelPost(5)).toBe(434)
    expect(getQqFaceChannelLink(0)).toBe('https://t.me/qq_face/4')
  })

  it('points at the sticker post, never at its label post', () => {
    // 频道实测结构：说明帖 `349: /坚强` = 265，贴纸本体 = 266（reply→265）。
    // 表值必须是贴纸帖，否则 TG 按 og:description 生成的卡片只有「349: /坚强」这行字。
    expect(getQqFaceChannelPost(349)).toBe(266)
    expect(getQqFaceChannelPost(349)).not.toBe(265)
    expect(getQqFaceChannelPost(428)).toBe(426)
    expect(getQqFaceChannelPost(401)).toBe(371)
  })

  it('leaves the ten lottie-only faces unmapped', () => {
    // Q2TG 里这 10 个走 lottie 贴纸包，qq_face 频道没有对应帖子 → 只输出名字
    for (const id of [376, 377, 378, 380, 381, 383, 429, 430, 431, 432])
      expect(getQqFaceChannelPost(id)).toBeUndefined()
  })

  it('accepts numeric strings coming from NapCat payloads', () => {
    expect(getQqFaceChannelLink('0')).toBe('https://t.me/qq_face/4')
  })

  it('returns undefined for faces the channel does not cover', () => {
    expect(getQqFaceChannelPost(376)).toBeUndefined()
    expect(getQqFaceChannelLink(376)).toBeUndefined()
    expect(getQqFaceChannelLink(undefined)).toBeUndefined()
    expect(getQqFaceChannelLink('not-a-number')).toBeUndefined()
  })
})
