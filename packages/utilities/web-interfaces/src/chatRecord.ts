import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { createHash, randomBytes } from 'node:crypto'
import { ApiResponse, db, eq, getLogger, schema } from './web-deps.js'
import { registerDualRoute } from './web-http.js'
import { createMessageBridgeContext } from './runtime-context.js'
import { TTLCache } from './web-cache.js'

/**
 * 合并转发查看页 + 公开读取接口。
 *
 * 背景：`ForwardMultiple` 表在发送合并转发时插一行（`id` 是 `gen_random_uuid()`，
 * 不可猜测，充当凭据），TG 侧「📃查看」按钮把 `startapp` / `tgWebAppStartParam`
 * 指到这个 id。仓库里没有 SPA 的 chatRecord 路由（`ui.ts` 的 `/*` 会把任何路径
 * 都回退到管理后台首页），所以这里直接由服务端渲染一个独立页面，并暴露
 * `GET /api/forward/:uuid` 给页面取数。
 *
 * 旧的 `GET /api/messages/merged/:uuid`（messages.ts）已删除：无鉴权、实例写死 0、
 * 直接吐 QQ 原始节点。本模块按 `fromPair.instanceId` 取实例并归一化。
 *
 * 安全约束（凭据 URL 一旦泄漏就是公开可读的）：
 *   ① 响应不出现 `resId`，也不出现任何 QQ 号 —— 发送者只给「进程内随机盐 + sha256
 *      前 8 位」的分组键，够归组/取色，且无法反推；
 *   ② 接口与页面都 `cache-control: no-store`，并按 IP 做 60s / 30 次的内存限流；
 *   ③ 记录带 `createdAt` 时超过 30 天返回 410「记录已过期」；
 *   ④ 图片只放行 https + QQ 图片域名白名单，其余退化成 `[图片]` 占位。
 */

const logger = getLogger('ChatRecord')
const FETCH_TIMEOUT_MS = 8000
/**
 * 取到的正文短期缓存：resId 的内容不会再变，5 分钟足够挡住连续刷新 / 群里多人点开，
 * 又不会把一次临时的 NapCat 抖动永久钉死（失败不写缓存）。
 */
const FORWARD_VIEW_CACHE_TTL_MS = 5 * 60 * 1000
const forwardViewCache = new TTLCache<string, ChatRecordMessage[]>(FORWARD_VIEW_CACHE_TTL_MS)

/** 记录存活期：超过（且记录带 createdAt 时）就当作过期凭据 */
const RECORD_TTL_MS = 30 * 24 * 60 * 60 * 1000
/** 公开凭据接口的兜底限流：单 IP 60 秒 30 次 */
const RATE_LIMIT_WINDOW_MS = 60_000
const RATE_LIMIT_MAX_REQUESTS = 30
/**
 * 发送者分组键的进程内随机盐：同一进程内稳定（同一人多条消息仍能归组），
 * 换实例/重启后换盐，避免拿这 8 位哈希去离线撞 QQ 号字典。
 */
const SENDER_KEY_SALT = randomBytes(16).toString('hex')

/** QQ 图片 / 头像只会来自这些域名（含子域），其它主机一律当占位处理 */
const ALLOWED_IMAGE_HOSTS = [
  'qpic.cn', // gchat.qpic.cn / p.qpic.cn / c2cpicdw.qpic.cn
  'qlogo.cn', // q1.qlogo.cn 头像
  'gtimg.cn', // 腾讯图床
  'qq.com', // 主域
  'qq.com.cn', // multimedia.nt.qq.com.cn
] as const

export interface ChatRecordMessage {
  id: string
  /** 不可逆分组键（8 位十六进制），只用于前端归组 / 头像取色，**不是** QQ 号 */
  senderId: string
  senderName: string
  /** 毫秒时间戳（QQ 节点里是秒） */
  time: number
  text: string
  images: string[]
  /**
   * 可点链接（目前只有内层合并转发）。
   *
   * `text` 里同时保留了 {@link NESTED_FORWARD_LABEL} 的死文本（给不走 JS 的消费方 /
   * 字符串断言用），页面渲染时用链接替掉那段文字 —— 否则同一行会出现两次。
   */
  links?: ChatRecordMessageLink[]
}

export interface ChatRecordMessageLink {
  label: string
  /** 站内相对链接：同一查看页换个 uuid */
  url: string
}

/** 内层（嵌套）合并转发在记录页的链接文字 */
export const NESTED_FORWARD_LABEL = '[嵌套转发消息]'

/** 一次最多解析这么多个内层 resId，防止一段转发里塞几百个 json 卡打爆数据库 */
const MAX_NESTED_FORWARD_LOOKUPS = 20

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null
}

/** 8 位稳定分组键：前端拿它归组 / 取色，反推不出 QQ 号 */
export function toSenderKey(value: unknown): string {
  const raw = String(value ?? '').trim()
  if (!raw)
    return ''
  return createHash('sha256').update(`${SENDER_KEY_SALT}:${raw}`).digest('hex').slice(0, 8)
}

function isAllowedImageHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  if (!host)
    return false
  return ALLOWED_IMAGE_HOSTS.some(suffix => host === suffix || host.endsWith(`.${suffix}`))
}

/**
 * 只接受 https + 白名单主机。`javascript:` / `data:` / 任意第三方主机
 * 一律返回空串，由调用方退化成 `[图片]` 占位。
 */
export function toImageUrl(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw)
    return ''
  const candidate = raw.startsWith('//') ? `https:${raw}` : raw
  let parsed: URL
  try {
    parsed = new URL(candidate)
  }
  catch {
    return ''
  }
  if (parsed.protocol !== 'https:')
    return ''
  if (!isAllowedImageHost(parsed.hostname))
    return ''
  return parsed.href
}

/** `raw_message` 永远是 CQ 码字符串（napcatConvert.ts），只在没有图片时兜底用 */
function stripCqCodes(raw: string): string {
  return raw.replace(/\[CQ:[^\]]*\]/g, '').trim()
}

/**
 * `ForwardMultiple` 表没有 `createdAt` 列（schema 只有 id/resId/fileName/fromPairId），
 * 所以只在记录真的带时间戳时判过期，取值兼容 Date / 秒 / 毫秒。
 */
export function isForwardRecordExpired(entry: any, now = Date.now()): boolean {
  const raw = entry?.createdAt ?? entry?.created_at
  if (raw === null || raw === undefined || raw === '')
    return false

  const ts = raw instanceof Date
    ? raw.getTime()
    : typeof raw === 'number'
      ? (raw < 1e12 ? raw * 1000 : raw)
      : typeof raw === 'string'
        ? Date.parse(raw)
        : Number.NaN

  if (!Number.isFinite(ts))
    return false
  return now - ts > RECORD_TTL_MS
}

interface RateLimitBucket {
  count: number
  resetAt: number
}

/** 内存固定窗口限流：够挡住凭据 URL 的批量刷新，不引 @fastify/rate-limit */
export function createRateLimiter(max: number, windowMs: number) {
  const buckets = new Map<string, RateLimitBucket>()
  /** 每隔一个窗口清一次过期桶；桶数异常增长时也强制清一次，避免被 IP 洪水撑爆内存 */
  const MAX_BUCKETS = 10_000
  let nextSweepAt = 0

  const sweep = (now: number) => {
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now)
        buckets.delete(key)
    }
    nextSweepAt = now + windowMs
  }

  return {
    /** true = 放行 */
    hit(key: string, now = Date.now()): boolean {
      if (now >= nextSweepAt || buckets.size > MAX_BUCKETS)
        sweep(now)

      const bucket = buckets.get(key)
      if (!bucket || bucket.resetAt <= now) {
        buckets.set(key, { count: 1, resetAt: now + windowMs })
        return true
      }
      if (bucket.count >= max)
        return false
      bucket.count += 1
      return true
    },
    get size(): number {
      return buckets.size
    },
  }
}

export interface NormalizeForwardOptions {
  /** 内层合并转发的 resId → `ForwardMultiple.id`（uuid）。查不到就退化成死文本 */
  resolveForwardUuid?: (resId: string) => string | undefined
}

/** 站内私聊/群里的查看页链接，和 TG 按钮指向的是同一个页面 */
function nestedForwardLink(uuid: string): ChatRecordMessageLink {
  return { label: NESTED_FORWARD_LABEL, url: `/chatRecord?uuid=${encodeURIComponent(uuid)}` }
}

function decodeXmlBasicEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, '\'')
    .replace(/&amp;/g, '&')
}

function isForwardJsonCard(parsed: unknown): parsed is Record<string, any> {
  if (!isRecord(parsed))
    return false
  const type = String(parsed.type ?? '').trim().toLowerCase()
  const app = String(parsed.app ?? '').trim().toLowerCase()
  return type === 'forward' || app === 'com.tencent.multimsg'
}

/**
 * 从一段里挖出「内层合并转发」的句柄。
 *
 * 支持形状：
 *  - 线上 QQ 的 json 段：`{ type: 'forward', resId }` 或 `{ app: 'com.tencent.multimsg', meta: { detail: { resid } } }`；
 *  - 线上 QQ 的 xml 段：`action="viewMultiMsg"` + `m_resid="..."`；
 *  - 我方 `processNestedForward` 改写后的形状：`{ type: 'forward', uuid }`（uuid 已落库）。
 */
function extractNestedForward(
  segment: Record<string, any>,
  payload: Record<string, any>,
): { uuid: string, resId: string, fileName?: string } | null {
  const sources: Record<string, any>[] = []
  const parsed = parseJsonPayload(payload.data)
  if (isRecord(parsed)) {
    sources.push(parsed)
    if (isRecord(parsed.meta)) {
      sources.push(parsed.meta)
      if (isRecord(parsed.meta.detail))
        sources.push(parsed.meta.detail)
    }
  }
  sources.push(payload, segment)

  const pick = (keys: string[]): string => {
    for (const source of sources) {
      for (const key of keys) {
        const value = source?.[key]
        if (typeof value === 'string' && value.trim())
          return value.trim()
      }
    }
    return ''
  }

  const uuid = pick(['uuid'])
  let resId = pick(['resId', 'resid', 'res_id'])
  let fileName = pick(['fileName', 'filename', 'm_fileName'])

  if (!uuid && !resId) {
    const rawXml = typeof payload.data === 'string'
      ? payload.data
      : typeof segment.data === 'string'
        ? segment.data
        : ''
    if (rawXml && /\baction\s*=\s*(?:"viewMultiMsg"|'viewMultiMsg')/i.test(rawXml)) {
      const resMatch = rawXml.match(/\bm_resid\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      resId = decodeXmlBasicEntities((resMatch?.[1] ?? resMatch?.[2] ?? '').trim())
      if (!fileName) {
        const fileMatch = rawXml.match(/\bm_fileName\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
        fileName = decodeXmlBasicEntities((fileMatch?.[1] ?? fileMatch?.[2] ?? '').trim())
      }
    }
  }

  if (!uuid && !resId)
    return null
  return { uuid, resId, ...(fileName ? { fileName } : {}) }
}

function isNestedForwardSegment(segment: Record<string, any>, payload: Record<string, any>): boolean {
  const type = typeof segment.type === 'string' ? segment.type : ''
  if (type === 'forward')
    return true
  if (type === 'xml') {
    const rawXml = typeof payload.data === 'string' ? payload.data : ''
    return Boolean(rawXml && /\baction\s*=\s*(?:"viewMultiMsg"|'viewMultiMsg')/i.test(rawXml))
  }
  if (type === 'json' || type === 'markdown') {
    const parsed = parseJsonPayload(payload.data)
    return isForwardJsonCard(parsed)
  }
  return false
}

/** `payload.data` 可能是 JSON 字符串，也可能已经是对象 */
function parseJsonPayload(raw: unknown): unknown {
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text.startsWith('{'))
      return null
    try {
      return JSON.parse(text)
    }
    catch {
      return null
    }
  }
  return isRecord(raw) ? raw : null
}

/**
 * 把 `get_forward_msg` 的节点（`ForwardMessage`：`{ user_id, nickname, time, message }`）
 * 归一成查看页能直接渲染的形状。图片只保留可用的 URL —— NapCatAdapter 在
 * `getForwardMsg` 里已经做过一次媒体补全，拿不到 URL 的图片退化成 `[图片]`。
 *
 * 内层合并转发（转发里再套转发）以前只剩一句死文本 `[转发消息]`，`processNestedForward`
 * 明明已经把 uuid 写进 JSON 了却没被用上；现在按 uuid（或 resId 反查到的 uuid）给一条
 * 可点链接 `[嵌套转发消息] → /chatRecord?uuid=...`。
 */
export function normalizeForwardNodes(nodes: unknown, options: NormalizeForwardOptions = {}): ChatRecordMessage[] {
  if (!Array.isArray(nodes))
    return []

  const out: ChatRecordMessage[] = []
  nodes.forEach((node, index) => {
    if (!isRecord(node))
      return

    const segments = Array.isArray(node.message)
      ? node.message
      : Array.isArray(node.content)
        ? node.content
        : []

    const texts: string[] = []
    const images: string[] = []
    const links: ChatRecordMessageLink[] = []

    for (const segment of segments) {
      if (typeof segment === 'string') {
        texts.push(segment)
        continue
      }
      if (!isRecord(segment))
        continue

      const type = typeof segment.type === 'string' ? segment.type : ''
      const payload: Record<string, any> = isRecord(segment.data) ? segment.data : segment

      switch (type) {
        case 'text':
          texts.push(String(payload.text ?? ''))
          break
        case 'at': {
          const name = String(payload.userName ?? '').trim()
            || String(payload.text ?? '').replace(/^@/, '').trim()
            || String(payload.qq ?? payload.userId ?? '')
          texts.push(name ? `@${name}` : '@')
          break
        }
        case 'image':
        case 'mface': {
          const url = toImageUrl(payload.url) || toImageUrl(segment.url)
          if (url)
            images.push(url)
          else
            texts.push('[图片]')
          break
        }
        case 'face':
        case 'sface':
          texts.push('[表情]')
          break
        case 'record':
          texts.push('[语音]')
          break
        case 'video':
          texts.push('[视频]')
          break
        case 'file':
          texts.push(`[文件${payload.name ? `: ${payload.name}` : ''}]`)
          break
        case 'forward': {
          // 内层合并转发：能拿到 uuid（落库过）就给可点链接；若有内联展开的 content/nodes，直接展开渲染；拿不到才退回死文本
          const nested = extractNestedForward(segment, payload)
          const uuid = nested?.uuid || (nested?.resId ? options.resolveForwardUuid?.(nested.resId) ?? '' : '')
          const inlineNodes = Array.isArray(payload.content)
            ? payload.content
            : Array.isArray(payload.nodes)
              ? payload.nodes
              : Array.isArray(segment.content)
                ? segment.content
                : Array.isArray(segment.nodes)
                  ? segment.nodes
                  : null

          if (uuid) {
            texts.push(NESTED_FORWARD_LABEL)
            links.push(nestedForwardLink(uuid))
          }

          if (inlineNodes && inlineNodes.length > 0) {
            const expanded = normalizeForwardNodes(inlineNodes, options)
            if (expanded.length > 0) {
              const lines = expanded
                .map(item => [item.senderName ? `${item.senderName}:` : '', item.text].filter(Boolean).join(' '))
                .filter(Boolean)
              if (lines.length > 0) {
                const prefix = texts.length > 0 && !texts[texts.length - 1]?.endsWith('\n') ? '\n' : ''
                texts.push(`${prefix}${lines.join('\n')}`)
              }
              for (const item of expanded) {
                images.push(...item.images)
                if (item.links?.length)
                  links.push(...item.links)
              }
              break
            }
          }

          if (!uuid) {
            texts.push('[转发消息]')
          }
          break
        }
        case 'json':
        case 'markdown': {
          const parsed = parseJsonPayload(payload.data)
          const nested = isForwardJsonCard(parsed) ? extractNestedForward(segment, payload) : null
          const uuid = nested?.uuid || (nested?.resId ? options.resolveForwardUuid?.(nested.resId) ?? '' : '')
          if (uuid) {
            texts.push(NESTED_FORWARD_LABEL)
            links.push(nestedForwardLink(uuid))
            break
          }
          texts.push('[卡片消息]')
          break
        }
        case 'xml': {
          const nested = extractNestedForward(segment, payload)
          const uuid = nested?.uuid || (nested?.resId ? options.resolveForwardUuid?.(nested.resId) ?? '' : '')
          if (uuid) {
            texts.push(NESTED_FORWARD_LABEL)
            links.push(nestedForwardLink(uuid))
            break
          }
          texts.push('[卡片消息]')
          break
        }
        default:
          if (typeof payload.text === 'string' && payload.text.trim())
            texts.push(payload.text)
          break
      }
    }

    // 纯图片节点不能退到 `raw_message`（那是 CQ 码串），否则图片上方会多出一行
    // `[CQ:image,file=...,url=...]`；占位符同理，只在没有图片时出现。
    const joinedText = texts.join('').trim()
    const fallbackText = typeof node.raw_message === 'string' ? stripCqCodes(node.raw_message) : ''
    const text = images.length > 0
      ? joinedText
      : (joinedText || fallbackText || '[空消息]')

    out.push({
      id: String(node.seq ?? node.message_id ?? node.id ?? `node-${index}`),
      senderId: toSenderKey(node.user_id ?? node.senderId ?? ''),
      senderName: String(node.nickname ?? node.userName ?? node.sender_name ?? '').trim(),
      time: Number(node.time) > 0 ? Number(node.time) * 1000 : Date.now(),
      text,
      images,
      ...(links.length > 0 ? { links } : {}),
    })
  })

  return out
}

/**
 * 解析这条记录该用哪个运行时实例去取正文。
 *
 * 优先读关系查询带出来的 `fromPair.instanceId`；关系缺失时再按 `fromPairId`
 * 显式查 `ForwardPair`。**绝不回退到 0** —— 多 QQ 部署里 0 号实例的 NapCat
 * 拿不到别的账号的 ResID，只会静默返回空内容。
 */
export async function resolveForwardInstanceId(entry: any): Promise<number | null> {
  const related = Number((entry as any)?.fromPair?.instanceId)
  if (Number.isFinite(related))
    return related

  const pairId = Number((entry as any)?.fromPairId)
  if (!Number.isFinite(pairId))
    return null

  const pair = await db.query.forwardPair.findFirst({
    where: eq(schema.forwardPair.id, pairId),
  })
  const instanceId = Number((pair as any)?.instanceId)
  return Number.isFinite(instanceId) ? instanceId : null
}

/**
 * 正文不落库：每次（缓存未命中时）都用 `ForwardMultiple.resId` 现取。
 *
 * `NapCatAdapter.getForwardMsg` 自带 8s 预算、120s 缓存和并发合并；超时 / ResID
 * 失效统一返回 `[]`（异常在适配器内部被吞掉），所以空数组必须当成“取不到”而不是
 * “没有内容”，给页面一个 `reason` 去显示「内容已过期或无法获取」。
 */
/**
 * 把这一页里出现的**内层**合并转发 resId 一次性翻成 uuid（`ForwardMultiple.id`）。
 *
 * `processNestedForward` 在转发时已经为内层 resId 插了一行，所以这里基本都能命中；
 * 命不中（比如内层是订阅前的老转发）就返回空的解析器，页面退化成 `[转发消息]` 死文本。
 * 查询失败只 warn 不抛：翻不出 uuid 不该让整页 500。
 */
async function resolveNestedForwardUuids(nodes: unknown, fromPairId?: number): Promise<NormalizeForwardOptions> {
  const resIds = new Map<string, string>()
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (!isRecord(node))
      continue
    const segments = Array.isArray(node.message)
      ? node.message
      : Array.isArray(node.content)
        ? node.content
        : []
    for (const segment of segments) {
      if (!isRecord(segment))
        continue
      const payload: Record<string, any> = isRecord(segment.data) ? segment.data : segment
      if (!isNestedForwardSegment(segment, payload))
        continue
      const nested = extractNestedForward(segment, payload)
      if (nested?.resId && !resIds.has(nested.resId))
        resIds.set(nested.resId, nested.fileName || '')
    }
  }

  const index = new Map<string, string>()
  for (const [resId, fileName] of [...resIds.entries()].slice(0, MAX_NESTED_FORWARD_LOOKUPS)) {
    try {
      const row = await db.query.forwardMultiple.findFirst({
        where: eq(schema.forwardMultiple.resId, resId),
      })
      let uuid = String((row as any)?.id ?? '').trim()
      if (!uuid && fromPairId !== undefined && Number.isFinite(fromPairId) && typeof (db as any).insert === 'function') {
        const inserted = await (db as any).insert(schema.forwardMultiple).values({
          resId,
          fileName: fileName || '',
          fromPairId,
        }).returning()
        uuid = String(inserted?.[0]?.id ?? '').trim()
      }
      if (uuid)
        index.set(resId, uuid)
    }
    catch (error) {
      logger.warn(error, `[ChatRecord] failed to resolve nested forward resId=${resId}`)
    }
  }

  return { resolveForwardUuid: resId => index.get(resId) }
}

async function loadForwardMessages(
  entry: any,
  instance: any,
  instanceId: number,
): Promise<{ messages: ChatRecordMessage[], reason?: string }> {
  const cached = forwardViewCache.get(entry.id)
  if (cached)
    return { messages: cached }

  const qqClient = instance?.qqClient
  if (!qqClient || typeof qqClient.getForwardMsg !== 'function') {
    logger.warn(`[ChatRecord] instance ${instanceId} has no qqClient (resId=${entry.resId})`)
    return { messages: [], reason: 'qq-client-unavailable' }
  }

  try {
    logger.info(`[ChatRecord] fetching forward messages: instance=${instanceId} resId=${entry.resId}`)
    const nodes = await qqClient.getForwardMsg(
      entry.resId,
      entry.fileName || undefined,
      { timeoutMs: FETCH_TIMEOUT_MS },
    )
    const rawPairId = (entry as any)?.fromPairId ?? (entry as any)?.fromPair?.id
    const fromPairId = rawPairId !== undefined && rawPairId !== null && rawPairId !== '' ? Number(rawPairId) : undefined
    const nestedOptions = await resolveNestedForwardUuids(
      nodes,
      Number.isFinite(fromPairId) ? fromPairId : undefined,
    )
    const messages = normalizeForwardNodes(nodes, nestedOptions)
    if (messages.length > 0) {
      forwardViewCache.set(entry.id, messages)
      return { messages }
    }

    // NapCat 超时 / ResID 失效都会走到这里（适配器把异常吞成 []）
    logger.warn(`[ChatRecord] get_forward_msg returned no messages (instance=${instanceId} resId=${entry.resId})`)
    return { messages: [], reason: 'content-unavailable' }
  }
  catch (error) {
    logger.warn(error, `[ChatRecord] get_forward_msg failed (instance=${instanceId} resId=${entry.resId})`)
    return { messages: [], reason: 'fetch-failed' }
  }
}

function renderPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<title>合并转发</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
:root{
  --fallback-bg:#0e1621;--fallback-bg-2:#17212b;--fallback-text:#f5f5f5;--fallback-hint:#7d8b99;
  --fallback-link:#64b5ef;--fallback-button:#5288c1;--fallback-button-text:#fff;
  --bg:var(--tg-theme-bg-color,var(--fallback-bg));
  --bg-2:var(--tg-theme-secondary-bg-color,var(--fallback-bg-2));
  --text:var(--tg-theme-text-color,var(--fallback-text));
  --hint:var(--tg-theme-hint-color,var(--fallback-hint));
  --link:var(--tg-theme-link-color,var(--fallback-link));
  --button:var(--tg-theme-button-color,var(--fallback-button));
  --button-text:var(--tg-theme-button-text-color,var(--fallback-button-text));
}
@media (prefers-color-scheme: light){
  :root{--fallback-bg:#fff;--fallback-bg-2:#f1f1f1;--fallback-text:#111;--fallback-hint:#707579;--fallback-link:#2481cc;--fallback-button:#3390ec;--fallback-button-text:#fff}
}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{background:var(--bg);color:var(--text);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased;padding:0 12px calc(24px + env(safe-area-inset-bottom))}
.top{padding:16px 4px 10px;position:sticky;top:0;background:var(--bg);z-index:2}
.title{font-size:17px;font-weight:600}
.subtitle{font-size:13px;color:var(--hint);margin-top:2px}
.status{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;min-height:45vh;text-align:center;color:var(--hint);padding:24px 12px}
.status p{margin:0;max-width:32em}
.status .error{color:#ff6b6b}
.spinner{width:26px;height:26px;border-radius:50%;border:3px solid var(--bg-2);border-top-color:var(--link);animation:spin .9s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.retry{margin-top:4px;border:0;border-radius:9px;background:var(--button);color:var(--button-text);font-size:14px;font-weight:600;padding:9px 20px;cursor:pointer}
.list{display:flex;flex-direction:column;gap:8px;padding-bottom:8px}
.msg{background:var(--bg-2);border-radius:12px;padding:10px 12px}
.msg-head{display:flex;align-items:center;gap:8px;min-height:22px}
.avatar{flex:0 0 24px;width:24px;height:24px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-size:12px;font-weight:600;color:#fff;background:#5288c1}
.who{font-size:13px;font-weight:600;color:var(--link);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.time{margin-left:auto;font-size:11px;color:var(--hint);white-space:nowrap}
.text{margin-top:6px;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;font-size:15px}
.text.muted{color:var(--hint)}
.forward-link{display:inline-block;margin-top:6px;color:var(--link);font-size:14px;text-decoration:none;border-bottom:1px dashed currentColor;word-break:break-all}
.pic{display:block;max-width:100%;max-height:60vh;border-radius:10px;margin-top:8px;background:#0001;cursor:zoom-in}
</style>
</head>
<body>
<header class="top">
  <div class="title">合并转发</div>
  <div class="subtitle" id="subtitle">加载中…</div>
</header>
<main>
  <div class="status" id="status"><div class="spinner"></div><p>正在加载消息…</p></div>
  <div class="list" id="list" hidden></div>
</main>
<script>
(function () {
  var tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  var statusEl = document.getElementById('status');
  var listEl = document.getElementById('list');
  var subtitleEl = document.getElementById('subtitle');
  var requestId = 0;

  function applyTheme(params) {
    var map = {
      bg_color: '--tg-theme-bg-color',
      secondary_bg_color: '--tg-theme-secondary-bg-color',
      text_color: '--tg-theme-text-color',
      hint_color: '--tg-theme-hint-color',
      link_color: '--tg-theme-link-color',
      button_color: '--tg-theme-button-color',
      button_text_color: '--tg-theme-button-text-color'
    };
    var styles = document.documentElement.style;
    Object.keys(map).forEach(function (key) {
      if (params && params[key]) styles.setProperty(map[key], params[key]);
    });
  }

  function initTelegram() {
    if (!tg) return;
    try {
      applyTheme(tg.themeParams || {});
      tg.ready();
      tg.expand();
      if (tg.onEvent) tg.onEvent('themeChanged', function () { applyTheme(tg.themeParams || {}); });
      if (tg.disableVerticalSwipes) tg.disableVerticalSwipes();
    } catch (e) { /* 非 TG 浏览器打开时保持 CSS 兜底主题 */ }
  }

  function clear() {
    statusEl.hidden = false;
    statusEl.textContent = '';
    listEl.hidden = true;
    listEl.textContent = '';
  }

  function addRetry(onRetry) {
    var button = document.createElement('button');
    button.className = 'retry';
    button.type = 'button';
    button.textContent = '重试';
    button.addEventListener('click', onRetry);
    statusEl.appendChild(button);
  }

  function showLoading() {
    clear();
    var spinner = document.createElement('div');
    spinner.className = 'spinner';
    var text = document.createElement('p');
    text.textContent = '正在加载消息…';
    statusEl.appendChild(spinner);
    statusEl.appendChild(text);
    subtitleEl.textContent = '加载中…';
  }

  function showError(message) {
    clear();
    var text = document.createElement('p');
    text.className = 'error';
    text.textContent = message;
    statusEl.appendChild(text);
    addRetry(load);
    subtitleEl.textContent = '加载失败';
  }

  function showEmpty(message, retry) {
    clear();
    var text = document.createElement('p');
    text.textContent = message;
    statusEl.appendChild(text);
    if (retry) addRetry(load);
    subtitleEl.textContent = '暂无内容';
  }

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function formatTime(ms) {
    if (!ms) return '';
    var date = new Date(ms);
    if (isNaN(date.getTime())) return '';
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
      + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  }

  function avatarColor(key) {
    var hash = 0;
    for (var i = 0; i < key.length; i++) hash = ((hash << 5) - hash + key.charCodeAt(i)) | 0;
    var hue = Math.abs(hash) % 360;
    return 'hsl(' + hue + ', 48%, 48%)';
  }

  function openImage(url) {
    try {
      if (tg && tg.openLink) { tg.openLink(url); return; }
    } catch (e) { /* 忽略，走浏览器兜底 */ }
    window.open(url, '_blank', 'noopener');
  }

  function renderImage(url) {
    var img = document.createElement('img');
    img.className = 'pic';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.alt = '图片';
    img.src = url;
    img.addEventListener('click', function () { openImage(url); });
    img.addEventListener('error', function () {
      var fallback = document.createElement('div');
      fallback.className = 'text muted';
      fallback.textContent = '[图片加载失败]';
      if (img.parentNode) img.parentNode.replaceChild(fallback, img);
    });
    return img;
  }

  function renderMessage(message) {
    var card = document.createElement('article');
    card.className = 'msg';

    var head = document.createElement('div');
    head.className = 'msg-head';

    var avatar = document.createElement('span');
    avatar.className = 'avatar';
    var name = message.senderName || 'QQ 用户';
    avatar.textContent = (name || '?').slice(0, 1);
    avatar.style.background = avatarColor(String(message.senderId || name));

    var who = document.createElement('span');
    who.className = 'who';
    who.textContent = name;

    var time = document.createElement('time');
    time.className = 'time';
    time.textContent = formatTime(message.time);

    head.appendChild(avatar);
    head.appendChild(who);
    head.appendChild(time);
    card.appendChild(head);

    var links = Array.isArray(message.links) ? message.links : [];
    // 链接文字在 text 里也有一份（给不走 JS 的消费方），渲染时从正文里摘掉，避免重复两遍
    var displayText = String(message.text || '');
    links.forEach(function (link) {
      if (link && typeof link.label === 'string' && link.label) displayText = displayText.split(link.label).join('');
    });
    displayText = displayText.trim();

    if (displayText) {
      var text = document.createElement('div');
      text.className = 'text';
      text.textContent = displayText;
      card.appendChild(text);
    }

    // 内层合并转发：链到同一个查看页，只换 uuid（服务端已 encodeURIComponent）
    links.forEach(function (link) {
      if (!link || typeof link.url !== 'string' || link.url.indexOf('/chatRecord?uuid=') !== 0) return;
      var anchor = document.createElement('a');
      anchor.className = 'forward-link';
      anchor.href = link.url;
      anchor.textContent = String(link.label || '[嵌套转发消息]');
      card.appendChild(anchor);
    });

    (message.images || []).forEach(function (url) {
      card.appendChild(renderImage(url));
    });

    return card;
  }

  function render(data) {
    var messages = data && Array.isArray(data.messages) ? data.messages : [];
    if (messages.length === 0) {
      if (data && data.needFetch) {
        var reason = String(data.reason || '');
        var message = reason === 'content-unavailable' || reason === 'fetch-failed'
          ? '内容已过期或无法获取'
          : reason === 'qq-client-unavailable'
            ? 'QQ 客户端未连接，请稍后重试'
            : reason === 'instance-unresolved'
              ? '找不到对应的实例，请稍后重试'
              : '内容暂时无法获取，请稍后重试';
        showEmpty(message, true);
      }
      else {
        showEmpty('这段合并转发没有内容', false);
      }
      return;
    }

    clear();
    statusEl.hidden = true;
    listEl.hidden = false;
    subtitleEl.textContent = '共 ' + messages.length + ' 条';
    var fragment = document.createDocumentFragment();
    messages.forEach(function (message) { fragment.appendChild(renderMessage(message)); });
    listEl.appendChild(fragment);
  }

  function load() {
    var current = ++requestId;
    var params = new URLSearchParams(window.location.search);
    var uuid = params.get('tgWebAppStartParam') || params.get('uuid') || params.get('startapp') || '';
    if (!uuid) {
      showError('缺少查看参数（tgWebAppStartParam / uuid / startapp）');
      return;
    }

    showLoading();
    fetch('/api/forward/' + encodeURIComponent(uuid), { headers: { accept: 'application/json' }, cache: 'no-store' })
      .then(function (response) {
        return response.json().catch(function () { return null; }).then(function (body) {
          if (!response.ok || !body || body.success === false) {
            var reason = (body && (body.message || body.error)) || ('HTTP ' + response.status);
            throw new Error(reason);
          }
          return body.data;
        });
      })
      .then(function (data) {
        if (current !== requestId) return;
        render(data);
      })
      .catch(function (error) {
        if (current !== requestId) return;
        showError('加载失败：' + (error && error.message ? error.message : String(error)));
      });
  }

  initTelegram();
  load();
})();
</script>
</body>
</html>`
}

export default async function (fastify: FastifyInstance) {
  const messageBridgeContext = createMessageBridgeContext(fastify)
  const limiter = createRateLimiter(RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW_MS)

  /** 凭据 URL 是公开的，按 IP 做兜底限流；超限直接 429 + retry-after */
  const allowRequest = (request: FastifyRequest, reply: FastifyReply): boolean => {
    const key = String((request as any).ip ?? (request as any).socket?.remoteAddress ?? 'unknown')
    if (limiter.hit(key))
      return true

    reply.header('retry-after', String(Math.ceil(RATE_LIMIT_WINDOW_MS / 1000)))
    reply.code(429).send(ApiResponse.error('请求过于频繁，请稍后再试'))
    return false
  }

  fastify.get('/api/forward/:uuid', async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store')
    reply.header('x-content-type-options', 'nosniff')

    if (!allowRequest(request, reply))
      return

    const { uuid } = request.params as { uuid?: string }
    const id = String(uuid ?? '').trim()

    if (!id || id.length > 128) {
      return reply.code(400).send(ApiResponse.error('uuid is required'))
    }

    try {
      const entry = await db.query.forwardMultiple.findFirst({
        where: eq(schema.forwardMultiple.id, id),
        with: { fromPair: true },
      })

      if (!entry) {
        return reply.code(404).send(ApiResponse.error('Forward record not found'))
      }

      if (isForwardRecordExpired(entry)) {
        return reply.code(410).send(ApiResponse.error('记录已过期'))
      }

      // 正文从不落库：拿到 resId 后按 fromPair 的实例现取
      const instanceId = await resolveForwardInstanceId(entry)
      if (instanceId === null) {
        logger.warn(`[ChatRecord] cannot resolve instance for forward record ${entry.id}`)
        return ApiResponse.success({
          id: entry.id,
          messages: [],
          needFetch: true,
          reason: 'instance-unresolved',
        })
      }

      const instance = messageBridgeContext.getInstance(instanceId)
      const { messages, reason } = await loadForwardMessages(entry, instance, instanceId)

      // 不返回 resId；senderId 已是不可逆分组键
      return ApiResponse.success({
        id: entry.id,
        messages,
        needFetch: messages.length === 0,
        ...(reason ? { reason } : {}),
      })
    }
    catch (error) {
      logger.error(error, `[ChatRecord] Failed to load forward record ${id}`)
      return reply.code(500).send(ApiResponse.error('Failed to load forward record'))
    }
  })

  const pageHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!allowRequest(request, reply))
      return

    reply.header('content-type', 'text/html; charset=utf-8')
    reply.header('cache-control', 'no-store')
    reply.header('x-content-type-options', 'nosniff')
    return renderPage()
  }

  registerDualRoute(fastify, '/chatRecord', '/ui/chatRecord', pageHandler)
}
