import { bytesFromUtf8 } from '../../../../../../shared/utils/binary.js'
import { basename, joinPath } from '../../../../../../shared/utils/path.js'
import { env } from '@napgram/env-kit'
import { silk } from '@napgram/media-kit'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { ForwardMediaPreparer } from '../MediaPreparer.js'

const fileIOMocks = {
  readBytes: mock().mockResolvedValue(bytesFromUtf8('dummy')),
  readText: mock(),
  write: mock().mockResolvedValue(0),
  exists: mock().mockResolvedValue(true),
  access: mock().mockResolvedValue(undefined),
  mkdir: mock().mockResolvedValue(undefined),
  mkdtemp: mock(),
  stat: mock().mockResolvedValue({ size: 100 }),
  readdir: mock().mockResolvedValue([]),
  remove: mock().mockResolvedValue(undefined),
  unlink: mock().mockResolvedValue(undefined),
  rename: mock().mockResolvedValue(undefined),
  copyFile: mock().mockResolvedValue(undefined),
}

mock.module('@napgram/runtime-kit', () => ({
  runtimeFileIO: fileIOMocks,
  spawnFileWithBun: mock().mockResolvedValue({ command: [], stdout: '', stderr: '', exitCode: 0 }),
}))

mock.module('@napgram/media-kit', () => ({
  silk: {
    encode: mock(),
    decode: mock(),
  },
}))

mock.module('@napgram/env-kit', () => ({
  env: {
    ENABLE_AUTO_RECALL: true,
    TG_MEDIA_TTL_SECONDS: undefined,
    DATA_DIR: '/tmp',
    CACHE_DIR: '/tmp/cache',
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

describe('forwardMediaPreparer', () => {
  const mockInstance = {
    tgBot: {
      downloadMedia: mock(),
      downloadMediaToTempFile: mock(),
    },
  } as any
  const mockMediaFeature = {
    downloadMedia: mock(),
  } as any

  beforeEach(() => {
    fileIOMocks.access.mockResolvedValue(undefined)
    fileIOMocks.readBytes.mockResolvedValue(bytesFromUtf8('dummy'))
    fileIOMocks.write.mockResolvedValue(0)
    fileIOMocks.mkdir.mockResolvedValue(undefined)
    fileIOMocks.stat.mockResolvedValue({ size: 100 } as any)
  })

  it('prepareMediaForQQ skip sticker', async () => {
    const preparer = new ForwardMediaPreparer(mockInstance, mockMediaFeature)
    const msg: any = {
      content: [{ type: 'image', data: { isSticker: true, file: 'sticker' } }],
    }
    await preparer.prepareMediaForQQ(msg)
    expect(msg.content[0].data.file).toBe('sticker')
  })

  it('prepareMediaForQQ handles image/video', async () => {
    const preparer = new ForwardMediaPreparer(mockInstance, mockMediaFeature)
    const msg: any = {
      content: [
        { type: 'image', data: { file: 'img.jpg' } },
        { type: 'video', data: { file: 'vid.mp4' } },
      ],
    }
    spyOn(preparer, 'ensureBufferOrPath').mockResolvedValue('path/to/file')
    spyOn(preparer, 'ensureFilePath').mockResolvedValue('http://example.com/file')

    await preparer.prepareMediaForQQ(msg)
    expect(msg.content[0].data.file).toBe('http://example.com/file')
  })

  it('prepareMediaForQQ handles audio with silk encoding', async () => {
    const preparer = new ForwardMediaPreparer(mockInstance, mockMediaFeature)
    const msg: any = {
      content: [{ type: 'audio', data: { file: 'aud.ogg' } }],
    }
    spyOn(preparer, 'ensureBufferOrPath').mockResolvedValue('path/to/aud.ogg')
    spyOn(preparer, 'ensureFilePath')
      .mockResolvedValueOnce('path/to/aud.ogg') // first call inside audio block
      .mockResolvedValueOnce('http://example.com/aud.silk') // second call after encode

    ;(silk as any).encode.mockResolvedValueOnce(bytesFromUtf8('silk-data'))

    await preparer.prepareMediaForQQ(msg)
    expect(msg.content[0].data.file).toBe('http://example.com/aud.silk')
  })

  it('prepareMediaForQQ falls back to file when silk encode fails', async () => {
    const preparer = new ForwardMediaPreparer(mockInstance, mockMediaFeature)
    const msg: any = {
      content: [{ type: 'audio', data: { file: 'aud.ogg' } }],
    }
    spyOn(preparer, 'ensureBufferOrPath').mockResolvedValue('path/to/aud.ogg')
    spyOn(preparer, 'ensureFilePath').mockResolvedValue('path/to/aud.ogg')
    ;(silk as any).encode.mockRejectedValueOnce(new Error('fail'))

    await preparer.prepareMediaForQQ(msg)
    expect(msg.content[0].type).toBe('file')
    expect(msg.content[0].data.file).toBe('path/to/aud.ogg')
    expect(msg.content[0].data.filename).toBe(basename('path/to/aud.ogg'))
  })

  it('ensureBufferOrPath handles different cases', async () => {
    const preparer = new ForwardMediaPreparer(mockInstance, mockMediaFeature)

    // Case 1: Already buffer
    const buf = bytesFromUtf8('data')
    expect(await preparer.ensureBufferOrPath({ data: { file: buf } } as any)).toBe(buf)

    // Case 2: Local file
    expect(await preparer.ensureBufferOrPath({ data: { file: '/local/path' } } as any)).toBe('/local/path')

    // Case 3: URL
    mockMediaFeature.downloadMedia.mockResolvedValueOnce(bytesFromUtf8('downloaded'))
    expect(await preparer.ensureBufferOrPath({ data: { file: 'http://example.com/img' } } as any)).toEqual(bytesFromUtf8('downloaded'))

    // Case 4: TG object
    mockInstance.tgBot.downloadMedia.mockResolvedValueOnce(bytesFromUtf8('tg-data'))
    expect(await preparer.ensureBufferOrPath({ data: { file: { fileId: '123' } } } as any)).toEqual(bytesFromUtf8('tg-data'))
  })

  it('prepareMediaForQQ converts failing media to text', async () => {
    const preparer = new ForwardMediaPreparer(mockInstance, mockMediaFeature)
    const msg: any = {
      content: [{ type: 'image', data: { file: 'img.jpg' } }],
    }
    spyOn(preparer, 'ensureBufferOrPath').mockRejectedValueOnce(new Error('boom'))

    await preparer.prepareMediaForQQ(msg)
    expect(msg.content[0].type).toBe('text')
    // 占位由 contentRenderer 按**原类型**渲染（先改 type 会退化成空串）
    expect(msg.content[0].data.text).toBe('[图片]')
  })

  it('ensureBufferOrPath downloads when local file missing', async () => {
    const preparer = new ForwardMediaPreparer(mockInstance, mockMediaFeature)
    fileIOMocks.access.mockRejectedValueOnce(new Error('missing'))
    mockMediaFeature.downloadMedia.mockResolvedValueOnce(bytesFromUtf8('fallback'))

    const result = await preparer.ensureBufferOrPath({ data: { file: '/missing/path' } } as any)
    expect(mockMediaFeature.downloadMedia).toHaveBeenCalledWith('/missing/path')
    expect(result).toEqual(bytesFromUtf8('fallback'))
  })

  // 语音能力已并入 `shared/media/audio.ts`（底包），不再挂在 preparer 上：
  // 行为断言留在底包用例里，这里只钉「senders 侧不再有这两份实现」。
  it('senders 不再暴露 prepareAudioSource / convertAudioToOgg', () => {
    const preparer = new ForwardMediaPreparer(mockInstance, mockMediaFeature) as any
    expect(preparer.prepareAudioSource).toBeUndefined()
    expect(preparer.convertAudioToOgg).toBeUndefined()
    expect(preparer.waitFileStable).toBeUndefined()
  })

  it('ensureFilePath returns web endpoint url or local path', async () => {
    const preparer = new ForwardMediaPreparer(mockInstance, mockMediaFeature)
    const buf = bytesFromUtf8('data')

    const url = await preparer.ensureFilePath(buf, '.txt')
    expect(url).toContain(env.WEB_ENDPOINT)

    const local = await preparer.ensureFilePath(buf, '.txt', true)
    expect(String(local)).toContain(joinPath(env.DATA_DIR, 'temp'))
  })

  it('构造时 media 为 undefined，稍后赋值 → 下载路径能用上它', async () => {
    const lateMedia = {
      downloadMedia: mock().mockResolvedValue(bytesFromUtf8('late-bytes')),
    } as any
    let current: any
    const preparer = new ForwardMediaPreparer(mockInstance, () => current)

    current = lateMedia
    const result = await preparer.ensureBufferOrPath(
      { type: 'image', data: { file: 'http://example.com/late.jpg' } } as any,
      { forceDownload: true },
    )

    expect(lateMedia.downloadMedia).toHaveBeenCalledWith('http://example.com/late.jpg')
    expect(result).toEqual(bytesFromUtf8('late-bytes'))
  })

  it('构造时就传实例 → 行为不变（不走 getter 分支）', async () => {
    const directMedia = {
      downloadMedia: mock().mockResolvedValue(bytesFromUtf8('direct-bytes')),
    } as any
    const preparer = new ForwardMediaPreparer(mockInstance, directMedia)

    const result = await preparer.ensureBufferOrPath(
      { type: 'image', data: { file: 'http://example.com/direct.jpg' } } as any,
      { forceDownload: true },
    )

    expect(directMedia.downloadMedia).toHaveBeenCalledWith('http://example.com/direct.jpg')
    expect(result).toEqual(bytesFromUtf8('direct-bytes'))
  })

  it('ensureBufferOrPath supports TG download to temp file when prefer path', async () => {
    const preparer = new ForwardMediaPreparer(mockInstance, mockMediaFeature)
    mockInstance.tgBot.downloadMediaToTempFile.mockResolvedValueOnce('/tmp/file.png')

    const result = await preparer.ensureBufferOrPath(
      { data: { file: { fileId: '123' } } } as any,
      { prefer: 'path', prefix: 'tg-image', ext: '.png' },
    )

    expect(result).toBe('/tmp/file.png')
    expect(mockInstance.tgBot.downloadMediaToTempFile).toHaveBeenCalled()
  })
  describe('下载闸门（超限不下载）', () => {
    const MB = 1024 * 1024

    afterEach(() => {
      delete process.env.TG2QQ_MAX_VIDEO_MB
      delete process.env.TG2QQ_MAX_FILE_MB
    })

    it('video > 200MB 不调用下载，走 contentRenderer 占位', async () => {
      const preparer = new ForwardMediaPreparer(mockInstance, mockMediaFeature)
      const msg: any = {
        content: [{ type: 'video', data: { file: 'vid.mp4', size: 201 * MB } }],
      }
      const bufferSpy = spyOn(preparer, 'ensureBufferOrPath')
      const pathSpy = spyOn(preparer, 'ensureFilePath')
      const warnSpy = spyOn((preparer as any).logger, 'warn')

      await preparer.prepareMediaForQQ(msg)

      expect(bufferSpy).not.toHaveBeenCalled()
      expect(pathSpy).not.toHaveBeenCalled()
      expect(msg.content[0].type).toBe('text')
      expect(msg.content[0].data).toEqual({ text: '[视频]' })
      // 日志必须带实际体积与阈值，否则线上无法判断是「超限」还是「下载失败」
      expect(warnSpy.mock.calls.some(call => String(call[0]).includes('[media-gate]')
        && String(call[0]).includes('201.0MB')
        && String(call[0]).includes('200.0MB'))).toBe(true)
    })

    it('video 未超限仍照常下载并落盘', async () => {
      const preparer = new ForwardMediaPreparer(mockInstance, mockMediaFeature)
      const msg: any = {
        content: [{ type: 'video', data: { file: 'vid.mp4', size: 199 * MB } }],
      }
      const bufferSpy = spyOn(preparer, 'ensureBufferOrPath').mockResolvedValue('vid.mp4')
      const pathSpy = spyOn(preparer, 'ensureFilePath').mockResolvedValue('http://example.com/vid.mp4')

      await preparer.prepareMediaForQQ(msg)

      expect(bufferSpy).toHaveBeenCalledTimes(1)
      expect(pathSpy).toHaveBeenCalledTimes(1)
      expect(msg.content[0]).toEqual({ type: 'video', data: { file: 'http://example.com/vid.mp4', size: 199 * MB } })
    })

    it('file > 50MB 不下载，占位保留文件名', async () => {
      const preparer = new ForwardMediaPreparer(mockInstance, mockMediaFeature)
      const msg: any = {
        content: [{ type: 'file', data: { file: 'big.bin', filename: 'big.bin', size: 51 * MB } }],
      }
      const bufferSpy = spyOn(preparer, 'ensureBufferOrPath')

      await preparer.prepareMediaForQQ(msg)

      expect(bufferSpy).not.toHaveBeenCalled()
      expect(msg.content[0].type).toBe('text')
      expect(msg.content[0].data).toEqual({ text: '[文件:big.bin]' })
    })

    it('阈值可由 env 覆盖（TG2QQ_MAX_VIDEO_MB）', async () => {
      process.env.TG2QQ_MAX_VIDEO_MB = '1'
      const preparer = new ForwardMediaPreparer(mockInstance, mockMediaFeature)
      const msg: any = {
        content: [{ type: 'video', data: { file: 'vid.mp4', size: 2 * MB } }],
      }
      const bufferSpy = spyOn(preparer, 'ensureBufferOrPath')

      await preparer.prepareMediaForQQ(msg)

      expect(bufferSpy).not.toHaveBeenCalled()
      expect(msg.content[0].type).toBe('text')
    })

    it('体积未知时不阻断（保持原逻辑）', async () => {
      const preparer = new ForwardMediaPreparer(mockInstance, mockMediaFeature)
      const msg: any = {
        content: [{ type: 'video', data: { file: 'vid.mp4' } }],
      }
      const bufferSpy = spyOn(preparer, 'ensureBufferOrPath').mockResolvedValue('vid.mp4')
      spyOn(preparer, 'ensureFilePath').mockResolvedValue('http://example.com/vid.mp4')

      await preparer.prepareMediaForQQ(msg)

      expect(bufferSpy).toHaveBeenCalledTimes(1)
      expect(msg.content[0].type).toBe('video')
    })
  })
})
