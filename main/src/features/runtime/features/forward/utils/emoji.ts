/**
 * 发送者色点。
 *
 * 群聊里一条又一条消息，光看昵称分不出谁是谁（同名、改名、昵称被截断都很常见）。
 * 老做法是给昵称挂 QQ 号 `张三 (123456789):` —— 可读性灾难，还让每行都变长。
 * 这里改成 Q2TG 的做法（research/q2tg/main/src/services/ForwardService.ts:160-165 +
 * research/q2tg/main/src/constants/emoji.ts）：按 UIN 取一个固定颜色的圆点，
 * 排在昵称前面：
 *
 * ```
 * 🔴张三:
 * ```
 *
 * 9 个颜色，同一个 UIN 永远同一个点（跨消息、跨重启、跨实例都稳），
 * 所以「红点那位」在滚动聊天里是可以被认出来的。
 */

/** 九色圆点，顺序与 Q2TG 的 emoji.color 完全一致 */
export const FORWARD_COLOR_EMOJIS = [
  '🔴',
  '🟠',
  '🟡',
  '🟢',
  '🔵',
  '🟣',
  '⚫️',
  '⚪️',
  '🟤',
] as const

export type ForwardColorEmoji = (typeof FORWARD_COLOR_EMOJIS)[number]

/** FNV-1a 32 位的初始值与质数（非数字 id 走这条路） */
const FNV_OFFSET_BASIS = 0x811C9DC5
const FNV_PRIME = 0x01000193

/**
 * UIN → 颜色下标（0..8）。
 *
 * - 纯数字 UIN（QQ 号、群号、负数频道 id）：直接用 `uin % 9`，
 *   与 Q2TG `emoji.color(id)` 的取色完全相同，迁移过来颜色不变；
 * - 其它字符串（测试里的 `q1`、平台前缀 id）：FNV-1a 哈希后取模，
 *   稳定且不依赖 locale / 运行时随机种子。
 */
export function forwardColorIndex(uin: unknown): number {
  const raw = uin === null || uin === undefined ? '' : String(uin).trim()
  const modulo = FORWARD_COLOR_EMOJIS.length
  if (!raw) {
    return 0
  }

  const numeric = Number(raw)
  if (Number.isSafeInteger(numeric)) {
    const index = numeric % modulo
    // JS 的 % 对负数返回负值，负数群号也要落到 0..8
    return index < 0 ? index + modulo : index
  }

  let hash = FNV_OFFSET_BASIS
  for (const char of raw) {
    hash ^= char.codePointAt(0) ?? 0
    hash = Math.imul(hash, FNV_PRIME) >>> 0
  }
  return hash % modulo
}

/** UIN → 圆点字符 */
export function forwardColorEmoji(uin: unknown): ForwardColorEmoji {
  return FORWARD_COLOR_EMOJIS[forwardColorIndex(uin)]
}

/**
 * 昵称行前缀：`🔴张三`（Q2TG 的点与名字之间不留空格）。
 *
 * - 昵称取不到就退到号码（号码比「未知用户」有用）；
 * - 两个都取不到返回空串，调用方据此整行不发，免得出现一个孤零零的 `🔴:`。
 */
export function formatSenderLabel(name: unknown, uin: unknown): string {
  const label = String(name ?? '').trim() || String(uin ?? '').trim()
  if (!label) {
    return ''
  }
  return `${forwardColorEmoji(uin)}${label}`
}
