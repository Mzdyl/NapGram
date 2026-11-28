/**
 * QQ → Telegram 群标题格式的**唯一来源**。
 *
 * 两路同步必须写出同一份标题，否则会互相覆盖、来回改名：
 * - `PersonalSyncService`：整点轮询 + 建群后按需触发
 * - `GroupMetaSyncService`：QQ 群名变更事件实时触发
 */

/** Telegram 群标题长度上限（含前缀），超过会被服务端拒绝。 */
const MAX_TITLE_LENGTH = 120

/** QQ 昵称/群名里常见的换行、连续空白统一压成一个空格。 */
export function normalizeDisplayName(value: string | null | undefined): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

/** 去掉 Telegram 标题不接受/会当 HTML 解析的字符，并裁剪长度。 */
export function sanitizeTgTitle(value: string): string {
  return String(value ?? '').replace(/[<>]/g, '').slice(0, MAX_TITLE_LENGTH).trim()
}

/** `QQ 群 名称` —— 群标题。 */
export function buildQqGroupTitle(displayName: string | null | undefined, fallbackId?: string | number | bigint): string {
  const name = normalizeDisplayName(displayName) || String(fallbackId ?? '').trim()
  return sanitizeTgTitle(`QQ 群 ${name}`)
}

/** `QQ 好友 名称` —— 私聊标题。 */
export function buildQqFriendTitle(displayName: string | null | undefined, fallbackId?: string | number | bigint): string {
  const name = normalizeDisplayName(displayName) || String(fallbackId ?? '').trim()
  return sanitizeTgTitle(`QQ 好友 ${name}`)
}
