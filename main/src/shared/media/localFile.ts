import type { BunFileIO } from '@napgram/runtime-kit'
import type { MediaIoDeps } from './types.js'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { basename, joinPath, parsePath } from '../utils/path.js'
import { napCatMediaPathCandidates } from '../utils/napcatMedia.js'

/**
 * 本地媒体读取的小工具（两个方向都会用到）。
 *
 * 抽出来的原因：`MediaFeature.findReadableNapCatPath` 与
 * `FileNormalizer.tryReadLocalWithFallback` 对「NapCat 容器内路径读不到时按挂载点换前缀」
 * 这件事各写了一遍，候选列表来源相同、顺序不同 —— 这正是「修一套漏一套」的温床。
 * 这里保留**两个语义不同的函数**（一个只探测可读性、一个带模糊匹配读字节），
 * 底层候选一律来自 `napCatMediaPathCandidates`。
 */

/**
 * 原 `FileNormalizer.tryReadLocalWithFallback`：可变体读取本地文件。
 *
 * 除挂载候选外还试「去掉 `.数字` / `(数字)` 后缀」和同目录前缀模糊匹配 —— NapCat 的
 * 临时文件命名会漂，只按原路径读必然失败。
 */
export async function readLocalMediaWithFallback(
  src: string,
  fallbackName: string,
  deps: MediaIoDeps = {},
): Promise<{ data: Uint8Array, fileName: string } | undefined> {
  const fileIO: BunFileIO = deps.fileIO ?? runtimeFileIO
  const { logger } = deps
  const candidates: string[] = []
  // NapCat 容器内的路径（`/app/.config/QQ/<nt_qq_*>/nt_data/...`）要能按
  // `NAPCAT_NT_DATA_MOUNT` 换前缀读：只读挂载 nt_data 时这里直接命中。
  candidates.push(...napCatMediaPathCandidates(src))

  const parsed = parsePath(src)
  const baseNoCount = parsed.name.replace(/\s*\(\d+\)$/, '').replace(/\.\d+$/, '')
  if (baseNoCount !== parsed.name) {
    candidates.push(joinPath(parsed.dir, `${baseNoCount}${parsed.ext}`))
    candidates.push(joinPath(parsed.dir, baseNoCount))
  }

  // 去除多余的 .数字 结尾
  const strippedDot = parsed.name.replace(/\.\d+$/, '')
  if (strippedDot !== parsed.name) {
    candidates.push(joinPath(parsed.dir, `${strippedDot}${parsed.ext}`))
  }

  // 尝试候选列表
  for (const p of candidates) {
    if (!p)
      continue
    try {
      const buf = new Uint8Array(await fileIO.readBytes(p))
      return { data: buf, fileName: basename(p) || fallbackName }
    }
    catch {
      // continue
    }
  }

  // 最后尝试同目录模糊匹配：找到前缀相同的文件
  try {
    const files = await fileIO.readdir(parsed.dir)
    const match = files.find((f: string) => f.startsWith(baseNoCount))
    if (match) {
      const full = joinPath(parsed.dir, match)
      const buf = new Uint8Array(await fileIO.readBytes(full))
      return { data: buf, fileName: basename(full) || fallbackName }
    }
  }
  catch (e) {
    logger?.warn?.(e, `Local media not accessible: ${src}`)
  }

  logger?.warn?.(`Local media not accessible after fallback: ${src}`)
  return undefined
}

/**
 * 原 `ForwardMediaPreparer.waitFileStable`：等文件大小连续两次一致（NapCat 落盘有延迟）。
 * 抛错静默、不 sleep 最后一次 —— 与改造前完全一致。
 */
export async function waitFileStable(
  filePath: string,
  deps: MediaIoDeps = {},
  attempts = 3,
  intervalMs = 150,
): Promise<boolean> {
  const fileIO: BunFileIO = deps.fileIO ?? runtimeFileIO
  if (!filePath)
    return false
  let lastSize = -1
  for (let i = 0; i < attempts; i++) {
    try {
      const stat = await fileIO.stat(filePath)
      if (stat.size > 0 && stat.size === lastSize) {
        return true
      }
      lastSize = stat.size
    }
    catch {
    }
    await new Promise(r => setTimeout(r, intervalMs))
  }
  try {
    await fileIO.access(filePath)
    return true
  }
  catch {
    return false
  }
}
