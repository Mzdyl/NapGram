import { outputWriteFlight } from '@napgram/runtime-kit'
import { beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'

// 与 src/convert.ts 的 GIF_MAX_FILTER 保持一致（ffmpeg filter 里的逗号需要转义）
const GIF_MAX_FILTER = 'fps=12,scale=min(320\\,iw):-2:flags=lanczos'

const bytes = (value: string) => new TextEncoder().encode(value)

let convert: typeof import('../convert.js').default

const fileIOMocks = {
  readBytes: mock().mockResolvedValue(bytes('cached')),
  readText: mock(),
  write: mock().mockResolvedValue(0),
  exists: mock().mockResolvedValue(false),
  access: mock(),
  mkdir: mock().mockResolvedValue(undefined),
  mkdtemp: mock(),
  stat: mock().mockResolvedValue({ size: 10 }),
  readdir: mock(),
  remove: mock().mockResolvedValue(undefined),
  unlink: mock().mockResolvedValue(undefined),
  rename: mock().mockResolvedValue(undefined),
}

const envMock = (() => ({
  env: {
    CACHE_DIR: '/cache',
    DATA_DIR: '/data',
  }
}))()

const loggerMocks = (() => ({
  debug: mock(),
  info: mock(),
  warn: mock(),
  error: mock(),
}))()

const fileTypeMocks = (() => ({
  fileTypeFromBuffer: mock(),
}))()

const nativeImageMocks = {
  constructor: mock(),
  metadataSync: mock().mockReturnValue({ width: 100, height: 100 }),
  resize: mock(),
  png: mock().mockResolvedValue(bytes('png')),
}

class TransformerMock {
  constructor(input: Uint8Array) {
    nativeImageMocks.constructor(input)
  }

  metadataSync() {
    return nativeImageMocks.metadataSync()
  }

  resize(...args: unknown[]) {
    nativeImageMocks.resize(...args)
    return this
  }

  png() {
    return nativeImageMocks.png()
  }
}

const ffmpegMocks = (() => ({
  convertWithFfmpeg: mock().mockResolvedValue(undefined),
}))()

const tgsMocks = (() => ({
  tgsToGif: mock().mockResolvedValue(undefined),
}))()

const tempMocks = (() => ({
  file: mock(),
}))()

mock.module('../bun-file-io.js', () => ({
  runtimeFileIO: fileIOMocks,
}))

mock.module('file-type', () => ({
  fileTypeFromBuffer: fileTypeMocks.fileTypeFromBuffer,
}))

mock.module('@napi-rs/image', () => ({
  Transformer: TransformerMock,
  ResizeFit: { Fill: 1 },
  ResizeFilterType: { Nearest: 0, Triangle: 1, CatmullRom: 2, Gaussian: 3, Lanczos3: 4 },
}))

mock.module('../shared-runtime.js', () => ({
  env: envMock.env,
  getLogger: mock(() => loggerMocks),
  temp: {
    file: tempMocks.file,
    createTempFile: tempMocks.file,
  },
}))

mock.module('@napgram/infra-kit', () => ({
  env: envMock.env,
  getLogger: mock(() => loggerMocks),
  temp: {
    file: tempMocks.file,
    createTempFile: tempMocks.file
  }
}))

mock.module('@napgram/env-kit', () => ({
  env: envMock.env,
}))

mock.module('@napgram/logger-kit', () => ({
  getLogger: mock(() => loggerMocks),
}))

mock.module('../encoding/convertWithFfmpeg', () => ({
  default: ffmpegMocks.convertWithFfmpeg,
}))

mock.module('../encoding/tgsToGif', () => ({
  default: tgsMocks.tgsToGif,
}))



beforeAll(async () => {
  ({ default: convert } = await import('../convert.js'))
})

describe('convert', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    mock.restore()
    fileIOMocks.exists.mockReturnValue(false)
    fileIOMocks.readBytes.mockResolvedValue(bytes('cached'))
    fileIOMocks.rename.mockResolvedValue(undefined)
    fileIOMocks.remove.mockResolvedValue(undefined)
    fileIOMocks.unlink.mockResolvedValue(undefined)
  })

  it('caches conversion when missing', async () => {
    const handler = mock().mockResolvedValue(undefined)
    const result = await convert.cached('item', handler)

    expect(handler).toHaveBeenCalledWith(expect.stringMatching(/^\/cache\/item\.part-/))
    expect(fileIOMocks.rename).toHaveBeenCalledWith(expect.stringMatching(/^\/cache\/item\.part-/), '/cache/item')
    expect(result).toBe('/cache/item')
  })

  it('returns cached path when already exists', async () => {
    fileIOMocks.exists.mockReturnValue(true)
    const handler = mock()

    const result = await convert.cached('item', handler)

    expect(handler).not.toHaveBeenCalled()
    expect(result).toBe('/cache/item')
  })

  it('writes cached buffer to disk', async () => {
    await convert.cachedBuffer('buffer', async () => bytes('data'))

    expect(fileIOMocks.write).toHaveBeenCalledWith(expect.stringMatching(/^\/cache\/buffer\.part-/), expect.any(Uint8Array))
    expect(fileIOMocks.rename).toHaveBeenCalledWith(expect.stringMatching(/^\/cache\/buffer\.part-/), '/cache/buffer')
  })

  it('converts webp to png with the native image transformer', async () => {
    const result = await convert.png('image', async () => bytes('webp'))

    expect(result).toBe('/cache/image.png')
    expect(nativeImageMocks.constructor).toHaveBeenCalledWith(expect.any(Uint8Array))
    expect(nativeImageMocks.png).toHaveBeenCalled()
  })

  it('converts video to gif using temp file and ffmpeg', async () => {
    const cleanup = mock().mockResolvedValue(undefined)
    tempMocks.file.mockResolvedValue({ path: '/tmp/video', cleanup })

    const result = await convert.video2gif('video', async () => bytes('webm'), true)

    expect(result).toBe('/cache/video.gif')
    expect(fileIOMocks.write).toHaveBeenCalledWith('/tmp/video', expect.any(Uint8Array))
    expect(ffmpegMocks.convertWithFfmpeg).toHaveBeenCalledWith('/tmp/video', expect.stringMatching(/^\/cache\/video\.gif\.part-/), 'gif', 'libvpx-vp9', GIF_MAX_FILTER)
    expect(cleanup).toHaveBeenCalled()
  })

  it('converts video to gif with default codec', async () => {
    const cleanup = mock().mockResolvedValue(undefined)
    tempMocks.file.mockResolvedValue({ path: '/tmp/video-default', cleanup })

    const result = await convert.video2gif('video-default', async () => bytes('webm'), false)

    expect(result).toBe('/cache/video-default.gif')
    expect(ffmpegMocks.convertWithFfmpeg).toHaveBeenCalledWith('/tmp/video-default', expect.stringMatching(/^\/cache\/video-default\.gif\.part-/), 'gif', undefined, GIF_MAX_FILTER)
    expect(cleanup).toHaveBeenCalled()
  })

  it('retries with a smaller filter when the gif exceeds the byte budget', async () => {
    const cleanup = mock().mockResolvedValue(undefined)
    tempMocks.file.mockResolvedValue({ path: '/tmp/video-budget', cleanup })
    // 第一档产出 9 MB（超过 1.5 MB 预算），第二档落到 700 KB
    fileIOMocks.stat
      .mockResolvedValueOnce({ size: 9_000_000 } as any)
      .mockResolvedValueOnce({ size: 700_000 } as any)

    const result = await convert.video2gif('video-budget', async () => bytes('webm'), false)

    expect(result).toBe('/cache/video-budget.gif')
    expect(ffmpegMocks.convertWithFfmpeg).toHaveBeenCalledTimes(2)
    expect(ffmpegMocks.convertWithFfmpeg).toHaveBeenNthCalledWith(1, '/tmp/video-budget', expect.stringMatching(/^\/cache\/video-budget\.gif\.part-/), 'gif', undefined, GIF_MAX_FILTER)
    expect(ffmpegMocks.convertWithFfmpeg).toHaveBeenNthCalledWith(2, '/tmp/video-budget', expect.stringMatching(/^\/cache\/video-budget\.gif\.part-/), 'gif', undefined, 'fps=10,scale=min(240\\,iw):-2:flags=lanczos')

    fileIOMocks.stat.mockResolvedValue({ size: 10 } as any)
  })

  it('reports an already converted gif without running ffmpeg', async () => {
    fileIOMocks.exists.mockResolvedValueOnce(true)

    await expect(convert.cachedGifPath('hit')).resolves.toBe('/cache/hit.gif')
    expect(ffmpegMocks.convertWithFfmpeg).not.toHaveBeenCalled()
  })

  it('returns undefined when the gif is not cached yet', async () => {
    await expect(convert.cachedGifPath('miss')).resolves.toBeUndefined()
  })

  it('runs one ffmpeg for concurrent conversions of the same key', async () => {    const cleanup = mock().mockResolvedValue(undefined)
    tempMocks.file.mockResolvedValue({ path: '/tmp/video-dup', cleanup })

    const source = async () => bytes('webm')
    const [first, second] = await Promise.all([
      convert.video2gif('video-dup', source, false),
      convert.video2gif('video-dup', source, false),
    ])

    expect(first).toBe('/cache/video-dup.gif')
    expect(second).toBe('/cache/video-dup.gif')
    expect(ffmpegMocks.convertWithFfmpeg).toHaveBeenCalledTimes(1)
  })
  it('converts TGS buffer to gif and cleans up temp file', async () => {
    spyOn(Date, 'now').mockReturnValue(1700000000000)
    spyOn(Math, 'random').mockReturnValue(0.123456)

    const result = await convert.tgs2gif('sticker', async () => new Uint8Array([1, 2, 3]))

    expect(result).toBe('/cache/sticker.gif')
    expect(fileIOMocks.mkdir).toHaveBeenCalledWith('/data/temp', { recursive: true })
    expect(fileIOMocks.write).toHaveBeenCalledWith(expect.stringContaining('/data/temp/sticker-'), expect.any(Uint8Array))
    expect(tgsMocks.tgsToGif).toHaveBeenCalled()
    expect(fileIOMocks.unlink).toHaveBeenCalled()
  })

  it('converts TGS file path directly', async () => {
    const result = await convert.tgs2gif('sticker', async () => '/tmp/file.tgs')

    expect(result).toBe('/cache/sticker.gif')
    expect(tgsMocks.tgsToGif).toHaveBeenCalledWith('/tmp/file.tgs', expect.stringMatching(/^\/cache\/sticker\.gif\.part-/))
  })

  it('chooses webm conversion for gif input', async () => {
    const cachedSpy = spyOn(convert, 'cachedBuffer').mockResolvedValue('/cache/key')
    const webmSpy = spyOn(convert, 'webm').mockResolvedValue('/cache/key.webm')
    fileTypeMocks.fileTypeFromBuffer.mockResolvedValue({ mime: 'image/gif' })

    const result = await convert.webpOrWebm('key', async () => bytes('gif'))

    expect(cachedSpy).toHaveBeenCalled()
    expect(webmSpy).toHaveBeenCalledWith('key', '/cache/key')
    expect(result).toBe('/cache/key.webm')
  })

  it('chooses png conversion for non-gif input', async () => {
    const cachedSpy = spyOn(convert, 'cachedBuffer').mockResolvedValue('/cache/key')
    const webpSpy = spyOn(convert, 'webp').mockImplementation(async (_key, imageData) => {
      await imageData()
      return '/cache/key.png'
    })
    fileTypeMocks.fileTypeFromBuffer.mockResolvedValue({ mime: 'image/png' })

    const result = await convert.webpOrWebm('key', async () => bytes('png'))

    expect(cachedSpy).toHaveBeenCalled()
    expect(webpSpy).toHaveBeenCalled()
    expect(result).toBe('/cache/key.png')
  })

  it('returns cached custom emoji when small size already exists', async () => {
    fileIOMocks.exists.mockImplementation(path => path === '/cache/emoji@50.png')

    const result = await convert.customEmoji('emoji', async () => bytes('data'), true)

    expect(result).toBe('/cache/emoji@50.png')
  })

  it('tgs2gif handles conversion failure and still cleans up temp TGS file', async () => {
    tgsMocks.tgsToGif.mockRejectedValueOnce(new Error('Conversion failed'))
    // Spy on logger
    const loggerSpy = loggerMocks.error

    await expect(convert.tgs2gif('fail', async () => bytes('tgs'))).rejects.toThrow('Conversion failed')
    expect(loggerSpy).toHaveBeenCalled()
    expect(fileIOMocks.unlink).toHaveBeenCalledWith(expect.stringContaining('/data/temp/sticker-'))
    expect(fileIOMocks.remove).toHaveBeenCalledWith(expect.stringMatching(/^\/cache\/fail\.gif\.part-/), { force: true })
    expect(fileIOMocks.remove).toHaveBeenCalledWith('/cache/fail.gif', { force: true })
  })

  it('tgs2gif logs non-error failures', async () => {
    tgsMocks.tgsToGif.mockRejectedValueOnce('bad')

    await expect(convert.tgs2gif('fail-str', async () => bytes('tgs'))).rejects.toBe('bad')

    expect(loggerMocks.error).toHaveBeenCalledWith(
      expect.stringContaining('[tgs2gif] Error details:'),
    )
  })

  it('tgs2gif throws if output file missing', async () => {
    // fs stat fails (default mock return value is {size: 10}, need to override)
    fileIOMocks.stat.mockRejectedValueOnce(new Error('no ent'))

    await expect(convert.tgs2gif('missing', async () => bytes('tgs'))).rejects.toThrow('TGS to GIF conversion produced no output file')
  })

  it('tgs2gif handles unsupported source', async () => {
    await expect(convert.tgs2gif('bad', async () => 123 as any)).rejects.toThrow('Unsupported sticker source type')
  })

  it('customEmoji generates small size from png', async () => {
    fileTypeMocks.fileTypeFromBuffer.mockResolvedValue({ mime: 'image/png' })

    const res = await convert.customEmoji('e1', async () => bytes('png'), true)
    expect(res).toBe('/cache/e1@50.png')
    expect(nativeImageMocks.resize).toHaveBeenCalledWith(50, 50, undefined, 1)
    expect(nativeImageMocks.png).toHaveBeenCalled()
  })

  it('customEmoji returns original size when not using small size', async () => {
    fileTypeMocks.fileTypeFromBuffer.mockResolvedValue({ mime: 'image/png' })

    const res = await convert.customEmoji('e_full', async () => bytes('png'), false)

    expect(res).toBe('/cache/e_full.png')
    expect(nativeImageMocks.constructor).toHaveBeenCalled()
    expect(nativeImageMocks.png).toHaveBeenCalled()
  })

  it('customEmoji falls back to default image type when fileType is missing', async () => {
    fileTypeMocks.fileTypeFromBuffer.mockResolvedValue(undefined)

    const res = await convert.customEmoji('e_fallback', async () => bytes('png'), false)

    expect(res).toBe('/cache/e_fallback.png')
    expect(nativeImageMocks.png).toHaveBeenCalled()
  })

  it('customEmoji returns gif when non-image and not using small size', async () => {
    fileTypeMocks.fileTypeFromBuffer.mockResolvedValue({ mime: 'application/octet-stream' })

    const res = await convert.customEmoji('e_full_gif', async () => bytes('tgs'), false)

    expect(res).toBe('/cache/e_full_gif.gif')
  })

  it('customEmoji generates small size from gif (tgs fallback)', async () => {
    fileTypeMocks.fileTypeFromBuffer.mockResolvedValue({ mime: 'application/octet-stream' })
    tgsMocks.tgsToGif.mockResolvedValue('/cache/e2.gif')

    const res = await convert.customEmoji('e2', async () => bytes('tgs'), true)

    expect(res).toBe('/cache/e2@50.gif')
    expect(ffmpegMocks.convertWithFfmpeg).toHaveBeenCalledWith('/cache/e2.gif', expect.stringMatching(/^\/cache\/e2@50\.gif\.part-/), 'gif', undefined, 'scale=50:-1')
  })

  it('normalizes webp input to PNG for Telegram photo compatibility', async () => {
    const res = await convert.webp('w1', async () => bytes('webp'))

    expect(res).toBe('/cache/w1.png')
    expect(nativeImageMocks.constructor).toHaveBeenCalledWith(expect.any(Uint8Array))
    expect(nativeImageMocks.png).toHaveBeenCalled()
  })

  it('converts webm', async () => {
    // ffmpeg call
    const res = await convert.webm('wb1', '/tmp/in.webm')
    expect(res).toBe('/cache/wb1.webm')
    expect(ffmpegMocks.convertWithFfmpeg).toHaveBeenCalledWith('/tmp/in.webm', expect.stringMatching(/^\/cache\/wb1\.webm\.part-/), 'webm')
  })

  it('customEmoji returns existing normal size', async () => {
    fileIOMocks.exists.mockImplementation((p: string) => p === '/cache/e_exist.png')
    const res = await convert.customEmoji('e_exist', async () => bytes(''), false)
    expect(res).toBe('/cache/e_exist.png')
  })

  it('customEmoji returns existing normal size GIF', async () => {
    fileIOMocks.exists.mockImplementation((p: string) => p === '/cache/e_exist_gif.gif')
    const res = await convert.customEmoji('e_exist_gif', async () => bytes(''), false)
    expect(res).toBe('/cache/e_exist_gif.gif')
  })

  it('customEmoji returns existing small size GIF', async () => {
    fileIOMocks.exists.mockImplementation((p: string) => p === '/cache/e_small_gif@50.gif')
    const res = await convert.customEmoji('e_small_gif', async () => bytes(''), true)
    expect(res).toBe('/cache/e_small_gif@50.gif')
  })

  it('tgs2gif throws on direct file conversion failure', async () => {
    tgsMocks.tgsToGif.mockRejectedValueOnce(new Error('Direct fail'))
    // Input is string path ending in .tgs
    await expect(convert.tgs2gif('key', async () => '/path/to.tgs')).rejects.toThrow('Direct fail')
  })

  it('tgs2gif warns on cleanup failure', async () => {
    // fs unlink fails
    fileIOMocks.unlink.mockRejectedValueOnce(new Error('unlink failed'))

    await convert.tgs2gif('cleanup_fail', async () => bytes('tgs'))

    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.any(Error), '[tgs2gif] Failed to cleanup temp TGS file')
  })
})

/**
 * in-flight 只有一张表：`@napgram/runtime-kit` 的 `outputWriteFlight`（键 = 最终落盘路径）。
 *
 * 这里以前有私有的 `inFlightConversions`，main 的 `shared/media/cache.ts` 另有 `inFlightWrites`；
 * 两者互不相识，但 `CACHE_DIR/tg-gif-<fileId>.gif` 是**两边都能算出来的同一个文件**
 * （`MediaCache.pathFor('tg-gif-<id>', '.gif')` 与 `video2gif('tg-gif-<id>')`）。
 * 这几个用例把「登记进共享表」「失败释放」「不串键」钉在这里。
 */
describe('cachedConvert 与 main 的 MediaCache 共用一张 in-flight 表', () => {
  beforeEach(() => {
    // 这一组不在外层 `describe('convert')` 里，桩要自己重新装一遍（mock 是文件级共享状态）
    mock.clearAllMocks()
    fileIOMocks.exists.mockReturnValue(false)
    fileIOMocks.mkdir.mockResolvedValue(undefined)
    fileIOMocks.write.mockResolvedValue(0)
    fileIOMocks.stat.mockResolvedValue({ size: 10 })
    fileIOMocks.unlink.mockResolvedValue(undefined)
    fileIOMocks.remove.mockResolvedValue(undefined)
    fileIOMocks.readBytes.mockResolvedValue(bytes('cached'))
    fileIOMocks.rename.mockResolvedValue(undefined)
    ffmpegMocks.convertWithFfmpeg.mockResolvedValue(undefined)
    tempMocks.file.mockResolvedValue({ path: '/tmp/convert-flight', cleanup: mock().mockResolvedValue(undefined) })
    outputWriteFlight.clear()
  })

  it('转换登记在共享表里，键是最终落盘路径（main 那边查的是同一张表）', async () => {
    let release!: () => void
    const pending = convert.video2gif(
      'tg-gif-shared',
      () => new Promise<Uint8Array>((resolve) => {
        release = () => resolve(bytes('webm'))
      }),
      false,
    )

    await new Promise(resolve => setTimeout(resolve, 0))
    expect(outputWriteFlight.isRunning('/cache/tg-gif-shared.gif')).toBe(true)

    release()
    expect(await pending).toBe('/cache/tg-gif-shared.gif')
    expect(outputWriteFlight.isRunning('/cache/tg-gif-shared.gif')).toBe(false)
  })

  it('转换失败后锁被释放：同一个键第二次能真正重试', async () => {
    let attempts = 0
    ffmpegMocks.convertWithFfmpeg.mockImplementation(async () => {
      attempts++
      if (attempts === 1)
        throw new Error('ffmpeg boom')
    })

    await expect(convert.video2gif('video-retry', async () => bytes('webm'), false)).rejects.toThrow('ffmpeg boom')
    expect(outputWriteFlight.isRunning('/cache/video-retry.gif')).toBe(false)

    expect(await convert.video2gif('video-retry', async () => bytes('webm'), false)).toBe('/cache/video-retry.gif')
    expect(attempts).toBe(2)
  })

  it('不同键互不阻塞：一个键转换挂着，另一个键照常跑完', async () => {
    let release!: () => void
    const slow = convert.cached('slow-key', () => new Promise<void>((resolve) => {
      release = resolve
    }))

    expect(await convert.cached('fast-key', async () => {})).toBe('/cache/fast-key')
    expect(outputWriteFlight.isRunning('/cache/slow-key')).toBe(true)

    release()
    expect(await slow).toBe('/cache/slow-key')
    expect(outputWriteFlight.isRunning('/cache/slow-key')).toBe(false)
  })

  it('同一路径已被 main 的落盘先拿到执行权时，转换复用它的结果（不自己再转一遍）', async () => {
    // 模拟 main 的 MediaCache.store 正握着 '/cache/joined-key'
    let release!: (value: string | undefined) => void
    const holder = outputWriteFlight.run<string | undefined>(
      '/cache/joined-key',
      () => new Promise(resolve => {
        release = resolve
      }),
    )

    let converted = false
    const joined = convert.cached('joined-key', async () => {
      converted = true
    })

    // main 那条路径写失败时返回的是 undefined；转换侧不能把它当路径用
    release(undefined)
    await expect(joined).rejects.toThrow('convert: no output produced for /cache/joined-key')
    expect(converted).toBe(false)
    expect(await holder).toBeUndefined()
  })
})
