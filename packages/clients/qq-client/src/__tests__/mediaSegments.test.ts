import { describe, expect, it } from 'bun:test'
import {
  isMediaFileCode,
  MEDIA_FILE_CODE_KEY,
  MEDIA_LOCAL_PATH_KEY,
  resolveMediaSegmentCode,
  restoreMediaSegmentCodes,
  snapshotMediaSegmentCodes,
} from '../mediaSegments.js'

/**
 * 语音 / 视频段的文件码保护。
 *
 * 线上故障（NapCat 4.5.20 + NapLink hydrate）：
 *   `CQ:record,file=33563d8d…amr,path=/app/.config/QQ/…/Ori/33563d8d….amr`
 *   水合把 `file` 覆盖成容器内路径后，`get_record` 再也拿不到元素 →
 *   `MediaFetchError: No audio source available` → `[语音获取失败]`。
 */

describe('mediaSegments / 文件码快照与写回', () => {
  it('语音：水合覆盖 file 后仍能拿回文件码，容器内路径降级成 url 提示', () => {
    const segment: any = {
      type: 'record',
      data: {
        file: '33563d8de1a24c2d9f0a5b7c8d9e0f11.amr',
        path: '/app/.config/QQ/nt_qq_63c2c0f8/nt_data/Ptt/2026-11/Ori/33563d8de1a24c2d9f0a5b7c8d9e0f11.amr',
        file_size: 7557,
      },
    }

    const snapshot = snapshotMediaSegmentCodes([segment])
    expect(snapshot.size).toBe(1)

    // hydrateMedia 就地覆盖成 get_file 返回的容器内路径（线上就是这样丢的）
    segment.data.url = segment.data.path
    segment.data.file = segment.data.path

    const result = restoreMediaSegmentCodes([segment], snapshot)

    expect(result.restored).toBe(1)
    expect(segment.data.file).toBe('33563d8de1a24c2d9f0a5b7c8d9e0f11.amr')
    expect(segment.data[MEDIA_FILE_CODE_KEY]).toBe('33563d8de1a24c2d9f0a5b7c8d9e0f11.amr')
    // 语音保留 url 槽给挂载兜底
    expect(segment.data.url).toBe(segment.data[MEDIA_LOCAL_PATH_KEY])
    expect(segment.data.url).toContain('/nt_data/Ptt/2026-11/Ori/')
  })

  it('视频：缩略图路径不会被留在 url/file 里当「本体」', () => {
    const thumb = '/app/.config/QQ/nt_qq_63c2c0f8/nt_data/Video/2026-11/Thumb/9b76719cfc54f68039e0a9218c4b2fc8_0.png'
    const segment: any = {
      type: 'video',
      data: {
        file: '9b76719cfc54f68039e0a9218c4b2fc8.mp4',
        path: thumb,
        url: thumb,
        file_size: 123456,
      },
    }

    const snapshot = snapshotMediaSegmentCodes([segment])

    // hydrateMedia 把 url/file 一起覆盖成 get_file 返回的缩略图路径
    segment.data.file = thumb
    segment.data.url = thumb

    const result = restoreMediaSegmentCodes([segment], snapshot)

    expect(result.restored).toBe(1)
    expect(result.dropped).toBe(1)
    expect(segment.data.file).toBe('9b76719cfc54f68039e0a9218c4b2fc8.mp4')
    expect(segment.data.url).toBeUndefined()
    expect(segment.data[MEDIA_LOCAL_PATH_KEY]).toBe(thumb)
  })

  it('已带公网直链的段完全不碰', () => {
    const segment: any = {
      type: 'video',
      data: {
        file: 'https://multimedia.nt.qq.com.cn/download?fileid=abc',
        url: 'https://multimedia.nt.qq.com.cn/download?fileid=abc',
      },
    }

    const snapshot = snapshotMediaSegmentCodes([segment])
    const before = JSON.stringify(segment)

    const result = restoreMediaSegmentCodes([segment], snapshot)

    expect(result).toEqual({ restored: 0, dropped: 0 })
    expect(JSON.stringify(segment)).toBe(before)
  })

  it('图片段不参与（自带直链，改它只会添乱）', () => {
    const segment: any = {
      type: 'image',
      data: { file: 'abc.image', path: '/app/.config/QQ/nt_qq_x/nt_data/Pic/abc.image' },
    }
    expect(snapshotMediaSegmentCodes([segment]).size).toBe(0)
  })

  it('只有容器内路径、没有文件码时，用 basename 当文件码', () => {
    const segment: any = {
      type: 'record',
      data: { path: '/app/.config/QQ/nt_qq_x/nt_data/Ptt/2026-11/Ori/abcd1234.amr' },
    }
    const snapshot = snapshotMediaSegmentCodes([segment])
    expect(snapshot.get(segment)?.code).toBe('abcd1234.amr')
  })
})

describe('mediaSegments / 文件码判据', () => {
  it('接受 NapCat 文件码，拒绝 url 与带目录的路径', () => {
    expect(isMediaFileCode('33563d8d.amr')).toBe(true)
    expect(isMediaFileCode('9b76719cfc54f68039e0a9218c4b2fc8.mp4')).toBe(true)
    expect(isMediaFileCode('https://x/y.amr')).toBe(false)
    expect(isMediaFileCode('/app/a.amr')).toBe(false)
    expect(isMediaFileCode('file:///app/a.amr')).toBe(false)
    expect(isMediaFileCode('')).toBe(false)
    expect(isMediaFileCode(undefined)).toBe(false)
  })

  it('resolveMediaSegmentCode 优先 file，其次 file_id，最后 basename', () => {
    expect(resolveMediaSegmentCode({ file: 'a.amr' })).toBe('a.amr')
    expect(resolveMediaSegmentCode({ file_id: 'b.mp4' })).toBe('b.mp4')
    expect(resolveMediaSegmentCode({ path: '/app/x/nt_data/Ptt/c.amr' })).toBe('c.amr')
    expect(resolveMediaSegmentCode({ file: 'https://cdn/x.amr' })).toBe('x.amr')
    expect(resolveMediaSegmentCode({})).toBeUndefined()
  })
})
