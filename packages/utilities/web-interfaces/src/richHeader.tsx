/** @jsx Html.createElement */
/** @jsxFrag Html.Fragment */
import type { FastifyInstance } from 'fastify'
import Html from '@kitajs/html'
import { env, getLogger, telemetry } from './web-deps.js'
import { formatDate } from './web-http.js'
import { createAdminQueryContext } from './runtime-context.js'
import { loadRichHeaderView, loadRichHeaderStrangerView } from './richHeaderProfile.js'
import type { RichHeaderView } from './richHeaderProfile.js'

const logger = getLogger('Rich Header')
void Html

/**
 * Telegram 生成网页预览的硬条件：页面必须同时有 `og:title` 与 `og:description`。
 *
 * 线上事故：apiKey 失效 / 群成员资料取不到时，兜底页只有
 * `<meta og:title content="1020864007">` + `<title>用户：1020864007</title>`，
 * 既没有 description 也没有 site_name —— 于是 `Forward` 侧 5 分钟内 5 次拿不到预览，
 * 直接放弃了昵称头。所以**每一条出口**（正常 / 降级 / 无 pair / 无 qqClient）都必须
 * 走同一套 OG 渲染，标题永远不是纯号码。
 */
const FALLBACK_NAME = 'QQ用户'
const FALLBACK_DESCRIPTION = 'QQ 会话'
const FALLBACK_SITE_NAME = 'QQ 用户'

function webEndpoint(): string {
  return String(env.WEB_ENDPOINT ?? '').replace(/\/+$/, '')
}

/**
 * 头像 URL：只有长得像 QQ 号才给。
 *
 * `/qqAvatar/:userId` 是 qlogo 的代理，userId 不是号码时它只会 404 —— 给 Telegram
 * 一个 404 的 `og:image` 会让预览降级成纯文字。拿不准就**省略**这个标签，让
 * title + description 单独把卡片撑起来。
 */
function avatarUrl(userId: unknown): string | null {
  const id = typeof userId === 'string' ? userId.trim() : ''
  if (!/^[1-9]\d{4,11}$/.test(id)) return null
  const endpoint = webEndpoint()
  return endpoint ? `${endpoint}/qqAvatar/${id}` : null
}

/** 预览第二行：身份 + 群号/QQ 号；什么都没有时给固定文案。 */
function describeView(view: RichHeaderView, userId: string): string {
  if (view.chatType === 'stranger') return `${FALLBACK_DESCRIPTION} · QQ ${userId}`
  if (view.isPrivate) return view.roomId ? `好友 · QQ ${view.roomId}` : `好友 · QQ ${userId}`
  const role = view.roleLabel || '群成员'
  return view.roomId ? `${role} · 群 ${view.roomId}` : role
}

/** 预览右上角的站点名：头衔优先，其次身份。 */
function siteNameOf(view: RichHeaderView): string {
  if (view.chatType === 'stranger') return FALLBACK_SITE_NAME
  if (view.isPrivate) return '好友'
  const roleLabel = view.roleLabel || '群成员'
  return view.title ? `${roleLabel}「${view.title}」` : roleLabel
}

interface RichHeaderOg {
  title: string
  description: string
  siteName: string
  image: string | null
  pageTitle: string
}

function ogFromView(view: RichHeaderView, userId: string): RichHeaderOg {
  return {
    title: view.displayName || FALLBACK_NAME,
    description: describeView(view, userId),
    siteName: siteNameOf(view),
    image: avatarUrl(userId),
    pageTitle: `${view.identityLabel}：${view.displayName || FALLBACK_NAME}`,
  }
}

function ogFallback(userId: string): RichHeaderOg {
  return {
    title: FALLBACK_NAME,
    description: FALLBACK_DESCRIPTION,
    siteName: FALLBACK_SITE_NAME,
    image: avatarUrl(userId),
    pageTitle: FALLBACK_SITE_NAME,
  }
}

/**
 * apiKey → pair 的索引。
 *
 * 只用 `forwardPairs.getAll()` 是不够的：`ForwardMap.getAll()` 返回的是 `byQQ.values()`，
 * 而 `byQQ` 以 `chatType:qqRoomId` 为键 —— **同一个 QQ 群绑了多个 TG 话题**时，
 * 后写入的那条会把前面的记录覆盖掉，被覆盖那条的 `apiKey` 在 `getAll()` 里根本看不见
 * （线上 7 个 apiKey 查不到配对就是这么来的）。所以这里把 `byQQ` / `byTG` 两张表都翻一遍，
 * 并且大小写/空白都归一化后比较（apiKey 是 uuid，大小写不敏感）。
 */
function normalizeApiKey(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function collectPairRecords(instance: any): any[] {
  const map = instance?.forwardPairs
  if (!map) return []

  const records: any[] = []
  const push = (record: any) => {
    if (record && typeof record === 'object' && !records.includes(record)) records.push(record)
  }

  if (Array.isArray(map)) {
    map.forEach(push)
    return records
  }

  if (typeof map.getAll === 'function') {
    try {
      const all = map.getAll()
      if (Array.isArray(all)) all.forEach(push)
    }
    catch (error) {
      logger.warn(`[richHeader] forwardPairs.getAll() threw: ${error}`)
    }
  }

  // `byQQ` 丢记录、`byTG` 不丢：两张表都读，才能覆盖"同群多话题"的绑定。
  for (const key of ['byQQ', 'byTG', 'records', 'pairs'] as const) {
    const value = (map as any)[key]
    if (value instanceof Map) value.forEach((record: any) => push(record))
    else if (Array.isArray(value)) value.forEach(push)
  }

  return records
}

function findPair(instances: any[], apiKey: unknown): { instance: any, record: any } | null {
  const wanted = normalizeApiKey(apiKey)
  if (!wanted) return null

  for (const instance of instances) {
    for (const record of collectPairRecords(instance)) {
      if (normalizeApiKey(record?.apiKey) === wanted)
        return { instance, record }
    }
  }
  return null
}

function countPairs(instances: any[]): number {
  return instances.reduce((total, instance) => total + collectPairRecords(instance).length, 0)
}

function renderHead(og: RichHeaderOg) {
  return (
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <meta property="og:type" content="profile" />
      <meta property="og:title" content={og.title} />
      <meta property="og:description" content={og.description} />
      <meta property="og:site_name" content={og.siteName} />
      {og.image && <meta property="og:image" content={og.image} />}
      <title>{og.pageTitle}</title>
    </head>
  )
}

/** 资料页（有 view）与兜底页共用的样式，避免两个出口的外观漂移。 */
function renderStyle() {
  return (
    <style>
      {`
          html, body {
            padding: 0;
            margin: 0;
            color: #303133;
          }

          * {
            box-sizing: border-box;
          }

          #app {
            display: flex;
            flex-direction: column;
            justify-content: center;
            align-items: center;
            gap: 20px;
          }

          #avatar, #card {
            width: 100%;
            max-width: 500px;
          }

          #card {
            padding: 0 20px;
            line-height: 1.8em;
          }

          .badge {
            border-radius: 0.5em;
            color: #fff;
            padding: 0 0.2em;
          }

          .badge-owner {
            background-color: #FDCE3A !important;
          }

          .badge-admin {
            background-color: #2FE1D8 !important;
          }

          .badge-member {
            background-color: #ADB5CA;
          }

          .badge-hasTitle {
            background-color: #D88BFF;
          }

          .secondary {
            color: #606266;
            font-size: small;
          }

          .detailItem {
            font-size: smaller;
            margin-top: 0.5em;
          }

          @media screen and (min-width: 900px) {
            #app {
              flex-direction: row;
              height: 100vh;
            }

            #avatar {
              width: 400px;
            }

            #card {
              width: fit-content;
            }
          }
        `}
    </style>
  )
}

/** 兜底页：资料取不到也要给 Telegram 一张完整卡片（title + description + site_name）。 */
function renderFallbackPage(userId: string) {
  const og = ogFallback(userId)
  return (
    <html lang="zh">
      {renderHead(og)}
      <body>
        <div id="app">
          {og.image && <img id="avatar" src={og.image} alt="头像" />}
          <div id="card">
            <div>
              <span class="badge badge-member">{FALLBACK_SITE_NAME}</span>
              {FALLBACK_NAME}
            </div>
            <div class="secondary">{userId}</div>
          </div>
        </div>
      </body>
    </html>
  )
}

function renderProfilePage(view: RichHeaderView, userId: string) {
  const og = ogFromView(view, userId)
  return (
    <html lang="zh">
      {renderHead(og)}
      <body>
        <div id="app">
          {og.image && <img id="avatar" src={og.image} alt="头像" />}
          <div id="card">
            <div>
              <span class={view.badgeClass}>{view.badgeText}</span>
              {view.displayName}
            </div>
            {view.card && (
              <div class="secondary">
                {view.nickname}
              </div>
            )}
            <div class="secondary">
              {userId}
              {view.qid && (
                <span style="padding-left: 1em">
                  QID:
                  {view.qid}
                </span>
              )}
              {view.email && <span style="padding-left: 1em">{view.email}</span>}
            </div>
            {view.location && <div class="secondary">{view.location}</div>}
            {view.birthday
              && (
                <div class="detailItem">
                  <div class="secondary">生日</div>
                  {view.birthday}
                </div>
              )}
            {!view.isPrivate && view.joinTime !== null && (
              <div class="detailItem">
                <div class="secondary">加入时间</div>
                {formatDate(view.joinTime * 1000)}
              </div>
            )}
            {!view.isPrivate && view.lastSentTime !== null && (
              <div class="detailItem">
                <div class="secondary">上次发言时间</div>
                {formatDate(view.lastSentTime * 1000)}
              </div>
            )}
            {view.regTimestamp > 0 && (
              <div class="detailItem">
                <div class="secondary">注册时间</div>
                {formatDate(view.regTimestamp * 1000)}
              </div>
            )}
          </div>
        </div>
      </body>
    </html>
  )
}

async function handler(adminContext: ReturnType<typeof createAdminQueryContext>, request: any, reply: any) {
  const params = request.params
  const userId = String(params.userId ?? '')

  try {
    const instances = (adminContext.listInstances() ?? []) as any[]
    const hit = findPair(instances, params.apiKey)

    reply.header('content-type', 'text/html; charset=utf-8')

    let view: RichHeaderView | null = null

    if (hit) {
      const { instance, record } = hit
      if (instance?.qqClient) {
        try {
          view = await loadRichHeaderView(instance.qqClient, {
            chatType: record.qqChatType,
            roomId: record.qqRoomId === undefined || record.qqRoomId === null ? '' : String(record.qqRoomId),
            userId,
          })
        }
        catch (error) {
          logger.warn(`[richHeader] Failed to load profile for userId=${userId}: ${error}`)
        }
      }
      else {
        logger.warn(`[richHeader] Pair found for apiKey=${params.apiKey} but its instance has no qqClient`)
      }
    }
    else {
      // apiKey 失效（重建配对换了 key / 旧链接 / 实例还没加载）时**不再**降级成纯号码页：
      // 任意一个在线实例的 qqClient 都能按 QQ 号查陌生人资料，卡片照样出得来。
      logger.warn(
        `[richHeader] Pair not found for apiKey=${params.apiKey} `
        + `(instances=${instances.length}, pairs=${countPairs(instances)}); falling back to stranger profile for userId=${userId}`,
      )
      const instance = instances.find((it: any) => it?.qqClient)
      if (instance?.qqClient) {
        try {
          view = await loadRichHeaderStrangerView(instance.qqClient, userId)
        }
        catch (error) {
          logger.warn(`[richHeader] Stranger fallback failed for userId=${userId}: ${error}`)
        }
      }
      else {
        logger.warn(`[richHeader] No instance with qqClient available for stranger fallback (userId=${userId})`)
      }
    }

    if (!view) {
      logger.warn(`[richHeader] Rendering fallback card for userId=${userId} (no profile available)`)
      return renderFallbackPage(userId)
    }

    if (view.degraded)
      logger.warn(`[richHeader] Rendering degraded card for userId=${userId} (source=${view.profileSource}, roomId=${view.roomId || '-'})`)

    return renderProfilePage(view, userId)
  }
  catch (e) {
    logger.error('Error:', e)
    telemetry.captureException(e, { scope: 'richHeader' })
    try {
      reply.status(500).send('Internal Server Error')
    }
    catch {}
  }
};

export default async function (fastify: FastifyInstance) {
  const adminContext = createAdminQueryContext(fastify)
  fastify.get('/richHeader/:apiKey/:userId', async (request, reply) => handler(adminContext, request, reply))
}
