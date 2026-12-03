import { isPairInactive } from '../../forward/services/PairLifecycleService.js'

/**
 * 配对「还能不能用」的判定，供 `/addgroup`、`/addfriend` 的选择器和
 * `PersonalPairProvisioner` 共用。
 *
 * 背景：用户在 TG 里删掉群以后，`PersonalSyncService` 只把配对标成
 * `PAIR_INACTIVE`（不删行、不动消息）。这种配对在语义上等于「没绑定」，
 * 但它和「被硬停用的配对」必须分开处理：
 *
 *  - 可复活：只有 `PAIR_INACTIVE` → 重新建群、把原配对改指新群、清掉失效位；
 *  - 不可复活：`PAIR_INACTIVE` + `PAIR_LIFECYCLE_HARD_STOP_FLAG`（QQ 群解散、
 *    bot 被踢这类硬收尾）→ `clearPairInactive()` 按设计拒绝清位。如果也当
 *    「未绑定」丢给建群流程，用户每点一次就会多出一个 TG 群（而且永远是 ⚠️）。
 *    所以这类继续算「已绑定」，要重来走 `/unbind` 再绑。
 */

/** 生命周期专用硬停用位（1 << 23）：不复用用户可控的 DISABLE_FORWARD / DISABLE_TG2Q */
export const PAIR_LIFECYCLE_HARD_STOP_FLAG = 1 << 23

/** 硬停用位：该位置上时，失效标记不能被建群顺手清掉 */
export const PAIR_HARD_STOP_FLAGS = PAIR_LIFECYCLE_HARD_STOP_FLAG

/** 失效但可自动复活（典型：TG 群被用户删掉） */
export function isPairRebindable(pair: { flags?: number | null } | null | undefined): boolean {
  if (!pair || !isPairInactive(pair))
    return false
  return (Number(pair.flags ?? 0) & PAIR_HARD_STOP_FLAGS) === 0
}

/**
 * 仍然算「已绑定」：
 *  - 没失效 → 是；
 *  - 失效但可复活 → 否（点击走重新绑定）；
 *  - 失效且被硬停用 → 是（不能靠建群复活，避免每次点击都新建一个群）。
 */
export function isPairStillBound(pair: { flags?: number | null } | null | undefined): boolean {
  if (!pair)
    return false
  return !isPairInactive(pair) || !isPairRebindable(pair)
}
