import { describe, expect, it } from 'bun:test'
import {
  bytesFromBase64,
  DEFAULT_NAPCAT_MEDIA_MOUNT,
  describeNapCatResponse,
  isNapCatThumbnailPath,
  looksLikeStillImage,
  MAX_BASE64_DECODED_BYTES,
  mediaFileCodeCandidates,
  napCatMediaPathCandidates,
  napCatVideoOriCandidates,
  pickBase64FromResponse,
} from '../napcatMedia.js'

/**
 * NapCat 媒体取字节的路径 / 文件码工具。
 *
 * 两种挂载写法都要认：
 *   ① `nt_data` 单独挂 → `<mount>/Ptt/2026-11/Ori/a.amr`
 *   ② 整个 `/app/.config/QQ` 挂 → `<mount>/nt_qq_x/nt_data/Ptt/...`
 */

const VOICE_PATH = '/app/.config/QQ/nt_qq_63c2c0f8/nt_data/Ptt/2026-11/Ori/a1b2.amr'
const VIDEO_THUMB = '/app/.config/QQ/nt_qq_63c2c0f8/nt_data/Video/2026-11/Thumb/9b76719cfc54f68039e0a9218c4b2fc8_0.png'

describe('napCatMediaPathCandidates', () => {
  it('nt_data 挂法与整 QQ 目录挂法都给出候选', () => {
    const candidates = napCatMediaPathCandidates(VOICE_PATH, '/app/napcat-data')

    expect(candidates).toContain(VOICE_PATH)
    expect(candidates).toContain('/app/napcat-data/Ptt/2026-11/Ori/a1b2.amr')
    expect(candidates).toContain('/app/napcat-data/nt_qq_63c2c0f8/nt_data/Ptt/2026-11/Ori/a1b2.amr')
  })

  it('默认挂载点是 /app/napcat-data', () => {
    expect(DEFAULT_NAPCAT_MEDIA_MOUNT).toBe('/app/napcat-data')
    expect(napCatMediaPathCandidates(VOICE_PATH)).toContain('/app/napcat-data/Ptt/2026-11/Ori/a1b2.amr')
  })

  it('非绝对路径 / 空值不给候选', () => {
    expect(napCatMediaPathCandidates('a1b2.amr')).toEqual([])
    expect(napCatMediaPathCandidates('')).toEqual([])
    expect(napCatMediaPathCandidates(undefined)).toEqual([])
  })
})

describe('mediaFileCodeCandidates', () => {
  it('语音：文件码在前，容器内路径的 basename 兜底', () => {
    const codes = mediaFileCodeCandidates({ file: 'a1b2.amr', url: VOICE_PATH }, 'audio')
    expect(codes[0]).toBe('a1b2.amr')
  })

  it('视频：缩略图不当文件码，改成猜本体 <hash>.mp4', () => {
    const codes = mediaFileCodeCandidates({ file: VIDEO_THUMB }, 'video')
    expect(codes).toEqual(['9b76719cfc54f68039e0a9218c4b2fc8.mp4'])
  })

  it('视频：真文件码优先于猜测', () => {
    const codes = mediaFileCodeCandidates(
      { qq_file_code: '9b76719cfc54f68039e0a9218c4b2fc8.mp4', file: '9b76719cfc54f68039e0a9218c4b2fc8.mp4' },
      'video',
    )
    expect(codes).toEqual(['9b76719cfc54f68039e0a9218c4b2fc8.mp4'])
  })

  it('什么都给不出来时返回空数组', () => {
    expect(mediaFileCodeCandidates({ url: 'https://cdn/x.mp4' }, 'video')).toEqual([])
    expect(mediaFileCodeCandidates(undefined, 'audio')).toEqual([])
  })
})

describe('base64 / 回包摘要', () => {
  it('解码裸 base64 与 base64:// 前缀', () => {
    expect(new TextDecoder().decode(bytesFromBase64(btoa('hello'))!)).toBe('hello')
    expect(new TextDecoder().decode(bytesFromBase64(`base64://${btoa('hi')}`)!)).toBe('hi')
    expect(bytesFromBase64('!!!not-base64!!!')).toBeUndefined()
    expect(bytesFromBase64(undefined)).toBeUndefined()
    const tooLargeChars = 'A'.repeat(Math.ceil(((MAX_BASE64_DECODED_BYTES + 128) * 4) / 3))
    expect(bytesFromBase64(tooLargeChars)).toBeUndefined()
  })

  it('短 base64 也要认（短语音只有几十个字符）', () => {
    expect(pickBase64FromResponse({ base64: btoa('x') })).toBe(btoa('x'))
    expect(pickBase64FromResponse({ base64: '' })).toBeUndefined()
    expect(pickBase64FromResponse(null)).toBeUndefined()
  })

  it('回包摘要不打印 base64 全文', () => {
    const long = 'A'.repeat(500)
    const text = describeNapCatResponse({ file: '/app/x.amr', base64: long, file_size: 7557 })
    expect(text).toContain('file=/app/x.amr')
    expect(text).toContain('file_size=7557')
    expect(text.length).toBeLessThan(300)
  })

  it('PNG 字节被认成静帧（视频缩略图）', () => {
    expect(looksLikeStillImage(new Uint8Array([0x89, 0x50, 0x4E, 0x47]))).toBe(true)
    expect(looksLikeStillImage(new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0]))).toBe(true)
    expect(looksLikeStillImage(new Uint8Array([0x00, 0x00, 0x00, 0x18]))).toBe(false)
    expect(looksLikeStillImage(undefined)).toBe(false)
  })

  it('识别 NapCat File/Thumb 与 Video/Thumb 缩略图路径并推导 Ori/<hash>.mp4', () => {
    expect(isNapCatThumbnailPath(VIDEO_THUMB)).toBe(true)
    expect(isNapCatThumbnailPath('/app/.config/QQ/nt_qq_1/nt_data/File/Thumb/719d75d1b8816c7a_750.jpg')).toBe(true)
    expect(isNapCatThumbnailPath('/app/.config/QQ/nt_qq_1/nt_data/Video/2026-12/Ori/9b76719cfc54f68039e0a9218c4b2fc8.mp4')).toBe(false)
    expect(napCatVideoOriCandidates(VIDEO_THUMB)).toEqual([
      '/app/.config/QQ/nt_qq_63c2c0f8/nt_data/Video/2026-11/Ori/9b76719cfc54f68039e0a9218c4b2fc8.mp4',
    ])
  })
})
