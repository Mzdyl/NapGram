import type { NapCatFileResult, MediaFeatureSource, MediaGateway } from './types.js'

/**
 * 依赖点只接受「取值函数」或实例：函数则调用，实例则原样返回。
 *
 * 原来这个文件 import 的是 `../../MediaFeature.js`（`features/runtime/features`），
 * 于是 `MediaFeature → runtime-types → domain/Instance → features/runtime/index(barrel)
 * → forward/ForwardFeature → senders/mediaSource → MediaFeature` 成环。现在类型来自
 * `shared/media/types.js` 的结构接口 `MediaGateway`，环在类型层就断掉了。
 */
export function resolveMediaFeature(source?: MediaFeatureSource): MediaGateway | undefined {
  return typeof source === 'function' ? source() : source
}

export type { MediaFeatureSource, MediaGateway, NapCatFileResult }
