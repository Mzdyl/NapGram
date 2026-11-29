/**
 * 文本截断的**唯一实现**（日志 / 简报场景，不用于用户可见的长文本排版）。
 *
 * 收口前有 3 份同名 `truncate`，**计量单位不同**，合并同名会悄悄改掉输出长度，
 * 所以按「按什么数长度」拆成两个函数，名字直接写清口径：
 *
 *   | 函数 | 计量单位 | 结果长度 | 原实现 |
 *   | --- | --- | --- | --- |
 *   | `truncateCodeUnits`  | UTF-16 码元（`String.length`）    | `limit + 省略号长` | `shared/utils/qqMediaFetch.ts` |
 *   | `truncateCodePoints` | Unicode 码点（`Array.from`）      | `max + 省略号长`   | `features/forward/utils/forwardBrief.ts` |
 *
 * 码点版本存在的理由：emoji 是代理对，按码元切会切出半个字符。日志场景用码元版
 * （输入是 URL / 签名，以 ASCII 为主，没必要为一串日志做码点展开）。
 *
 * 第三份 `commands/services/AddGroupPicker.ts` 的 `truncateName` **没有并入**：
 * 它先 `trim()`，而且「截断后的总长度 == 上限」（留一位给省略号），
 * 与上面两个「上限 + 省略号」的口径都不同，合并会改变按钮文案长度。
 */

/** 中文场景的省略号：一个字符、不占两个宽度。 */
const DEFAULT_ELLIPSIS = '…'

/**
 * 按 UTF-16 码元截断：`String.prototype.slice` 口径，可能切在代理对中间。
 *
 * @param value 原文
 * @param limit 保留多少个码元；`value.length <= limit` 时原样返回（含省略号以外的全部内容）
 * @param ellipsis 超出后追加的省略号
 */
export function truncateCodeUnits(value: string, limit: number, ellipsis: string = DEFAULT_ELLIPSIS): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}${ellipsis}`
}

/**
 * 按 Unicode 码点截断：不会把 emoji 的代理对切成半个乱码。
 *
 * @param value 原文
 * @param max 保留多少个码点；不超出时原样返回
 * @param ellipsis 超出后追加的省略号
 */
export function truncateCodePoints(value: string, max: number, ellipsis: string = DEFAULT_ELLIPSIS): string {
  const chars = Array.from(value)
  if (chars.length <= max)
    return value
  return chars.slice(0, max).join('') + ellipsis
}
