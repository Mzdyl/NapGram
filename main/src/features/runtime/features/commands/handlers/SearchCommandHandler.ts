import type { UnifiedMessage } from '@napgram/message-kit'
import type { ForwardMap } from '../../../runtime-types.js'
import type { CommandContext } from './CommandContext.js'
import { telegramSend } from '../../../../../shared/utils/index.js'
import { and, db, desc, eq, schema, sql } from '../../../capabilities/db.js'
import { getLogger } from '../../../capabilities/logging.js'
import { findPairByTGWithChatType } from '../utils/ForwardPairChatType.js'

const logger = getLogger('SearchCommandHandler')

const PAGE_SIZE = 10
const MAX_PAGE = 50
const SNIPPET_MAX_LEN = 100
const LABEL_MAX_LEN = 40

export interface SearchMessageRow {
  id: number
  tgChatId: bigint | number | string
  tgMsgId: bigint | number | string
  time: number
  nick?: string | null
  tgMessageText?: string | null
  brief?: string | null
}

export interface SearchQueryInput {
  instanceId: number
  tgChatId?: bigint
  qqChatType?: string
  qqRoomId?: bigint
  pattern: string
  limit: number
  offset: number
}

export interface SearchHandlerDeps {
  queryMessages?: (input: SearchQueryInput) => Promise<SearchMessageRow[]>
}

function toTgUserId(userId: string | number): string {
  const value = String(userId ?? '').trim()
  return value.includes(':') ? value : `tg:u:${value}`
}

export function escapeIlikePattern(keyword: string): string {
  return keyword.replace(/[\\%_]/g, '\\$&')
}

export function parseSearchArgs(args: string[]): { keyword: string, page: number } {
  const tokens = args.map(a => String(a ?? '').trim()).filter(Boolean)
  if (tokens.length >= 2) {
    const last = tokens[tokens.length - 1]!
    if (/^\d+$/.test(last)) {
      const num = Number(last)
      if (num >= 1 && num <= MAX_PAGE) {
        const keyword = tokens.slice(0, -1).join(' ')
        return { keyword, page: num }
      }
    }
  }
  return {
    keyword: tokens.join(' '),
    page: 1,
  }
}

function truncateLabel(text: string, maxLen: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxLen)
    return trimmed
  return `${trimmed.slice(0, Math.max(1, maxLen - 1))}…`
}

function formatTimestamp(rawTime: number): string {
  const num = Number(rawTime)
  if (!Number.isFinite(num) || num <= 0)
    return '未知时间'
  const ms = num > 1e12 ? num : num * 1000
  const date = new Date(ms)
  const formatter = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const parts = formatter.formatToParts(date)
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '00'
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
}

function buildSnippet(row: SearchMessageRow): string {
  const raw = String(row.tgMessageText || row.brief || '')
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (!collapsed)
    return '（无文本内容）'
  if (collapsed.length <= SNIPPET_MAX_LEN)
    return collapsed
  return `${collapsed.slice(0, SNIPPET_MAX_LEN)}…`
}

function buildJumpLink(tgChatId: bigint | number | string, tgMsgId: bigint | number | string): string | undefined {
  const chatIdStr = String(tgChatId ?? '')
  const msgIdStr = String(tgMsgId ?? '')
  if (!chatIdStr.startsWith('-100') || !msgIdStr || msgIdStr === '0')
    return undefined
  const bareChannelId = chatIdStr.slice(4)
  if (!/^\d+$/.test(bareChannelId))
    return undefined
  return `https://t.me/c/${bareChannelId}/${msgIdStr}`
}

async function defaultQueryMessages(input: SearchQueryInput): Promise<SearchMessageRow[]> {
  const keywordFilter = sql`(COALESCE("tgMessageText", '') ILIKE ${input.pattern} ESCAPE '\\' OR COALESCE("brief", '') ILIKE ${input.pattern} ESCAPE '\\' OR COALESCE("nick", '') ILIKE ${input.pattern} ESCAPE '\\')`
  const conditions = [
    eq(schema.message.instanceId, input.instanceId),
    keywordFilter,
  ]
  if (input.tgChatId !== undefined) {
    conditions.push(eq(schema.message.tgChatId, input.tgChatId))
  }
  if (input.qqChatType !== undefined) {
    conditions.push(eq(schema.message.qqChatType, input.qqChatType))
  }
  if (input.qqRoomId !== undefined) {
    conditions.push(eq(schema.message.qqRoomId, input.qqRoomId))
  }
  const whereClause = and(...conditions)

  return await db
    .select({
      id: schema.message.id,
      tgChatId: schema.message.tgChatId,
      tgMsgId: schema.message.tgMsgId,
      time: schema.message.time,
      nick: schema.message.nick,
      tgMessageText: schema.message.tgMessageText,
      brief: schema.message.brief,
    })
    .from(schema.message)
    .where(whereClause)
    .orderBy(desc(schema.message.time), desc(schema.message.id))
    .limit(input.limit)
    .offset(input.offset)
}

export class SearchCommandHandler {
  private readonly queryMessages: (input: SearchQueryInput) => Promise<SearchMessageRow[]>

  constructor(
    private readonly context: CommandContext,
    deps: SearchHandlerDeps = {},
  ) {
    this.queryMessages = deps.queryMessages ?? defaultQueryMessages
  }

  async execute(msg: UnifiedMessage, args: string[]): Promise<void> {
    if (msg.platform !== 'telegram')
      return

    // CRITICAL: pass empty args array so numeric `[页码]` is NEVER misparsed as threadId
    const threadId = this.context.extractThreadId(msg, [])
    const { keyword, page } = parseSearchArgs(args)

    if (!keyword) {
      await this.sendPlainText(msg.chat.id, '用法：/search <关键词> [页码]', threadId)
      return
    }

    const forwardMap = this.context.instance.forwardPairs as ForwardMap | undefined
    const pair = forwardMap
      ? await findPairByTGWithChatType(forwardMap, msg.chat.id, threadId, !threadId)
      : undefined

    let isGlobal = false
    if (!pair) {
      if (msg.chat.type === 'private') {
        if (!this.context.permissionChecker.isAdmin(toTgUserId(msg.sender.id))) {
          await this.sendPlainText(msg.chat.id, '❌ 私聊全局搜索仅限管理员使用', threadId)
          return
        }
        isGlobal = true
      }
      else {
        await this.sendPlainText(msg.chat.id, '❌ 当前聊天未绑定任何 QQ 聊天', threadId)
        return
      }
    }

    const escaped = escapeIlikePattern(keyword)
    const pattern = `%${escaped}%`
    const offset = (page - 1) * PAGE_SIZE

    try {
      const rows = await this.queryMessages({
        instanceId: this.context.instance.id,
        tgChatId: isGlobal ? undefined : BigInt(pair!.tgChatId),
        ...(isGlobal
          ? {}
          : {
              qqChatType: pair!.qqChatType,
              qqRoomId: BigInt(pair!.qqRoomId),
            }),
        pattern,
        limit: PAGE_SIZE + 1,
        offset,
      })

      const hasMore = rows.length > PAGE_SIZE
      const items = rows.slice(0, PAGE_SIZE)

      if (items.length === 0) {
        const pageSuffix = page > 1 ? `（第 ${page} 页）` : ''
        await this.sendPlainText(msg.chat.id, `🔍 未找到包含「${keyword}」的历史消息${pageSuffix}。`, threadId)
        return
      }

      const chatLabels = isGlobal ? this.buildChatLabelMap(forwardMap) : undefined
      const lines: string[] = [
        `🔍 搜索「${keyword}」（第 ${page} 页${hasMore ? '，还有更多' : ''}）`,
      ]

      for (let i = 0; i < items.length; i++) {
        const row = items[i]!
        const timeStr = formatTimestamp(row.time)
        const nick = truncateLabel(row.nick?.trim() || '未知', LABEL_MAX_LEN)
        const snippet = buildSnippet(row)
        const rawChatLabel = chatLabels?.get(String(row.tgChatId)) || String(row.tgChatId)
        const chatTag = isGlobal
          ? `[${truncateLabel(rawChatLabel, LABEL_MAX_LEN)}] `
          : ''
        const link = buildJumpLink(row.tgChatId, row.tgMsgId)
        const entry = `${offset + i + 1}. [${timeStr}] ${chatTag}${nick}: ${snippet}`
        lines.push(link ? `${entry}\n   ${link}` : entry)
      }

      if (hasMore && page < MAX_PAGE) {
        lines.push(`\n发送 /search ${keyword} ${page + 1} 查看下一页`)
      }

      await this.sendPlainText(msg.chat.id, lines.join('\n'), threadId)
    }
    catch (error) {
      logger.warn(error, `[search] Query failed for keyword="${keyword}"`)
      const message = error instanceof Error ? error.message : String(error)
      await this.sendPlainText(msg.chat.id, `❌ 搜索失败：${message}`, threadId)
    }
  }

  private buildChatLabelMap(forwardMap: ForwardMap | undefined): Map<string, string> {
    const map = new Map<string, string>()
    if (!forwardMap || typeof (forwardMap as any).getAll !== 'function')
      return map
    try {
      const pairs = (forwardMap as any).getAll() as Array<{
        tgChatId?: bigint | number | string
        qqDisplayName?: string | null
        qqRoomId?: bigint | number | string
      }>
      if (Array.isArray(pairs)) {
        for (const pair of pairs) {
          if (pair?.tgChatId === undefined || pair?.tgChatId === null)
            continue
          const key = String(pair.tgChatId)
          if (!map.has(key)) {
            map.set(key, pair.qqDisplayName?.trim() || String(pair.qqRoomId ?? key))
          }
        }
      }
    }
    catch (error) {
      logger.debug(error, '[search] Failed to build chat labels from forwardMap')
    }
    return map
  }

  private async sendPlainText(
    chatId: string | number | bigint,
    text: string,
    threadId?: bigint | number,
  ): Promise<void> {
    const params: Record<string, any> = {
      ...telegramSend.buildTelegramTextSendParams(threadId),
      linkPreview: { disable: true },
    }
    await this.context.tgBot.sendText(
      telegramSend.normalizeTelegramChatId(chatId),
      text,
      params,
    )
  }
}
