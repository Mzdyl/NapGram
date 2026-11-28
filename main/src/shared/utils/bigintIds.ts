/**
 * 聊天 id（TG chat id / QQ 群号 / QQ 房间号）→ bigint 的唯一实现。
 *
 * 收口前有 3 份，其中**只有一份取绝对值**，而且取绝对值那份的名字叫
 * `toAbsBigInt` 却零外部调用 —— 两种语义事实上被混着用。这里把它们分开，
 * 名字直接写明语义，别再合并成一个：
 *
 *   - `toBigInt`    —— **保留符号**。TG 的 `-100123`、`Pair.qqRoomId` 对群取负都靠它。
 *   - `toAbsBigInt` —— **取绝对值**。同一个 QQ 群在老数据里是正数、在新数据里是负数
 *     （`Pair.qqRoomId` 对群取负），只有按绝对值比较才能对上（见 `GroupPairLookup`）。
 *
 * 解析口径与原来两份实现逐字一致：`null`/`undefined`/`''` → `undefined`，
 * 字符串先 `trim()`，其余交给 `BigInt()`，抛错（含 `'abc'`、`1.5`）时返回 `undefined`。
 *
 * 注：`packages/plugins/features/plugin-recall/src/index.ts` 里还有一份 `toBigIntValue`，
 * 签名是 `unknown` 且多一条 `toString()` 兜底（接受 `{ toString() }` 这类对象），
 * 行为与这里不同；那个目录本轮冻结，未改。
 */

const BIGINT_ZERO = BigInt(0)

/** 解析成 bigint，保留符号；解析不出来给 `undefined`。 */
export function toBigInt(value: string | number | bigint | null | undefined): bigint | undefined {
  if (value === null || value === undefined || value === '')
    return undefined
  try {
    return BigInt(typeof value === 'string' ? value.trim() : value)
  }
  catch {
    return undefined
  }
}

/** 解析成 bigint 并取绝对值（符号无关的 id 比较用）；解析不出来给 `undefined`。 */
export function toAbsBigInt(value: string | number | bigint | null | undefined): bigint | undefined {
  const raw = toBigInt(value)
  if (raw === undefined)
    return undefined
  return raw < BIGINT_ZERO ? -raw : raw
}
