/**
 * 入站 QQ 消息的媒体补全（NapCat `get_file` / `get_image` / `get_record`）。
 *
 * 实证（NapCat + NapGram 80 分钟日志）：
 *   - 一条带图的 QQ 消息进来时，NapLink 的 `hydrateMessage` 会对每个 image 段
 *     调 `get_file`；NapCat 侧走 `downloadRichMedia`，NTEvent 一卡就是几十秒，
 *     Naplink `api.timeout = 30s` + `api.retries = 3` → 单段最坏 ≈33s × 4。
 *   - 这段逻辑跑在**消息事件**里（`await client.hydrateMessage(...)`），
 *     所以整条消息被拖住；hydrate 抛错还会让事件永远不 emit（图直接消失）。
 *
 * 但 OneBot 事件里的 image/video 段通常**已经带公网直链**
 * （`https://multimedia.nt.qq.com.cn/...` / `https://gchat.qpic.cn/...`）。
 * 有直链时补全没有任何意义，只会换来两分钟卡顿 + 一次 URL 覆盖。
 *
 * 所以这里只做三件事：
 *   1. 只对「没有 http(s) 直链」的段排队补全；
 *   2. 顺手把已带直链里的 `&amp;` 还原成 `&`（CQ 转义，不还原则签名对不上）；
 *   3. 补全整体加 8s 超时，任何失败都只 warn，绝不让它挡住消息本身。
 */

/** 补全预算：8s（NapCat get_file 单次就够久，不要 30s×4）。 */
export const MEDIA_HYDRATION_TIMEOUT_MS = 8_000

const HYDRATABLE_TYPES = new Set(['image'])

export interface MediaHydrationLogger {
  debug?(message: any, ...args: any[]): void
  warn?(message: any, ...args: any[]): void
}

/** 只依赖 NapLink 的 hydrateMessage（运行时可选探测 apiClient.call），便于单测注入。 */
export interface MediaHydrationClient {
  hydrateMessage?: (message: any[]) => Promise<unknown> | unknown
}

export interface MediaHydrationResult {
  /** 需要补全的段数。 */
  pending: number
  /** 是否因为超时放弃（其余段保留原样）。 */
  timedOut: boolean
  /** 因已有直链而跳过的段数。 */
  skipped: number
}

/** http(s) 或协议相对地址都算「已有直链」。 */
export function isHttpMediaUrl(value: unknown): boolean {
  if (typeof value !== 'string')
    return false
  const trimmed = value.trim()
  return /^https?:\/\//i.test(trimmed) || trimmed.startsWith('//')
}

/**
 * 该段是否需要问 NapCat 要地址。
 * 已有 http(s) `url`（或 `file` 本身就是 URL）→ 不需要，直接用。
 */
export function needsMediaHydration(segment: any): boolean {
  const type = segment?.type
  if (typeof type !== 'string' || !HYDRATABLE_TYPES.has(type))
    return false
  const data = segment?.data
  if (!data || typeof data !== 'object')
    return false
  if (isHttpMediaUrl(data.url) || isHttpMediaUrl(data.file))
    return false
  const fileId = data.file ?? data.file_id
  return typeof fileId === 'string' && fileId.trim().length > 0
}

/** 待补全的段（保持原对象引用，NapLink 会就地写回 url/file）。 */
export function segmentsNeedingHydration(segments: any[] | undefined): any[] {
  if (!Array.isArray(segments))
    return []
  return segments.filter(needsMediaHydration)
}

/**
 * 把段里已带直链的 `&amp;` 还原成 `&`（就地修改）。
 * OneBot 的 CQ 码 / XML 转义会让 `&amp;` 泄漏到 url 里，带签名的 QQ CDN
 * 地址一旦多转义一次就直接 403。
 */
export function normalizeSegmentMediaUrls(segments: any[] | undefined): number {
  if (!Array.isArray(segments))
    return 0
  let fixed = 0
  for (const segment of segments) {
    const data = segment?.data
    if (!data || typeof data !== 'object')
      continue
    for (const key of ['url', 'file'] as const) {
      const value = (data as any)[key]
      if (typeof value !== 'string' || !value.includes('&amp;'))
        continue
      ;(data as any)[key] = value.replace(/&amp;/g, '&')
      fixed += 1
    }
  }
  return fixed
}

/**
 * 安全补全：只对缺直链的段调用 NapCat，整体 8s 超时，失败只 warn。
 * 返回统计信息，便于日志与单测断言。
 */
export async function hydrateIncomingMedia(
  client: MediaHydrationClient | null | undefined,
  segments: any[] | undefined,
  logger?: MediaHydrationLogger,
  options: { timeoutMs?: number } = {},
): Promise<MediaHydrationResult> {
  const total = Array.isArray(segments) ? segments.length : 0
  normalizeSegmentMediaUrls(segments)

  const pending = segmentsNeedingHydration(segments)
  const result: MediaHydrationResult = {
    pending: pending.length,
    timedOut: false,
    skipped: Math.max(total - pending.length, 0),
  }

  if (pending.length === 0)
    return result

  const timeoutMs = options.timeoutMs ?? MEDIA_HYDRATION_TIMEOUT_MS
  const apiCall = (client as any)?.apiClient?.call

  if (typeof apiCall === 'function') {
    let timedOut = false
    const hydrateViaApiClient = Promise.all(pending.map(async (seg) => {
      const file = String(seg?.data?.file ?? seg?.data?.file_id ?? '').trim()
      if (!file)
        return
      const res = await apiCall.call((client as any).apiClient, 'get_file', { file }, {
        timeout: timeoutMs,
        retries: 0,
      })
      if (timedOut)
        return
      const payload = (res && typeof res === 'object' && res.data && typeof res.data === 'object')
        ? res.data
        : res
      if (!payload || typeof payload !== 'object')
        return
      if (typeof payload.url === 'string' && payload.url.trim()) {
        seg.data.url = payload.url.trim().replace(/&amp;/g, '&')
      }
      if (typeof payload.file === 'string' && payload.file.trim()) {
        seg.data.file = payload.file.trim().replace(/&amp;/g, '&')
      }
    }))
    void hydrateViaApiClient.catch(() => {})

    try {
      await withTimeout(
        hydrateViaApiClient,
        timeoutMs,
        `hydrateMedia(${pending.length} segment(s))`,
      )
    }
    catch (error: any) {
      result.timedOut = /timed out/i.test(String(error?.message ?? ''))
      if (result.timedOut)
        timedOut = true
      logger?.warn?.(
        `[qq-hydration] skipped media hydration for ${pending.length} segment(s) after ${timeoutMs}ms: `
        + `${error?.message ?? error}`,
      )
    }
    return result
  }

  if (!client || typeof client.hydrateMessage !== 'function') {
    logger?.debug?.('[qq-hydration] client has no hydrateMessage, keeping event urls as-is')
    return result
  }

  try {
    await withTimeout(
      Promise.resolve(client.hydrateMessage(pending)),
      timeoutMs,
      `hydrateMessage(${pending.length} segment(s))`,
    )
  }
  catch (error: any) {
    result.timedOut = /timed out/i.test(String(error?.message ?? ''))
    // 补全只是优化：拿不到 NapCat 的地址也不要紧（主链路还有直连 URL + 可视化占位），
    // 绝不能让 hydrate 的失败把整条消息吞掉。
    logger?.warn?.(
      `[qq-hydration] skipped media hydration for ${pending.length} segment(s) after ${timeoutMs}ms: `
      + `${error?.message ?? error}`,
    )
  }
  return result
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    return promise

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
    ;(timer as any)?.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
