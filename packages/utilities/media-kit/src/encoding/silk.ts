import { decode, encode } from 'silk-wasm'
import { runtimeFileIO } from '../bun-file-io.js'
import { runFfmpegGated } from './ffmpeg-gate.js'
import { temp } from '../shared-runtime.js'

async function runFfmpeg(args: string[]) {
  // PCM↔OGG 也走同一个进程级闸门：语音和 gif 抢的是同一池内存
  await runFfmpegGated(args)
}

function conventPcmToOgg(pcmPath: string, savePath: string): Promise<void> {
  return runFfmpeg([
    '-y',
    '-f',
    's16le',
    '-ar',
    '24000',
    '-ac',
    '1',
    '-i',
    pcmPath,
    '-c:a',
    'libopus', // 使用 libopus 编码
    '-b:a',
    '24k', // 比特率
    savePath,
  ])
}

export default {
  /**
   * 解码 SILK 为 OGG (Opus)
   */
  async decode(bufSilk: Uint8Array, outputPath: string): Promise<void> {
    // silk-wasm 解码得到 PCM 数据
    const result = await decode(bufSilk, 24000)
    const bufPcm = new Uint8Array(result.data)

    // 写入临时 PCM 文件
    const { path, cleanup } = await temp.file()
    try {
      await runtimeFileIO.write(path, bufPcm)
      await conventPcmToOgg(path, outputPath)
    }
    finally {
      await cleanup()
    }
  },

  /**
   * 编码音频文件为 SILK Uint8Array
   */
  async encode(filePath: string): Promise<Uint8Array> {
    const { path: pcmPath, cleanup } = await temp.file()

    try {
      // 1. 转为 PCM
      await runFfmpeg([
        '-y',
        '-i',
        filePath,
        '-f',
        's16le',
        '-ar',
        '24000',
        '-ac',
        '1',
        pcmPath,
      ])

      // 2. 读取 PCM
      const pcmUint8Array = new Uint8Array(await runtimeFileIO.readBytes(pcmPath))

      // 3. 编码为 SILK (24000Hz)
      const result = await encode(pcmUint8Array, 24000)
      return new Uint8Array(result.data)
    }
    finally {
      await cleanup()
    }
  },
}
