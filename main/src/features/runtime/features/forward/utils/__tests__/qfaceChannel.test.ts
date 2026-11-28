import { describe, expect, it } from 'bun:test'
import { getQqFaceChannelLink, getQqFaceChannelPost, QQ_FACE_CHANNEL } from '../qfaceChannel.js'

describe('qfaceChannel', () => {
  it('points at the public qq_face sticker channel', () => {
    expect(QQ_FACE_CHANNEL).toBe('qq_face')
  })

  it('maps common QQ faces to channel posts', () => {
    expect(getQqFaceChannelPost(0)).toBe(3)
    expect(getQqFaceChannelPost(5)).toBe(433)
    expect(getQqFaceChannelLink(0)).toBe('https://t.me/qq_face/3')
  })

  it('accepts numeric strings coming from NapCat payloads', () => {
    expect(getQqFaceChannelLink('0')).toBe('https://t.me/qq_face/3')
  })

  it('returns undefined for faces the channel does not cover', () => {
    expect(getQqFaceChannelPost(376)).toBeUndefined()
    expect(getQqFaceChannelLink(376)).toBeUndefined()
    expect(getQqFaceChannelLink(undefined)).toBeUndefined()
    expect(getQqFaceChannelLink('not-a-number')).toBeUndefined()
  })
})
