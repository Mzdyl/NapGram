import type { MediaFeature } from '../../MediaFeature.js'

/**
 * MediaFeature 的注入形态。
 *
 * `core-media` 与 `core-forward` 各自订阅 `instance-status`，而事件总线是**并发**
 * 派发处理器的（plugin-kit/src/core/event-bus.ts `publish`），所以 core-forward 的
 * `createFeature` 完全可能先于 `instance.mediaFeature = feature` 执行。构造期把
 * `instance.mediaFeature` 当快照传下去，依赖点就会永久拿到 undefined。
 *
 * 因此依赖点只接受「取值函数」，在真正用到时再解析一次。
 */
export type MediaFeatureSource = MediaFeature | (() => MediaFeature | undefined)

/** 调用时解析：函数则调用，实例则原样返回。 */
export function resolveMediaFeature(source?: MediaFeatureSource): MediaFeature | undefined {
  return typeof source === 'function' ? source() : source
}
