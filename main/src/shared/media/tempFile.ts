import type { BunFileIO } from '@napgram/runtime-kit'
import type { PublishMediaOptions, TempFileCreator } from './types.js'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { joinPath } from '../utils/path.js'

/**
 * 临时文件能力（两个方向共用）。
 *
 * 以前散成两套：
 *   - `MediaFeature.createTempFileFromUint8Array`：`capabilities/temp` + uuid 名
 *   - `ForwardMediaPreparer.ensureFilePath`：`DATA_DIR/temp` + 时间戳名，且把路径**发布**
 *     成 `INTERNAL_WEB_ENDPOINT/temp/...` 让 NapCat 能取
 *
 * 两者的文件名/发布语义不同，**不能合并**（合并就等于改行为），但实现只该有一份：
 * 这里提供两个语义明确的小函数，`createTempFile` / env 值都由调用方注入。
 */

/** 原 `MediaFeature.createTempFileFromUint8Array`：先建临时文件再写字节。 */
export async function writeTempBytes(
  buffer: Uint8Array,
  postfix: string,
  deps: { createTempFile: TempFileCreator, fileIO?: BunFileIO },
) {
  const fileIO: BunFileIO = deps.fileIO ?? runtimeFileIO
  const tempFile = await deps.createTempFile({ postfix })
  await fileIO.write(tempFile.path, buffer)
  return tempFile
}

/**
 * 原 `ForwardMediaPreparer.ensureFilePath`：把字节落到 `DATA_DIR/temp/<时间戳>-<随机><ext>`，
 * 并（默认）返回可被 NapCat 访问的 URL；`forceLocal` 时返回本地路径。已存在的路径原样返回。
 */
export async function publishMediaBytes(
  file: Uint8Array | string | undefined,
  options: PublishMediaOptions,
): Promise<string | undefined> {
  if (!file)
    return undefined
  const fileIO: BunFileIO = options.fileIO ?? runtimeFileIO
  if (file instanceof Uint8Array) {
    const filename = `${Date.now()}-${Math.random().toString(36).substring(7)}${options.ext || ''}`
    const tempDir = joinPath(options.dataDir, 'temp')
    await fileIO.mkdir(tempDir, { recursive: true })
    const tempPath = joinPath(tempDir, filename)
    await fileIO.write(tempPath, file)

    if (!options.forceLocal) {
      if (options.internalWebEndpoint) {
        return `${options.internalWebEndpoint}/temp/${filename}`
      }
      if (options.webEndpoint) {
        return `${options.webEndpoint}/temp/${filename}`
      }
      return `http://napgram-dev:8080/temp/${filename}`
    }
    return tempPath
  }
  return file
}
