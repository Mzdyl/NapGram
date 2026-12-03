import { flags } from '@napgram/env-kit'

/**
 * 位名表 —— 唯一来源是 `@napgram/env-kit` 的 `flags` 枚举。
 *
 * 这里**不复制**任何位名/位值，只在运行时把枚举翻成有序表：
 * 枚举加一位，`/flags` 立刻就能列出来；枚举删一位，列表也不会留下幽灵位。
 */

export interface FlagBit {
    /** 枚举成员名，例如 `DISABLE_POKE`。 */
    name: string
    /** 位值（2 的幂）。 */
    value: number
    /**
     * `true` = 全仓没有任何代码读这一位，置位不会产生行为。
     * 与 `packages/core/env-kit/src/flags.ts` 里的 `@unused` 标记保持一致；
     * 补上读取点后请同时删掉两处。
     */
    unused: boolean
}

/**
 * 目前**没有读取点**的位（`grep` 全仓只有枚举定义 + 测试）：
 * - `COLOR_EMOJI_PREFIX`：未实现。
 * - `DISABLE_QUOTE_PIN`：TG→QQ 的 pin 行为本身未实现。
 * - `DISABLE_SEAMLESS`：无缝转发模式本身未实现。
 * - `DISABLE_FLASH_PIC`：闪照开关未实现。
 * - `ALWAYS_FORWARD_TG_FILE`：TG 文件强制转发开关未实现。
 */
const UNUSED_BITS = new Set<string>([
    'COLOR_EMOJI_PREFIX',
    'DISABLE_QUOTE_PIN',
    'DISABLE_SEAMLESS',
    'DISABLE_FLASH_PIC',
    'ALWAYS_FORWARD_TG_FILE',
])

const isNumericKey = (key: string) => /^\d+$/.test(key)

/** 全部功能位，按位值升序。 */
export const FLAG_BITS: readonly FlagBit[] = Object.entries(flags as unknown as Record<string, unknown>)
    .filter(([name, value]) => typeof value === 'number' && !isNumericKey(name))
    .map(([name, value]) => ({ name, value: value as number, unused: UNUSED_BITS.has(name) }))
    .sort((left, right) => left.value - right.value)

/** `FLAG_BITS` 覆盖住的全部位（含未实现的），用于区分「枚举之外的内部位」。 */
export const KNOWN_FLAG_MASK = FLAG_BITS.reduce((mask, bit) => mask | bit.value, 0)

/** 把 `disable-poke` / `DISABLE POKE` / ` disable_poke ` 归一成 `DISABLE_POKE`。 */
export function normalizeFlagBitName(input: unknown): string {
    return String(input ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_')
}

/**
 * 解析位名或十进制数 → 位值。
 * 无法解析时返回 `undefined`（不返回 0：0 会被当成合法操作数，静默变成空操作）。
 */
export function flagBitValue(input: unknown): number | undefined {
    if (typeof input === 'number') {
        return Number.isSafeInteger(input) && input > 0 ? input : undefined
    }
    const token = normalizeFlagBitName(input)
    if (!token) return undefined
    if (/^\d+$/.test(token)) {
        const parsed = Number(token)
        return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
    }
    return FLAG_BITS.find(bit => bit.name === token)?.value
}

/** 位值 → 显示名；枚举之外的位直接显示数值。 */
export function bitLabel(operand: number): string {
    return FLAG_BITS.find(bit => bit.value === operand)?.name ?? `bit ${operand}`
}
