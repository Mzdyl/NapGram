/** @jsx Html.createElement */
/** @jsxFrag Html.Fragment */
import type { FastifyInstance } from 'fastify'
import Html from '@kitajs/html'
import { env, getLogger, telemetry } from './web-deps.js'
import { formatDate } from './web-http.js'
import { createAdminQueryContext } from './runtime-context.js'
import { loadRichHeaderView } from './richHeaderProfile.js'
import type { RichHeaderView } from './richHeaderProfile.js'

const logger = getLogger('Rich Header')
void Html

async function handler(adminContext: ReturnType<typeof createAdminQueryContext>, request: any, reply: any) {
  const params = request.params

  try {
    const fallback = () => {
      return (
        <html lang="zh">
          <head>
            <meta charset="UTF-8" />
            <meta name="viewport" content="width=device-width, initial-scale=1.0" />
            <meta
              property="og:image"
              content={`${env.WEB_ENDPOINT}/qqAvatar/${params.userId}`}
            />
            <meta property="og:title" content={params.userId} />
            <title>
              用户：
              {params.userId}
            </title>
          </head>
          <body>
            <div>
              用户
              {params.userId}
            </div>
          </body>
        </html>
      )
    }

    let pairRecord: any
    let instance: any

    const instances = adminContext.listInstances()
    for (const inst of instances) {
      if (inst.forwardPairs) {
        const pairs = inst.forwardPairs.getAll()
        const found = pairs.find((p: any) => p.apiKey === params.apiKey)
        if (found) {
          pairRecord = found
          instance = inst
          break
        }
      }
    }

    if (!pairRecord || !instance || !instance.qqClient) {
      logger.warn(`[richHeader] Pair not found for apiKey=${params.apiKey}`)
      reply.header('content-type', 'text/html; charset=utf-8')
      return fallback()
    }

    const userId = params.userId

    let view: RichHeaderView | null
    try {
      view = await loadRichHeaderView(instance.qqClient, {
        chatType: pairRecord.qqChatType,
        roomId: pairRecord.qqRoomId.toString(),
        userId,
      })
    }
    catch (e) {
      logger.warn(`[richHeader] Failed to get info: ${e}`)
      reply.header('content-type', 'text/html; charset=utf-8')
      return fallback()
    }

    if (!view) {
      logger.warn(`[richHeader] No profile for userId=${userId} (chatType=${pairRecord.qqChatType ?? 'group'}, roomId=${pairRecord.qqRoomId})`)
      reply.header('content-type', 'text/html; charset=utf-8')
      return fallback()
    }

    reply.header('content-type', 'text/html; charset=utf-8')
    return (
      <html lang="zh">
        <head>
          <meta charset="UTF-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0" />
          <meta
            property="og:image"
            content={`${env.WEB_ENDPOINT}/qqAvatar/${params.userId}`}
          />
          {/*
            站点名只放中文化后的身份（`群主`/`管理员`/`成员`）：
            旧实现直接把 `view.role` 这个英文枚举（owner/admin/member）塞进来，
            Telegram 的网页预览上就出现了 `member`。私聊仍然是「好友」。
          */}
          {
            view.title
              ? <meta property="og:site_name" content={`${view.roleLabel}「${view.title}」`} />
              : <meta property="og:site_name" content={view.isPrivate ? '好友' : view.roleLabel} />
          }
          <meta property="og:title" content={view.displayName} />
          <title>
            {view.identityLabel}
            ：
            {view.displayName}
          </title>
          {/* language=CSS */}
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
        </head>
        <body>
          <div id="app">
            <img id="avatar" src={`${env.WEB_ENDPOINT}/qqAvatar/${params.userId}`} alt="头像" />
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
                {params.userId}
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
              <div class="detailItem">
                <div class="secondary">注册时间</div>
                {formatDate(view.regTimestamp * 1000)}
              </div>
            </div>
          </div>
        </body>
      </html>
    )
  }
  catch (e) {
    logger.error('Error:', e)
    telemetry.captureException(e, { scope: 'richHeader' })
    reply.status(500).send('Internal Server Error')
  }
};

export default async function (fastify: FastifyInstance) {
  const adminContext = createAdminQueryContext(fastify)
  fastify.get('/richHeader/:apiKey/:userId', async (request, reply) => handler(adminContext, request, reply))
}
