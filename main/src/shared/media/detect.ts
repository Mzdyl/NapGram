import { basename, extname } from '../utils/path.js'
import { fileTypeFromBuffer } from 'file-type'

/**
 * 格式探测（magic bytes）的唯一入口。
 *
 * 改造前 `file-type` 的 `fileTypeFromBuffer` 直接散在 `MediaFeature.compressImage`、
 * `FileNormalizer.normalizeInputFile` / `handleLocalOrMtcuteMedia`、
 * `ForwardMediaPreparer.detectImageExt` / `prepareAnimationForQQ` / `prepareAudioSource`
 * 六处，各自写 try/catch 或不写。统一到一个薄封装：**错误照旧向上抛**，
 * 由调用点决定是 debug、warn 还是当成「没探测出来」（各处的降级文案不同，别在这里吞）。
 */
export async function detectMediaType(buffer: Uint8Array) {
  return await fileTypeFromBuffer(buffer)
}

/** `file-type` 的返回值里本模块只关心这两项。 */
export interface DetectedFileType {
  ext?: string
  mime?: string
}

/**
 * 容器型扩展名：magic 只认得「容器」，不认得里面的业务格式。
 *
 * `cfb` = OLE2 复合文档，`xls` / `doc` / `ppt` / `msi` 全在里面；
 * `zip` = ZIP 容器，`xlsx` / `docx` / `pptx` 全在里面。
 * 这两个扩展名**绝不能**顶替用户原来的文件名（`report.xls` → `report.cfb`
 * 就是「QQ 的 Excel 到 TG 变成 .cfb」那个 bug）。
 */
const CONTAINER_EXTS = new Set(['cfb', 'zip'])

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
  if (!needle.length)
    return -1
  const first = needle[0]!
  const last = haystack.length - needle.length
  let cursor = from
  while (cursor <= last) {
    const found = haystack.indexOf(first, cursor)
    if (found < 0 || found > last)
      return -1
    let i = 1
    while (i < needle.length && haystack[found + i] === needle[i])
      i++
    if (i === needle.length)
      return found
    cursor = found + 1
  }
  return -1
}

/** 普通 ASCII 模式（ZIP 本地头里的条目名是明文）。 */
function containsAscii(data: Uint8Array, text: string): boolean {
  const pattern = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++)
    pattern[i] = text.charCodeAt(i) & 0xFF
  return indexOfBytes(data, pattern) >= 0
}

/** OLE2 目录项里的流名是 UTF-16LE（'W' 0x00 'o' 0x00 …）。 */
function containsUtf16Le(data: Uint8Array, text: string): boolean {
  const pattern = new Uint8Array(text.length * 2)
  for (let i = 0; i < text.length; i++) {
    pattern[i * 2] = text.charCodeAt(i) & 0xFF
    pattern[(i * 2) + 1] = 0
  }
  return indexOfBytes(data, pattern) >= 0
}

/**
 * 容器扩展名细化：同样是 `cfb` 的字节，Excel / Word / PPT 各有自己的流名；
 * 同样是 `zip` 的字节，OOXML 会带 `[Content_Types].xml` 和 `xl/`|`word/`|`ppt/` 目录。
 * 认不出来就老实返回容器名（未知的 OLE2 复合文档 → `cfb`）。
 */
export function refineContainerExtension(data: Uint8Array, ext: string): string {
  const lower = ext.toLowerCase()
  if (lower === 'cfb') {
    // 'Book' 是 'Workbook' 的子串，先判 Workbook。
    if (containsUtf16Le(data, 'WordDocument'))
      return 'doc'
    if (containsUtf16Le(data, 'Workbook') || containsUtf16Le(data, 'Book'))
      return 'xls'
    if (containsUtf16Le(data, 'PowerPoint Document'))
      return 'ppt'
    return 'cfb'
  }
  if (lower === 'zip') {
    if (!containsAscii(data, '[Content_Types].xml'))
      return 'zip'
    if (containsAscii(data, 'word/'))
      return 'docx'
    if (containsAscii(data, 'xl/'))
      return 'xlsx'
    if (containsAscii(data, 'ppt/'))
      return 'pptx'
    return 'zip'
  }
  return ext
}

/**
 * 「文件名 + 探测结果」→ 最终文件名（**上游转发链路的唯一命名口径**）。
 *
 * 规则：**原文件名带扩展名就一个字都不改**。magic bytes 只用来
 *   1. 原文件名没有扩展名时补一个（`report` → `report.xlsx`）；
 *   2. 调用方拿 `type.mime` 决定 TG 怎么渲染；
 *   3. 日志诊断。
 *
 * 之所以不能拿探测结果覆盖原扩展名：`xls`/`doc`/`ppt` 的字节就是 OLE2（`cfb`），
 * `xlsx`/`docx` 的字节就是 ZIP，覆盖一次就把用户文件改成了 `.cfb` / `.zip`。
 */
export function resolveFileNameWithDetectedType(
  fileName: string,
  type: DetectedFileType | undefined,
  data?: Uint8Array,
): string {
  const name = basename(fileName || '') || 'file'
  if (extname(name))
    return name
  const detected = type?.ext?.trim()
  if (!detected)
    return name
  const ext = CONTAINER_EXTS.has(detected.toLowerCase()) && data
    ? refineContainerExtension(data, detected)
    : detected
  return `${name}.${ext}`
}

/** 视频回包是不是静帧（缩略图）；本体判断在 napcat 取字节那一侧。 */
export { looksLikeStillImage } from '../utils/napcatMedia.js'
