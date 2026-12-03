import { beforeEach, describe, expect, it, mock } from 'bun:test'

const bytes = (...values: number[]) => new Uint8Array(values)

const fileIO = {
  readBytes: mock(),
  write: mock().mockResolvedValue(0),
  mkdir: mock().mockResolvedValue(undefined),
  remove: mock().mockResolvedValue(undefined),
}

const logger = {
  debug: mock(),
  info: mock(),
  warn: mock(),
  error: mock(),
}

const spawn = {
  spawnFileWithBun: mock().mockResolvedValue(undefined),
}

const ffmpegConvert = mock().mockResolvedValue(undefined)

const tempFiles: Array<{ path: string, cleanup: ReturnType<typeof mock> }> = []

function createTempFile(options?: { postfix?: string }) {
  const file = {
    path: `/tmp/tmp-${tempFiles.length}${options?.postfix || ''}`,
    cleanup: mock().mockResolvedValue(undefined),
  }
  tempFiles.push(file)
  return file
}

const transformerPng = mock().mockResolvedValue(bytes(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A))

mock.module('@napi-rs/image', () => ({
  Transformer: class {
    png() {
      return transformerPng()
    }
  },
}))

mock.module('../bun-file-io.js', () => ({ runtimeFileIO: fileIO }))

mock.module('../shared-runtime.js', () => ({
  env: { CACHE_DIR: '/cache', DATA_DIR: '/data' },
  getLogger: mock(() => logger),
  temp: { createTempFile, file: createTempFile },
}))

mock.module('./bun-spawn.js', () => spawn)
mock.module('../encoding/bun-spawn.js', () => spawn)
mock.module('../encoding/convertWithFfmpeg.js', () => ({ default: ffmpegConvert }))

const GIF_BYTES = new Uint8Array([
  ...'GIF89a'.split('').map(c => c.charCodeAt(0)),
  0x03, 0x00, 0x03, 0x00, 0x80, 0x00, 0x00, // 3x3 逻辑屏
  0x21, 0xF9, 0x04, 0x00, 0x0A, 0x00, 0x00, 0x00, // GCE，延时 10/100s
  0x3B,
])

const WEBP_BYTES = new Uint8Array([
  ...'RIFF'.split('').map(c => c.charCodeAt(0)),
  0x00, 0x00, 0x00, 0x00,
  ...'WEBP'.split('').map(c => c.charCodeAt(0)),
  ...'VP8X'.split('').map(c => c.charCodeAt(0)),
  0x0A, 0x00, 0x00, 0x00,
  0x02, 0x00, 0x00, 0x00, // flags + reserved
  0xC7, 0x00, 0x00, // width - 1 = 199 → 200
  0x63, 0x00, 0x00, // height - 1 = 99 → 100
])

const MP4_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x18, ...'ftyp'.split('').map(c => c.charCodeAt(0))])

describe('animation converters', () => {
  let mod: typeof import('../encoding/animation.js')

  beforeEach(async () => {
    mock.clearAllMocks()
    tempFiles.length = 0
    fileIO.readBytes.mockReset()
    fileIO.write.mockResolvedValue(0)
    ffmpegConvert.mockResolvedValue(undefined)
    spawn.spawnFileWithBun.mockResolvedValue(undefined)
    mod = await import('../encoding/animation.js')
  })

  it('reads gif dimensions and duration from the container header', () => {
    expect(mod.parseAnimationMeta(GIF_BYTES)).toEqual({ width: 2, height: 2, duration: 1 })
  })

  it('reads animated webp canvas dimensions from VP8X', () => {
    expect(mod.parseAnimationMeta(WEBP_BYTES)).toEqual({ width: 200, height: 100, duration: 1 })
  })

  it('returns undefined for something that is not a gif/webp animation', () => {
    expect(mod.parseAnimationMeta(bytes(0xFF, 0xD8, 0xFF))).toBeUndefined()
  })

  it('converts gif bytes to an mp4 animation with TG-compatible codec args', async () => {
    fileIO.readBytes.mockImplementation(async (path: string) =>
      path.endsWith('.mp4') ? MP4_BYTES : GIF_BYTES,
    )

    const result = await mod.toTelegramAnimationMp4(GIF_BYTES)

    expect(spawn.spawnFileWithBun).toHaveBeenCalledTimes(1)
    const [binary, args] = spawn.spawnFileWithBun.mock.calls[0]
    expect(binary).toBe('ffmpeg')
    expect(args).toEqual(expect.arrayContaining([
      '-an',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-vf',
      'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-f',
      'mp4',
    ]))

    expect(result.mime).toBe('video/mp4')
    expect(result.width).toBe(2)
    expect(result.height).toBe(2)
    expect(result.duration).toBe(1)
    expect(result.data).toBeInstanceOf(Uint8Array)
    // 临时文件必须清理，否则 data/temp 会被动图塞满
    expect(tempFiles.every(file => file.cleanup.mock.calls.length === 1)).toBe(true)
  })

  it('throws and cleans up when ffmpeg produces an empty mp4', async () => {
    fileIO.readBytes.mockImplementation(async (path: string) =>
      path.endsWith('.mp4') ? new Uint8Array() : GIF_BYTES,
    )

    await expect(mod.toTelegramAnimationMp4(GIF_BYTES)).rejects.toThrow(/empty mp4/)
    expect(tempFiles.every(file => file.cleanup.mock.calls.length === 1)).toBe(true)
  })

  it('extracts a static png first frame as the photo fallback', async () => {
    fileIO.readBytes.mockImplementation(async (path: string) =>
      path.endsWith('.png') ? bytes(0x89, 0x50, 0x4E, 0x47) : GIF_BYTES,
    )

    const png = await mod.toStaticPng(GIF_BYTES)

    expect(png[0]).toBe(0x89)
    expect(ffmpegConvert).toHaveBeenCalledWith(expect.stringContaining('.gif'), expect.stringContaining('.png'), 'png')
    expect(tempFiles.every(file => file.cleanup.mock.calls.length === 1)).toBe(true)
  })

  it('falls back to Transformer frame 0 when ffmpeg fails on animated WebP', async () => {
    const animatedWebp = new Uint8Array([
      ...'RIFF'.split('').map(c => c.charCodeAt(0)),
      0x20, 0x00, 0x00, 0x00,
      ...'WEBP'.split('').map(c => c.charCodeAt(0)),
      ...'VP8X'.split('').map(c => c.charCodeAt(0)),
      0x0A, 0x00, 0x00, 0x00,
      0x02, 0x00, 0x00, 0x00,
      0x10, 0x00, 0x00, 0x10, 0x00, 0x00,
      ...'ANIM'.split('').map(c => c.charCodeAt(0)),
    ])
    ffmpegConvert.mockRejectedValueOnce(new Error('ffmpeg webp unsupported'))
    transformerPng.mockResolvedValueOnce(bytes(0x89, 0x50, 0x4E, 0x47))

    const png = await mod.toStaticPng(animatedWebp)

    expect(png[0]).toBe(0x89)
    expect(transformerPng).toHaveBeenCalledTimes(1)
    expect(tempFiles.every(file => file.cleanup.mock.calls.length === 1)).toBe(true)
  })
})
