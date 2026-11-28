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

/** 视频回包是不是静帧（缩略图）；本体判断在 napcat 取字节那一侧。 */
export { looksLikeStillImage } from '../utils/napcatMedia.js'
