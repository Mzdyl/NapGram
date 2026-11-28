import { describe, expect, it } from 'bun:test'
import {
  ALBUM_MEDIA_TYPES,
  MEDIA_TYPES,
  QQ_FILE_CODE_MEDIA_TYPES,
  QQ_HYDRATABLE_MEDIA_TYPES,
  QQ_MATERIALIZED_MEDIA_TYPES,
  QQ_MEDIA_TYPES,
  SPLIT_MEDIA_TYPES,
} from '../mediaTypes'

/**
 * 这几组集合是 5 处各写一遍的「同一个概念」，成员差异都是**有意的谓词差异**。
 * 这里把成员锁死，避免以后有人「顺手统一」改掉行为。
 */
describe('media type sets', () => {
  it('locks each set to its documented members', () => {
    expect([...MEDIA_TYPES]).toEqual(['image', 'video', 'record', 'audio', 'file', 'animation', 'sticker', 'flash', 'mface'])
    expect([...ALBUM_MEDIA_TYPES]).toEqual(['image', 'video', 'animation', 'sticker'])
    expect([...SPLIT_MEDIA_TYPES]).toEqual(['audio', 'image', 'animation', 'video'])
    expect([...QQ_HYDRATABLE_MEDIA_TYPES]).toEqual(['image', 'video', 'record', 'audio', 'file'])
    expect([...QQ_FILE_CODE_MEDIA_TYPES]).toEqual(['record', 'audio', 'video', 'file'])
    expect([...QQ_MATERIALIZED_MEDIA_TYPES]).toEqual(['image', 'video', 'audio', 'file'])
    expect([...QQ_MEDIA_TYPES]).toEqual(['image', 'video', 'record', 'audio', 'file'])
  })

  it('keeps every set inside the vocabulary', () => {
    const vocabulary = new Set(MEDIA_TYPES)
    for (const set of [ALBUM_MEDIA_TYPES, SPLIT_MEDIA_TYPES, QQ_MEDIA_TYPES, QQ_HYDRATABLE_MEDIA_TYPES, QQ_FILE_CODE_MEDIA_TYPES, QQ_MATERIALIZED_MEDIA_TYPES]) {
      for (const type of set)
        expect(vocabulary.has(type)).toBe(true)
    }
  })

  it('keeps the QQ-side vs TG-side split', () => {
    // `record` 是 QQ/NapCat 的语音段名，TG 侧没有它
    expect(QQ_MEDIA_TYPES).toContain('record')
    expect(ALBUM_MEDIA_TYPES).not.toContain('record')
    expect(SPLIT_MEDIA_TYPES).not.toContain('record')

    // `animation`/`sticker` 是 TG 侧概念，NapCat 段里是 image(+gif)
    expect(ALBUM_MEDIA_TYPES).toContain('animation')
    expect(QQ_MEDIA_TYPES).not.toContain('animation')
    expect(QQ_MEDIA_TYPES).not.toContain('sticker')

    // 闪照/商城表情只在自己的运行时探测里按类型认，没有集合过滤它们
    expect(MEDIA_TYPES).toContain('flash')
    expect(MEDIA_TYPES).toContain('mface')
  })

  it('keeps image out of the file-code set but inside hydration', () => {
    // 图片自带 CDN 直链：可以水合，但绝不能把 `file` 覆盖成容器内路径
    expect(QQ_HYDRATABLE_MEDIA_TYPES).toContain('image')
    expect(QQ_FILE_CODE_MEDIA_TYPES).not.toContain('image')
  })

  it('keeps the QQ media set as the union of hydration and file-code', () => {
    const union = new Set([...QQ_HYDRATABLE_MEDIA_TYPES, ...QQ_FILE_CODE_MEDIA_TYPES])
    expect([...QQ_MEDIA_TYPES].sort()).toEqual([...union].sort())
    expect([...QQ_FILE_CODE_MEDIA_TYPES].every(type => QQ_MEDIA_TYPES.includes(type))).toBe(true)
  })
})
