import type { BunFileIO } from '@napgram/runtime-kit'
import type { MediaDownloader, MediaIoDeps } from './types.js'
import { joinPath } from '../utils/path.js'
import { bytesEqual, bytesFromUtf8, bytesToUtf8, concatBytes } from '../utils/binary.js'
import { runFfmpegGated, silk } from '@napgram/media-kit'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { detectMediaType } from './detect.js'
import { waitFileStable } from './localFile.js'

/**
 * 语音（QQ 侧的 silk / TG 侧的 ogg）能力 —— **底包的**，不属于任何一侧的 sender。
 *
 * 原 `ForwardMediaPreparer.encodeSilkForQq`（内联在 `prepareMediaForQQ` 的 audio 分支里）、
 * `ForwardMediaPreparer.prepareAudioSource`、`ForwardMediaPreparer.convertAudioToOgg`
 * 三段原样搬过来，分支顺序、超时预算、日志文案、失败后的降级结果都不动：
 *
 *   - QQ 方向：silk 头必须是 `\x02#!SILK_V3`（只有一个前缀），缺了就补 —— 补法分
 *     「有裸头」和「没有头」两种，QQ 客户端只认补好的那一种；
 *   - TG 方向：先试 `silk.decode`，失败退化到 ffmpeg（libopus 32k/48k/单声道），
 *     ffmpeg 也失败时若源是 `.amr` 且同目录有 `.wav` 就再试一次，最后返回
 *     `fallbackPath`（原文件当文档发）。
 *
 * 这里不 import `capabilities/**`：`dataDir` / `fileIO` / `logger` 一律由调用方注入。
 */

/** `\x02#!SILK_V3` —— QQ 客户端认的 silk 头。 */
const SILK_PREFIXED_HEADER = '\x02#!SILK_V3'
/** `#!SILK_V3` —— 不带 `\x02` 的裸头（silk-wasm 的产物）。 */
const SILK_HEADER = '#!SILK_V3'

export interface AudioDeps extends MediaIoDeps {
  /** `env.DATA_DIR`：临时 ogg/amr 的落点，底包不读进程 env。 */
  dataDir?: string
}

/**
 * 把 ogg（或任意 ffmpeg 能读的音频）编码成 QQ 要的 silk 字节，并保证只有一个
 * `\x02#!SILK_V3` 前缀。编码失败照旧向上抛，由调用方降级成文件发送。
 *
 * 原 `prepareMediaForQQ` audio 分支里的 try 体，逐字搬出。
 */
export async function encodeSilkForQq(
  source: string,
  deps: MediaIoDeps = {},
): Promise<Uint8Array> {
  const { logger } = deps
  const silkBuffer = await silk.encode(source)
  const header = bytesFromUtf8(SILK_HEADER)
  const prefixedHeader = bytesFromUtf8(SILK_PREFIXED_HEADER)

  let finalBuffer = silkBuffer
  const hasPrefixedHeader = bytesEqual(finalBuffer.subarray(0, prefixedHeader.length), prefixedHeader)
  const hasHeader = bytesEqual(finalBuffer.subarray(0, header.length), header)

  // Ensure single prefixed header: if only "#!SILK_V3", add the \x02 prefix; if missing entirely, prepend full header.
  if (!hasPrefixedHeader) {
    finalBuffer = hasHeader
      ? concatBytes(bytesFromUtf8('\x02'), finalBuffer)
      : concatBytes(prefixedHeader, finalBuffer)
  }

  logger?.debug?.(`Encoded silk buffer size: ${finalBuffer.length} (with prefixedHeader=${hasPrefixedHeader || hasHeader})`)
  return finalBuffer
}

export interface PrepareAudioSourceDeps extends MediaIoDeps {
  /**
   * URL → 字节（线上是 `MediaFeature.downloadMedia`）。
   *
   * **缺省视为「网关不在」**：原实现里这两处下载都写着 `&& media`，少了它就会多出
   * 一条原来不存在的下载路径 —— 这个差异必须保留。
   */
  download?: MediaDownloader
  /** 原 `ensureFilePath`：落盘 + 发布，`env` 值由调用方注入。 */
  publish: (file: Uint8Array | string | undefined, ext: string, forceLocal: boolean) => Promise<string | undefined>
  /** 原 `ensureBufferOrPath`：最后一道兜底，走 TG 侧取字节。 */
  resolveSource: (
    content: any,
    options: { forceDownload: boolean, prefer: 'path', prefix: string },
  ) => Promise<Uint8Array | string | undefined>
}

/**
 * 原 `ForwardMediaPreparer.prepareAudioSource`，逐字搬出（分支顺序与 `media` 判定一致）：
 *   `processedFile` → 本地 `.amr`(优先同名 `.amr.wav`，且要「大小稳定」) → `data.url` 下载
 *   → 已有字节再探一次格式（探测不出来且还有 url 就再下一次）→ 兜底 `ensureBufferOrPath`。
 */
export async function prepareAudioSource(
  audioContent: any,
  processedFile: Uint8Array | string | undefined,
  deps: PrepareAudioSourceDeps,
): Promise<Uint8Array | string | undefined> {
  const fileIO: BunFileIO = deps.fileIO ?? runtimeFileIO
  let source: Uint8Array | string | undefined = processedFile

  if (!source && typeof audioContent.data.file === 'string') {
    let candidate = audioContent.data.file
    if (candidate.endsWith('.amr')) {
      const wavPath = `${candidate}.wav`
      try {
        await fileIO.access(wavPath)
        candidate = wavPath
      }
      catch {
      }
    }
    if (await waitFileStable(candidate, { fileIO }, 3, 150)) {
      source = candidate
    }
  }

  if (!source && audioContent.data.url && deps.download) {
    const buf = await deps.download(audioContent.data.url)
    const tempPath = await deps.publish(buf, '.amr', true)
    source = tempPath || buf
  }

  if (source) {
    let buffer: Uint8Array | undefined
    if (source instanceof Uint8Array) {
      buffer = source
    }
    else {
      try {
        buffer = new Uint8Array(await fileIO.readBytes(source))
      }
      catch {
        buffer = undefined
      }
    }
    if (buffer) {
      const ft = await detectMediaType(buffer)
      if (!ft && audioContent.data.url && deps.download) {
        const buf = await deps.download(audioContent.data.url)
        const tempPath = await deps.publish(buf, '.amr', true)
        source = tempPath || buf
      }
    }
  }

  if (!source) {
    source = await deps.resolveSource(audioContent, { forceDownload: true, prefer: 'path', prefix: 'tg-audio' })
  }
  return source
}

/**
 * 原 `ForwardMediaPreparer.convertAudioToOgg`，逐字搬出：
 *   SILK 头 → `silk.decode`；否则 ffmpeg（libopus 32k / 48k / mono）；
 *   ffmpeg 失败且源是路径 → 同目录 `.wav` 再试一次；再失败 → `silk.decode` 兜底；
 *   全失败 → `{ fallbackPath: <原文件> }`（调用方当文档发）。
 */
export async function convertAudioToOgg(
  source: Uint8Array | string,
  deps: AudioDeps,
): Promise<{ voicePath?: string, fallbackPath?: string }> {
  const fileIO: BunFileIO = deps.fileIO ?? runtimeFileIO
  const { logger } = deps
  const tempDir = joinPath(deps.dataDir ?? '.', 'temp')
  await fileIO.mkdir(tempDir, { recursive: true })

  let inputPath: string
  let inputBuffer: Uint8Array

  if (typeof source === 'string') {
    inputPath = source
    inputBuffer = new Uint8Array(await fileIO.readBytes(inputPath))
  }
  else {
    inputBuffer = source
    inputPath = joinPath(tempDir, `audio-${Date.now()}-${Math.random().toString(16).slice(2)}.amr`)
    await fileIO.write(inputPath, source)
  }

  const outputPath = joinPath(tempDir, `audio-${Date.now()}-${Math.random().toString(16).slice(2)}.ogg`)

  try {
    if (inputBuffer.length >= 10 && bytesToUtf8(inputBuffer.subarray(0, 10)).includes('SILK_V3')) {
      await silk.decode(inputBuffer, outputPath)
      return { voicePath: outputPath }
    }
  }
  catch (e) {
    logger?.warn?.(e, 'SILK decode failed (pre-ffmpeg):')
  }

  const tryConvert = async (inPath: string) => {
    await runFfmpegGated([
      '-y',
      '-i',
      inPath,
      '-c:a',
      'libopus',
      '-b:a',
      '32k',
      '-ar',
      '48000',
      '-ac',
      '1',
      outputPath,
    ])
    return outputPath
  }

  try {
    return { voicePath: await tryConvert(inputPath) }
  }
  catch (firstErr) {
    logger?.warn?.(firstErr, 'ffmpeg convert audio failed, try wav fallback or send raw')
    if (typeof source === 'string') {
      const wavPath = `${inputPath}.wav`
      try {
        await fileIO.access(wavPath)
        return { voicePath: await tryConvert(wavPath) }
      }
      catch {
      }
    }
    try {
      await silk.decode(inputBuffer, outputPath)
      return { voicePath: outputPath }
    }
    catch (silkErr) {
      logger?.warn?.(silkErr, 'Silk decode fallback failed')
    }
    return { fallbackPath: inputPath }
  }
}
