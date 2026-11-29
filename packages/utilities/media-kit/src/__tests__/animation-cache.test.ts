import { beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * `toTelegramAnimationMp4` 的缓存契约（`research/reports/cmp-media-detail.md` #8）：
 *   - 给了 `cacheKey`：产物落 `CACHE_DIR/<key>.mp4`，**第二次不再调用 ffmpeg**；
 *   - 命中时尺寸/时长仍然来自**源**容器头（不是猜的），mime 恒为 video/mp4；
 *   - 没给 `cacheKey`：行为与改动前完全一致（每次转，临时文件清掉，不往 CACHE_DIR 写）；
 *   - 缓存产物**不删**（清理交给 mtime TTL 的 sweeper），临时文件照删。
 */

const CACHE_DIR = '/cache'

/** 内存文件系统：`readBytes` / `write` / `mkdir` / `rename` / `remove` 都按真实语义。 */
const files = new Map<string, Uint8Array>()

const fileIO = {
  readBytes: mock(async (path: string) => {
    const data = files.get(path)
    if (!data)
      throw new Error(`ENOENT ${path}`)
    return data
  }),
  write: mock(async (path: string, data: any) => {
    files.set(path, new Uint8Array(data))
    return files.get(path)!.length
  }),
  mkdir: mock(async () => {}),
  remove: mock(async (path: string) => {
    files.delete(path)
  }),
  rename: mock(async (from: string, to: string) => {
    const data = files.get(from)
    if (!data)
      throw new Error(`ENOENT ${from}`)
    files.delete(from)
    files.set(to, data)
  }),
}

const logger = { debug: mock(), info: mock(), warn: mock(), error: mock() }

/** ffmpeg 的真实出口：`runFfmpegGated` → `spawnFileWithBun`。这里数它被调了几次。 */
const spawn = { spawnFileWithBun: mock().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }) }

const tempFiles: Array<{ path: string, cleanup: ReturnType<typeof mock> }> = []

function createTempFile(options?: { postfix?: string }) {
  const index = tempFiles.length
  const path = `/tmp/temp-${index}${options?.postfix || ''}`
  const file = {
    path,
    cleanup: mock(async () => {
      files.delete(path)
    }),
  }
  tempFiles.push(file)
  return file
}

mock.module('../bun-file-io.js', () => ({ runtimeFileIO: fileIO }))
mock.module('../shared-runtime.js', () => ({
  env: { CACHE_DIR, DATA_DIR: '/data' },
  getLogger: mock(() => logger),
  temp: { createTempFile, file: createTempFile },
}))
mock.module('./bun-spawn.js', () => spawn)
mock.module('../encoding/bun-spawn.js', () => spawn)
mock.module('../encoding/convertWithFfmpeg.js', () => ({ default: mock().mockResolvedValue(undefined) }))

const GIF_BYTES = new Uint8Array([
  ...'GIF89a'.split('').map(c => c.charCodeAt(0)),
  0x20, 0x00, 0x20, 0x00, 0x80, 0x00, 0x00, // 32x32 逻辑屏
  0x21, 0xF9, 0x04, 0x00, 0x32, 0x00, 0x00, 0x00, // GCE，延时 50/100s
  0x3B,
])

const MP4_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x18, ...'ftyp'.split('').map(c => c.charCodeAt(0))])

describe('toTelegramAnimationMp4 的 cacheKey', () => {
  let mod: typeof import('../encoding/animation.js')

  beforeEach(async () => {
    mock.clearAllMocks()
    files.clear()
    tempFiles.length = 0
    // ffmpeg 侧：把 mp4 写进它拿到的输出路径
    spawn.spawnFileWithBun.mockImplementation(async (_bin: string, args: string[]) => {
      files.set(args.at(-1) as string, MP4_BYTES)
      return { stdout: '', stderr: '', exitCode: 0 }
    })
    mod = await import('../encoding/animation.js')
  })

  it('第一次转码并落 `CACHE_DIR/<key>.mp4`，第二次直接命中、不再调用 ffmpeg', async () => {
    const first = await mod.toTelegramAnimationMp4(GIF_BYTES, { cacheKey: 'qq-gif-abc123' })
    expect(spawn.spawnFileWithBun).toHaveBeenCalledTimes(1)
    expect(first.mime).toBe('video/mp4')
    expect(first.width).toBe(32)
    expect(first.height).toBe(32)
    expect(first.duration).toBe(1)
    expect(Array.from(first.data)).toEqual(Array.from(MP4_BYTES))

        // 产物落在 CACHE_DIR，且不是 `.part-*` 半成品
    const cachedPath = `${CACHE_DIR}/qq-gif-abc123.mp4`
    expect(files.has(cachedPath)).toBe(true)
    expect([...files.keys()].some(path => path.includes('.part-'))).toBe(false)

    const second = await mod.toTelegramAnimationMp4(GIF_BYTES, { cacheKey: 'qq-gif-abc123' })

    // 第二次：0 次 ffmpeg、0 个临时文件、字节与元信息一致
    expect(spawn.spawnFileWithBun).toHaveBeenCalledTimes(1)
    expect(tempFiles.length).toBe(2)
    expect(Array.from(second.data)).toEqual(Array.from(first.data))
    expect(second.width).toBe(32)
    expect(second.height).toBe(32)
    expect(second.duration).toBe(1)
    // 缓存产物不能被 finally 顺手删掉
    expect(files.has(cachedPath)).toBe(true)
    // 临时文件（DATA_DIR/temp）这次一个都没造
    expect([...files.keys()].filter(path => path.startsWith('/tmp/temp-'))).toEqual([])
  })

  it('不同 cacheKey 各转一次（键不同 = 内容不同）', async () => {
    await mod.toTelegramAnimationMp4(GIF_BYTES, { cacheKey: 'qq-gif-a' })
    await mod.toTelegramAnimationMp4(GIF_BYTES, { cacheKey: 'qq-gif-b' })

    expect(spawn.spawnFileWithBun).toHaveBeenCalledTimes(2)
    expect(files.has(`${CACHE_DIR}/qq-gif-a.mp4`)).toBe(true)
    expect(files.has(`${CACHE_DIR}/qq-gif-b.mp4`)).toBe(true)
  })

  it('没有 cacheKey 时维持原行为：每次转、临时文件清掉、CACHE_DIR 不落东西', async () => {
    await mod.toTelegramAnimationMp4(GIF_BYTES)
    await mod.toTelegramAnimationMp4(GIF_BYTES)

    expect(spawn.spawnFileWithBun).toHaveBeenCalledTimes(2)
    expect(files.has(`${CACHE_DIR}/qq-gif-abc123.mp4`)).toBe(false)
    expect([...files.keys()].filter(path => path.startsWith(CACHE_DIR))).toEqual([])
    expect(tempFiles.every(file => file.cleanup.mock.calls.length === 1)).toBe(true)
  })

  it('缓存写失败不影响本次发送（字节照常返回）', async () => {
    fileIO.rename.mockImplementation(async () => {
      throw new Error('EXDEV')
    })

    const result = await mod.toTelegramAnimationMp4(GIF_BYTES, { cacheKey: 'qq-gif-broken' })

    expect(Array.from(result.data)).toEqual(Array.from(MP4_BYTES))
    expect(files.has(`${CACHE_DIR}/qq-gif-broken.mp4`)).toBe(false)
    // staging 半成品必须清掉，不能留在缓存目录里
    expect([...files.keys()].some(path => path.includes('.part-'))).toBe(false)
  })
})
