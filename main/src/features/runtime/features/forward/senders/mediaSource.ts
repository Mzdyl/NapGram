import type { MediaFeatureSource, MediaGateway } from '../../../../../shared/media/types.js'
import { resolveMediaFeature } from '../../../../../shared/media/source.js'

/**
 * MediaFeature 的注入形态 —— 唯一入口已搬到 `shared/media`，这里只做转出。
 *
 * 为什么不再 import `MediaFeature`：`features/MediaFeature.ts` 的构造参数曾是
 * `domain/models/Instance`，而 `Instance` 通过 `features/runtime/index.ts` 这个 barrel
 * 又 import 回 `ForwardFeature → senders/mediaSource → MediaFeature`，形成
 * `MediaFeature → runtime-types → Instance → features/runtime → forward/senders → MediaFeature`
 * 的类型环。现在这里只依赖 `shared/media/types.js` 的结构接口 `MediaGateway`，
 * senders 与 MediaFeature 之间**没有任何 import 关系**。
 *
 * `core-media` 与 `core-forward` 各自订阅 `instance-status`，而事件总线是**并发**派发
 * 处理器的，所以 core-forward 的 `createFeature` 完全可能先于
 * `instance.mediaFeature = feature` 执行。构造期把 `instance.mediaFeature` 当快照传下去，
 * 依赖点就会永久拿到 undefined —— 因此依赖点只接受「取值函数」，在真正用到时再解析一次。
 */
export type { MediaFeatureSource, MediaGateway }
export { resolveMediaFeature }
