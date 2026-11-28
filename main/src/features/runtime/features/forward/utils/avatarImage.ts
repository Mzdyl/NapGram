import { ResizeFilterType, ResizeFit, Transformer } from '@napi-rs/image'

/**
 * 头像源图的最小边校验。
 *
 * QQ 头像（`p.qlogo.cn` / `q.qlogo.cn` 的 `s=640`）**不保证**真的给一张 640 的图：
 * 老群、僵尸好友、系统默认头像会返回 40×40 甚至更小。把这种图直接交给
 * `setProfilePhoto`，Telegram 服务端回 `400 PHOTO_CROP_SIZE_SMALL`，
 * 这一对配对就永远停在默认头像上（见运行日志 pairId: 100）。
 *
 * 所以在**上传之前**先量一遍尺寸：小于 512 的边按比例放大到 512 以上再传。
 * 图像能力用 `@napi-rs/image`（`main/package.json` 里的直接依赖，且被
 * `build.ts` 列进 external，静态 import 不会把 native 包打进 bundle）；
 * `@napi-rs/canvas` 只是 media-kit 的传递依赖，这里不用它。
 */
export const AVATAR_MIN_SIDE = 512

/**
 * 放大后的单边上限。极扁/极长的源图（例如 2000×80 的长条 banner）按比例放大到
 * 最短边 512 时，长边会到 12800，既浪费内存也超出 Telegram 的图片限制，
 * 这类图退回「居中裁切 512×512」。
 */
export const AVATAR_MAX_SIDE = 2560

const RESIZE_FILTER = ResizeFilterType.Lanczos3

export interface NormalizedAvatar {
  /** 可以直接上传的字节（未触发修补时就是入参本身）。 */
  bytes: Uint8Array
  /** 输出尺寸；解码失败时不返回该对象。 */
  width: number
  height: number
  /** 是否真的重编码过（小图放大 / 居中裁切）。 */
  resized: boolean
}

/**
 * 把头像源图修补到「Telegram 肯收」的尺寸。
 *
 * - 最短边 ≥ {@link AVATAR_MIN_SIDE} → 原样返回（不重编码，避免不必要的画质损失）；
 * - 最短边 < {@link AVATAR_MIN_SIDE} → 按比例放大，长短边都在上限内就用原比例，
 *   否则居中裁切成 512×512 正方形头像。
 *
 * 解不出尺寸（损坏图、伪装成图片的 HTML 错误页）时**抛错**，由调用方决定降级方式。
 */
export async function normalizeAvatar(input: Uint8Array): Promise<NormalizedAvatar> {
  const source = input
  const meta = await new Transformer(source).metadata()
  const width = Number(meta?.width) || 0
  const height = Number(meta?.height) || 0
  if (!width || !height)
    throw new Error('avatar source has no usable dimensions')

  const shortSide = Math.min(width, height)
  if (shortSide >= AVATAR_MIN_SIDE)
    return { bytes: source, width, height, resized: false }

  const scale = AVATAR_MIN_SIDE / shortSide
  const targetWidth = Math.max(AVATAR_MIN_SIDE, Math.ceil(width * scale))
  const targetHeight = Math.max(AVATAR_MIN_SIDE, Math.ceil(height * scale))

  const transformer = new Transformer(source)
  let outWidth: number
  let outHeight: number
  if (Math.max(targetWidth, targetHeight) > AVATAR_MAX_SIDE) {
    transformer.resize(AVATAR_MIN_SIDE, AVATAR_MIN_SIDE, RESIZE_FILTER, ResizeFit.Cover)
    outWidth = AVATAR_MIN_SIDE
    outHeight = AVATAR_MIN_SIDE
  }
  else {
    transformer.resize(targetWidth, targetHeight, RESIZE_FILTER, ResizeFit.Inside)
    outWidth = targetWidth
    outHeight = targetHeight
  }

  // `.png()` 返回 Node Buffer（Uint8Array 子类）；拷成裸 Uint8Array 再交出去，
  // 免得下游把它当 Buffer 用（mtcute 只按 magic 猜 mime，两者都能过）。
  const png = await transformer.png()
  return {
    bytes: new Uint8Array(png),
    width: outWidth,
    height: outHeight,
    resized: true,
  }
}
