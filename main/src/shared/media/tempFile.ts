import type { BunFileIO } from '@napgram/runtime-kit'
import type { PublishMediaOptions, TempFileCreator } from './types.js'
import { randomUUID } from 'node:crypto'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { basename, joinPath } from '../utils/path.js'
import { createMediaCache } from './cache.js'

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

/** `/temp/<文件名>` 的发布地址：内部端点优先，其次公网端点，最后是历史默认值。 */
function publishedUrl(filename: string, options: PublishMediaOptions): string {
  if (options.internalWebEndpoint)
    return `${options.internalWebEndpoint}/temp/${filename}`
  if (options.webEndpoint)
    return `${options.webEndpoint}/temp/${filename}`
  return `http://napgram-dev:8080/temp/${filename}`
}

/**
 * 原 `ForwardMediaPreparer.ensureFilePath`：把字节落到 `DATA_DIR/temp/<时间戳>-<随机><ext>`，
 * 并（默认）返回可被 NapCat 访问的 URL；`forceLocal` 时返回本地路径。已存在的路径原样返回。
 *
 * 给了 `cacheKey` 时改走统一缓存（`shared/media/cache.ts`）：同一个键只落一份文件、
 * 重复发布复用同一个文件名与 URL（并发只写一路）。这不影响「键怎么来」——键由调用方
 * 按 TG 的稳定 fileId 算，与 gif 缓存共用同一条规则。
 */
export async function publishMediaBytes(
  file: Uint8Array | string | undefined,
  options: PublishMediaOptions,
): Promise<string | undefined> {
  if (!file)
    return undefined
  // 已经是路径 / URL：原样返回，不复制、不落盘
  if (!(file instanceof Uint8Array))
    return file

  const fileIO: BunFileIO = options.fileIO ?? runtimeFileIO
  const tempDir = joinPath(options.dataDir, 'temp')

  if (options.cacheKey) {
    const cache = createMediaCache({ dir: tempDir, fileIO })
    const published = await cache.store(options.cacheKey, options.ext, async () => file)
    if (!published)
      return undefined
    return options.forceLocal ? published : publishedUrl(basename(published), options)
  }

  const filename = `${Date.now()}-${randomUUID()}${options.ext || ''}`
  await fileIO.mkdir(tempDir, { recursive: true })
  const tempPath = joinPath(tempDir, filename)
  await fileIO.write(tempPath, file)

  return options.forceLocal ? tempPath : publishedUrl(filename, options)
}
