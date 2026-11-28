import type { MessageContent } from '@napgram/message-kit'
import type { MediaFeature } from '../../../MediaFeature.js'
import { bytesFromUtf8 } from '../../../../../../shared/utils/binary.js'
import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { FileNormalizer } from '../FileNormalizer.js'

mock.module('@napgram/logger-kit', () => ({
  getLogger: mock(() => ({
    debug: mock(),
    info: mock(),
    warn: mock(),
    error: mock(),
    trace: mock(),
  })),
}))

mock.module('@napgram/runtime-kit', () => ({
  runtimeFileIO: {
    readBytes: mock().mockResolvedValue(bytesFromUtf8('dummy')),
    readText: mock(),
    write: mock().mockResolvedValue(0),
    exists: mock().mockResolvedValue(true),
    access: mock().mockRejectedValue(new Error('ENOENT')),
    mkdir: mock().mockResolvedValue(undefined),
    mkdtemp: mock(),
    stat: mock().mockResolvedValue({ size: 100 }),
    readdir: mock().mockResolvedValue([]),
    remove: mock().mockResolvedValue(undefined),
    unlink: mock().mockResolvedValue(undefined),
  },
}))

function audioContent(file = '/app/.config/QQ/nt_qq_x/nt_data/Ptt/2026-06/xxx.amr'): MessageContent {
  return { type: 'audio', data: { file, url: file } } as any
}

describe('fileNormalizer / MediaFeature 注入时机', () => {
  beforeEach(() => {
    mock.clearAllMocks()
  })

  it('构造时 media 为 undefined，稍后赋值 → resolveMediaInput 能拿到它（语音）', async () => {
    const processed = bytesFromUtf8('opus-bytes')
    const media = {
      processAudio: mock().mockResolvedValue(processed),
    } as unknown as MediaFeature

    // 模拟 core-forward 先于 core-media 完成 attach：构造时 instance.mediaFeature 还是空
    let current: MediaFeature | undefined
    const normalizer = new FileNormalizer(() => current)

    // 推进一轮：此时确实没有 MediaFeature
    const fallback = await normalizer.resolveMediaInput(audioContent())
    expect(media.processAudio).not.toHaveBeenCalled()
    expect(fallback).toBe('/app/.config/QQ/nt_qq_x/nt_data/Ptt/2026-06/xxx.amr')

    // core-media 后到，赋值
    current = media

    const resolved = await normalizer.resolveMediaInput(audioContent())
    expect(media.processAudio).toHaveBeenCalledTimes(1)
    expect(resolved).toEqual({ fileName: 'media.amr', data: processed })
  })

  it('构造时就有 media（直接传实例）→ 行为不变', async () => {
    const processed = bytesFromUtf8('opus-bytes')
    const media = {
      processAudio: mock().mockResolvedValue(processed),
    } as unknown as MediaFeature

    const normalizer = new FileNormalizer(media)
    const resolved = await normalizer.resolveMediaInput(audioContent())

    expect(media.processAudio).toHaveBeenCalledTimes(1)
    expect(resolved).toEqual({ fileName: 'media.amr', data: processed })
  })

  it('两边都 undefined → 走原有兜底，返回 NapCat 路径且不抛', async () => {
    const normalizer = new FileNormalizer(undefined)
    const content = audioContent()

    await expect(normalizer.resolveMediaInput(content)).resolves.toBe(
      '/app/.config/QQ/nt_qq_x/nt_data/Ptt/2026-06/xxx.amr',
    )
  })

  it('getter 每次调用都重新解析（中间换实例也跟得上）', async () => {
    const first = { processAudio: mock().mockResolvedValue(bytesFromUtf8('a')) } as unknown as MediaFeature
    const second = { processAudio: mock().mockResolvedValue(bytesFromUtf8('b')) } as unknown as MediaFeature

    let current: MediaFeature | undefined = first
    const normalizer = new FileNormalizer(() => current)

    expect(await normalizer.resolveMediaInput(audioContent())).toEqual({
      fileName: 'media.amr',
      data: bytesFromUtf8('a'),
    })

    current = second
    expect(await normalizer.resolveMediaInput(audioContent())).toEqual({
      fileName: 'media.amr',
      data: bytesFromUtf8('b'),
    })
    expect(first.processAudio).toHaveBeenCalledTimes(1)
    expect(second.processAudio).toHaveBeenCalledTimes(1)
  })
})
