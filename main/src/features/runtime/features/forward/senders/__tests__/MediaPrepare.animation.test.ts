import { bytesFromUtf8 } from '../../../../../../shared/utils/binary.js'
import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { ForwardMediaPreparer } from '../MediaPreparer.js'

/**
 * 动图（TG animation → QQ .gif）这条链的契约：
 *   缓存命中 → 0 下载 0 转码；源已是 gif → 不过 ffmpeg；
 *   转码失败 → 退内联视频；视频也退不了 → 文本占位 `[图片发送失败]`。
 * 拆分（`mediaPrepare/animation.ts`）只搬了位置，这些行为一条都不能变。
 */

const fileIOMocks = {
  readBytes: mock().mockResolvedValue(bytesFromUtf8('dummy')),
  readText: mock(),
  write: mock().mockResolvedValue(0),
  exists: mock().mockResolvedValue(false),
  access: mock().mockResolvedValue(undefined),
  mkdir: mock().mockResolvedValue(undefined),
  mkdtemp: mock(),
  stat: mock().mockResolvedValue({ size: 2048 }),
  readdir: mock().mockResolvedValue([]),
  remove: mock().mockResolvedValue(undefined),
  unlink: mock().mockResolvedValue(undefined),
  rename: mock().mockResolvedValue(undefined),
  copyFile: mock().mockResolvedValue(undefined),
}

const convertMocks = {
  video2gif: mock(),
  cachedGifPath: mock(),
  cached: mock(),
}

mock.module('@napgram/runtime-kit', () => ({
  runtimeFileIO: fileIOMocks,
  spawnFileWithBun: mock().mockResolvedValue({ command: [], stdout: '', stderr: '', exitCode: 0 }),
}))

mock.module('@napgram/media-kit', () => ({
  convert: convertMocks,
  silk: { encode: mock(), decode: mock() },
  runFfmpegGated: mock(),
}))

mock.module('@napgram/env-kit', () => ({
  env: {
    DATA_DIR: '/data',
    CACHE_DIR: '/cache',
    WEB_ENDPOINT: 'http://napgram-dev:8080',
  },
}))

mock.module('@napgram/logger-kit', () => ({
  getLogger: mock(() => ({
    debug: mock(),
    info: mock(),
    warn: mock(),
    error: mock(),
    trace: mock(),
  })),
}))

describe('forwardMediaPreparer animation', () => {
  const tgBot = {
    downloadMedia: mock(),
    downloadMediaToTempFile: mock(),
  }
  const media = { downloadMedia: mock() }

  const build = () => new ForwardMediaPreparer({ tgBot } as any, media as any, () => 'rendered')

  beforeEach(() => {
    mock.clearAllMocks()
    fileIOMocks.exists.mockResolvedValue(false)
    fileIOMocks.stat.mockResolvedValue({ size: 2048 } as any)
    fileIOMocks.readBytes.mockResolvedValue(bytesFromUtf8('dummy'))
  })

  it('缓存命中：0 下载 / 0 转码，直接用 <key>.gif', async () => {
    const preparer = build()
    fileIOMocks.exists.mockResolvedValue(true)

    const msg: any = {
      content: [{ type: 'animation', data: { file: { fileId: 'F1' }, mimeType: 'video/mp4' } }],
    }
    await preparer.prepareMediaForQQ(msg)

    expect(fileIOMocks.exists).toHaveBeenCalledWith('/cache/tg-gif-F1.gif')
    expect(tgBot.downloadMedia).not.toHaveBeenCalled()
    expect(media.downloadMedia).not.toHaveBeenCalled()
    expect(convertMocks.video2gif).not.toHaveBeenCalled()
    expect(msg.content[0].data.file).toBe('/cache/tg-gif-F1.gif')
    expect(msg.content[0].data.isGif).toBe(true)
    expect(msg.content[0].data.mimeType).toBe('image/gif')
  })

  it('源已经是 gif 字节：不过 ffmpeg，只发布', async () => {
    const preparer = build()
    const gifBytes = bytesFromUtf8('GIF89a')
    const publish = spyOn(preparer, 'ensureFilePath').mockResolvedValue('http://napgram-dev:8080/temp/x.gif')

    const msg: any = {
      content: [{ type: 'animation', data: { file: gifBytes, mimeType: 'image/gif' } }],
    }
    await preparer.prepareMediaForQQ(msg)

    expect(convertMocks.video2gif).not.toHaveBeenCalled()
    expect(publish).toHaveBeenCalledWith(gifBytes, '.gif', undefined, undefined)
    expect(msg.content[0].data.file).toBe('http://napgram-dev:8080/temp/x.gif')
    expect(msg.content[0].data.isGif).toBe(true)
  })

  it('缓存未命中 + 视频源：按 tg-gif-<fileId> 转码并复用产物路径', async () => {
    const preparer = build()
    convertMocks.video2gif.mockResolvedValueOnce('/cache/tg-gif-F2.gif')
    tgBot.downloadMedia.mockResolvedValueOnce(bytesFromUtf8('mp4-bytes'))

    const msg: any = {
      content: [{ type: 'animation', data: { file: { fileId: 'F2' }, mimeType: 'video/mp4' } }],
    }
    await preparer.prepareMediaForQQ(msg)

    expect(convertMocks.video2gif).toHaveBeenCalledWith('tg-gif-F2', expect.any(Function), false)
    expect(msg.content[0].data.file).toBe('/cache/tg-gif-F2.gif')
  })

  it('转码失败 → 退内联视频（保留时长/剧透标记）', async () => {
    const preparer = build()
    convertMocks.video2gif.mockRejectedValueOnce(new Error('ffmpeg boom'))
    spyOn(preparer, 'ensureFilePath').mockResolvedValue('http://napgram-dev:8080/temp/v.mp4')

    const msg: any = {
      content: [{
        type: 'animation',
        data: { file: bytesFromUtf8('mp4-bytes'), mimeType: 'video/mp4', duration: 7, isSpoiler: true },
      }],
    }
    await preparer.prepareMediaForQQ(msg)

    expect(msg.content[0].type).toBe('video')
    expect(msg.content[0].data).toEqual({
      file: 'http://napgram-dev:8080/temp/v.mp4',
      duration: 7,
      isSpoiler: true,
    })
  })

  it('内联视频也失败 → 文本占位 [图片发送失败]', async () => {
    const preparer = build()
    convertMocks.video2gif.mockRejectedValueOnce(new Error('ffmpeg boom'))
    spyOn(preparer, 'ensureBufferOrPath').mockResolvedValue(undefined)
    spyOn(preparer, 'ensureFilePath').mockResolvedValue(undefined)

    const msg: any = {
      content: [{ type: 'animation', data: { file: { fileId: 'F3' }, mimeType: 'video/mp4' } }],
    }
    await preparer.prepareMediaForQQ(msg)

    expect(msg.content[0].type).toBe('text')
    expect(msg.content[0].data.text).toBe('[图片发送失败]')
  })

  it('image + isGif 也走动图链（QQ 只认真 .gif 字节）', async () => {
    const preparer = build()
    fileIOMocks.exists.mockResolvedValue(true)

    const msg: any = {
      content: [{ type: 'image', data: { isGif: true, file: { fileId: 'F4' } } }],
    }
    await preparer.prepareMediaForQQ(msg)

    expect(msg.content[0].data.file).toBe('/cache/tg-gif-F4.gif')
  })
})
