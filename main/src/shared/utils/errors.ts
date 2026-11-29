/**
 * 「错误 → 一行可读文案」的**唯一实现**。
 *
 * 收口前这套东西在手抄了 5 份：`senders/QQHeaderImage.ts` 与 `handlers/senderHeader.ts`
 * 的 `describeError` **逐字相同**（本轮合并进本文件），`qqMediaFetch.ts` 的 `errorMessage`
 * 是同一族的第三个变体（不带 code，本轮搬进本文件），剩下两份见文末。
 *
 *   - `errorMessage`  —— 只要 message：`Error` 取 `.message`，其余 `String()`。
 *     用来拼 `direct: xxx` / `napcat-url: xxx` 这类失败原因列表。
 *   - `describeError` —— `CODE: message`。日志里要能一眼分出
 *     `ERR_MODULE_NOT_FOUND`（包没进镜像）和 `Cannot find module ... skia.*.node`
 *     （包在、原生二进制不对），没有 code 就退化成 message。
 *
 * **没有**收进来的三处，行为与上面两个都不同（合并会改输出文案）：
 *   - `handlers/MediaGroupHandler.ts` 的 `describeError`：截到 200 字符、
 *     空错误给 `'unknown'`、不带 code；
 *   - `shared/utils/apiResponse.ts` 与 `@napgram/infra-kit` 的 `api-response.ts`：
 *     `typeof error === 'string'` 优先，字符串错误原样返回（不套 `String()`）；
 *   - `handlers/TelegramMessageHandler.ts` 的 `(e as any)?.message ?? String(e)`：
 *     接受任意带 `message` 的对象，不要求 `instanceof Error`。
 */

/** 只取错误文案：`Error` 取 `.message`，其余原样 `String()`。 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error)
    return error.message
  return String(error)
}

/**
 * 带错误码的摘要：`CODE: message`（无 code 时就是 message）。
 *
 * 注意对「对象但没有 message」的输入会落到 `String(error)` → `[object Object]`；
 * 这是收口前两份实现的原样行为，日志用途下无需更聪明。
 */
export function describeError(error: unknown): string {
  if (!error || typeof error !== 'object')
    return String(error)
  const err = error as { code?: string, message?: string }
  return `${err.code ? `${err.code}: ` : ''}${err.message ?? String(error)}`
}
