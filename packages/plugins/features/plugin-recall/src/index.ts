import { definePlugin } from '@napgram/sdk'
import type { PluginContext, PluginQqClientLike, PluginRuntimeInstance, PluginTgBotLike, PluginTgChatLike } from '@napgram/plugin-kit'
import type { RecallEvent } from '@napgram/message-kit'
import { and, db, eq, schema } from '@napgram/db-kit'
import { env, flags } from '@napgram/env-kit'
import { bindInstanceLifecycle } from '@napgram/plugin-kit'

const CONFIGURED_WORK_MODES = new Set(['personal', 'group', 'public'])

/**
 * 撤回留痕（tombstone）配置。
 *
 * - `recallTombstone=true`：QQ 侧撤回时，把对应的 TG 消息编辑成 `~~原文~~ 此消息已删除`
 *   （HTML 的 `<del>` 即删除线），聊天记录里保留一条“已删除”的痕迹。
 * - `recallTombstone=false`：恢复旧行为，整条删除 TG 消息。
 *
 * QQ 侧（TG 删除 → QQ）没有对应的留痕开关：NapCat / OneBot11 协议没有编辑已发送消息的
 * 能力（详见 README），因此 QQ 侧始终是整条撤回。
 */
export type RecallPluginConfig = {
  /** 是否在 TG 侧留痕（编辑为删除线 + 提示）而不是整条删除，默认 true */
  recallTombstone?: boolean
  /** 留痕提示文案，默认 `此消息已删除` */
  recallTombstonePlaceholder?: string
  /** 引用原文的最大字符数，0 表示不引用原文，默认 200 */
  recallTombstoneQuoteLimit?: number
}

const DEFAULT_RECALL_CONFIG: Required<RecallPluginConfig> = {
  recallTombstone: true,
  recallTombstonePlaceholder: '此消息已删除',
  recallTombstoneQuoteLimit: 200,
}

type RecallQqClient = PluginQqClientLike & {
  on: (event: 'recall', listener: (event: RecallEvent) => void | Promise<void>) => unknown
  off?: (event: 'recall', listener: (event: RecallEvent) => void | Promise<void>) => unknown
}

type RecallTgBot = PluginTgBotLike & {
  addDeletedMessageEventHandler: (handler: (update: any) => void | Promise<void>) => void
  removeDeletedMessageEventHandler: (handler: (update: any) => void | Promise<void>) => void
}

type RecallTgEditPayload = {
  chatId: number
  message: number
  text: string
  parseMode: 'html'
}

type RecallTgEditFn = (payload: RecallTgEditPayload) => Promise<unknown>

/**
 * 运行时能拿到的 TG chat 实际是 `TelegramChat`（包装类），它公开 `parent`（Telegram 客户端）
 * 而客户端内部持有 mtcute 的 `TelegramClient`。插件边界上只声明了 send/delete，
 * 所以编辑能力按“存在即用”的方式探测，见 {@link collectTgEditCandidates}。
 */
type RecallTgChat = PluginTgChatLike & {
  editMessage?: RecallTgEditFn
  parent?: {
    editMessage?: RecallTgEditFn
    client?: { editMessage?: RecallTgEditFn }
  }
  client?: { editMessage?: RecallTgEditFn }
}

type RecallNativeInstance = PluginRuntimeInstance & {
  id: number
  workMode?: string
  qqClient?: RecallQqClient | null
  tgBot?: RecallTgBot | null
}

type RecallInstanceBinding = {
  detach: () => Promise<void>
}

type RecallTombstoneOptions = {
  enabled: boolean
  placeholder: string
  quoteLimit: number
}

function hasConfiguredWorkMode(instance: PluginRuntimeInstance): boolean {
  return CONFIGURED_WORK_MODES.has(String(instance.workMode || '').trim())
}

function recallEventChatType(event: RecallEvent): 'private' | 'group' {
  return (event as any).chatType === 'private' ? 'private' : 'group'
}

function toBigIntValue(value: unknown): bigint | undefined {
  if (value === null || value === undefined) {
    return undefined
  }

  try {
    if (typeof value === 'bigint') {
      return value
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return BigInt(value)
    }
    if (typeof value === 'string' && value.trim()) {
      return BigInt(value)
    }

    const text = (value as any)?.toString?.()
    if (typeof text === 'string' && /^-?\d+$/.test(text.trim())) {
      return BigInt(text.trim())
    }
  }
  catch {
    return undefined
  }

  return undefined
}

function normalizeTelegramDeleteUpdate(update: any): { chatId: bigint, messageIds: bigint[] } | undefined {
  const chatId = toBigIntValue(
    update?.channelId
      ?? update?.chatId
      ?? update?.peer?.channelId
      ?? update?.peer?.chatId
      ?? update?.peerId,
  )

  const rawMessageIds = update?.messageIds ?? update?.messages ?? update?.deletedIds
  if (!chatId || !Array.isArray(rawMessageIds)) {
    return undefined
  }

  const messageIds = rawMessageIds
    .map(toBigIntValue)
    .filter((id): id is bigint => id !== undefined)

  if (!messageIds.length) {
    return undefined
  }

  return { chatId, messageIds }
}

function normalizeRecallConfig(raw: unknown): Required<RecallPluginConfig> {
  const input = (raw && typeof raw === 'object') ? raw as RecallPluginConfig : {}

  const placeholder = typeof input.recallTombstonePlaceholder === 'string' && input.recallTombstonePlaceholder.trim()
    ? input.recallTombstonePlaceholder.trim()
    : DEFAULT_RECALL_CONFIG.recallTombstonePlaceholder

  const quoteLimitRaw = Number(input.recallTombstoneQuoteLimit)
  const quoteLimit = Number.isFinite(quoteLimitRaw) && quoteLimitRaw >= 0
    ? Math.floor(quoteLimitRaw)
    : DEFAULT_RECALL_CONFIG.recallTombstoneQuoteLimit

  return {
    recallTombstone: typeof input.recallTombstone === 'boolean'
      ? input.recallTombstone
      : DEFAULT_RECALL_CONFIG.recallTombstone,
    recallTombstonePlaceholder: placeholder,
    recallTombstoneQuoteLimit: quoteLimit,
  }
}

/**
 * 解析留痕开关。优先级：
 * 1. 插件配置里显式写的 `recallTombstone`（false 即可恢复整条删除）
 * 2. 实例 flags 上的 `DISABLE_DELETE_MESSAGE`（NapGram 里早已定义但一直没被消费的位）→ 留痕
 * 3. 默认值 true（TG 留痕、QQ 整条撤回）
 */
function resolveRecallTombstone(raw: unknown, instance: RecallNativeInstance): RecallTombstoneOptions {
  const config = normalizeRecallConfig(raw)
  const explicit = (raw && typeof raw === 'object') ? (raw as RecallPluginConfig).recallTombstone : undefined

  let enabled = config.recallTombstone
  if (typeof explicit !== 'boolean') {
    const flagBits = Number(instance.flags ?? 0)
    if (Number.isFinite(flagBits) && (flagBits & flags.DISABLE_DELETE_MESSAGE) !== 0) {
      enabled = true
    }
  }

  return {
    enabled,
    placeholder: config.recallTombstonePlaceholder,
    quoteLimit: config.recallTombstoneQuoteLimit,
  }
}

function escapeTgHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function sanitizeTombstoneSource(value: unknown): string {
  if (typeof value !== 'string') {
    return ''
  }
  return value.replace(/\s+/g, ' ').trim()
}

function truncateTombstoneSource(text: string, limit: number): string {
  if (!text || limit <= 0) {
    return ''
  }

  const chars = Array.from(text)
  if (chars.length <= limit) {
    return text
  }
  return `${chars.slice(0, limit).join('').trimEnd()}…`
}

/**
 * 原文优先级：`tgMessageText`（正是当初发到 TG 的那段文本）→ `brief`（QQ 侧摘要，最多 50 字）。
 * 两者都取不到时只输出提示语，即 `此消息已删除`。
 */
function pickTombstoneSource(record: { tgMessageText?: unknown, brief?: unknown } | null | undefined): string {
  const fromTg = sanitizeTombstoneSource(record?.tgMessageText)
  if (fromTg) {
    return fromTg
  }
  return sanitizeTombstoneSource(record?.brief)
}

/** `~~原文~~ 此消息已删除`，TG 用 HTML 的 `<del>` 表示删除线 */
function buildTombstoneHtml(source: string, options: RecallTombstoneOptions): string {
  const quoted = truncateTombstoneSource(source, options.quoteLimit)
  const placeholder = escapeTgHtml(options.placeholder)
  return quoted ? `<del>${escapeTgHtml(quoted)}</del> ${placeholder}` : placeholder
}

function collectTgEditCandidates(chat: RecallTgChat): Array<{ label: string, owner: object, fn: RecallTgEditFn }> {
  const candidates: Array<{ label: string, owner: object, fn: RecallTgEditFn }> = []

  const push = (label: string, owner: any) => {
    const fn = owner?.editMessage
    if (typeof fn === 'function') {
      candidates.push({ label, owner, fn })
    }
  }

  push('chat.editMessage', chat)
  push('chat.parent.editMessage', chat.parent)
  push('chat.parent.client.editMessage', chat.parent?.client)
  push('chat.client.editMessage', chat.client)

  return candidates
}

/**
 * 把 TG 消息原地编辑成留痕。插件契约里没有编辑 API，因此按运行时对象图依次探测
 * （TelegramChat → Telegram 客户端 → mtcute TelegramClient），第一个存在的方法生效。
 */
async function editTgMessageToTombstone(
  ctx: PluginContext,
  chat: RecallTgChat,
  payload: RecallTgEditPayload,
): Promise<boolean> {
  const candidates = collectTgEditCandidates(chat)
  if (!candidates.length) {
    ctx.logger.debug('No TG edit API available on chat object, tombstone will fall back to deletion')
    return false
  }

  for (const candidate of candidates) {
    try {
      await candidate.fn.call(candidate.owner, payload)
      ctx.logger.info(`TG message ${payload.message} tombstoned via ${candidate.label}`)
      return true
    }
    catch (error) {
      ctx.logger.debug({ error, via: candidate.label }, 'TG tombstone edit attempt failed')
    }
  }

  return false
}

async function deleteTgMessage(
  ctx: PluginContext,
  tgBot: RecallTgBot,
  tgChatId: bigint,
  tgMsgId: bigint,
  cachedChat?: RecallTgChat,
): Promise<boolean> {
  try {
    const chat = cachedChat ?? await tgBot.getChat?.(Number(tgChatId)) as RecallTgChat | undefined
    if (!chat || typeof chat.deleteMessages !== 'function') {
      throw new Error('Telegram chat deleteMessages not available on instance')
    }
    await chat.deleteMessages([Number(tgMsgId)])
    ctx.logger.info(`TG message ${tgMsgId} deleted successfully`)
    return true
  }
  catch (error) {
    ctx.logger.error(error, 'Failed to delete TG message:')
    return false
  }
}

type RecallMessageRecord = {
  id: number
  tgChatId: bigint
  tgMsgId: bigint
  tgMessageText?: string | null
  brief?: string | null
}

async function handleQqRecallToTg(
  ctx: PluginContext,
  tgBot: RecallTgBot,
  record: RecallMessageRecord,
  tombstone: RecallTombstoneOptions,
): Promise<void> {
  if (tombstone.enabled) {
    const chat = await tgBot.getChat?.(Number(record.tgChatId)) as RecallTgChat | undefined
    if (chat) {
      const html = buildTombstoneHtml(pickTombstoneSource(record), tombstone)
      const tombstoned = await editTgMessageToTombstone(ctx, chat, {
        chatId: Number(record.tgChatId),
        message: Number(record.tgMsgId),
        text: html,
        parseMode: 'html',
      })

      if (tombstoned) {
        return
      }
      ctx.logger.warn(`TG message ${record.tgMsgId} could not be edited, falling back to deletion`)
      await deleteTgMessage(ctx, tgBot, record.tgChatId, record.tgMsgId, chat)
      return
    }
    ctx.logger.warn(`Telegram chat ${record.tgChatId} unavailable, falling back to deletion`)
  }

  await deleteTgMessage(ctx, tgBot, record.tgChatId, record.tgMsgId)
}

function createInstanceRecallBinding(
  ctx: PluginContext,
  instance: RecallNativeInstance,
  rawConfig: unknown,
): RecallInstanceBinding | null {
  const qqClient = instance.qqClient ?? undefined
  const tgBot = instance.tgBot ?? undefined

  if (!qqClient || !tgBot) {
    ctx.logger.debug({ instanceId: instance.id }, 'Recall plugin skipped: instance clients not ready')
    return null
  }

  if (typeof qqClient.on !== 'function' || typeof qqClient.off !== 'function') {
    ctx.logger.warn({ instanceId: instance.id }, 'Recall plugin skipped: QQ client does not expose recall events')
    return null
  }

  if (typeof tgBot.addDeletedMessageEventHandler !== 'function' || typeof tgBot.removeDeletedMessageEventHandler !== 'function') {
    ctx.logger.warn({ instanceId: instance.id }, 'Recall plugin skipped: Telegram client does not expose delete handlers')
    return null
  }

  const tombstone = resolveRecallTombstone(rawConfig, instance)

  const handleQQRecall = async (event: RecallEvent) => {
    try {
      if (!hasConfiguredWorkMode(instance)) {
        return
      }

      ctx.logger.info(`QQ message recalled: ${event.messageId}`)

      if (!env.ENABLE_AUTO_RECALL) {
        ctx.logger.debug('Auto recall is disabled, skipping TG message deletion')
        return
      }

      const qqChatType = recallEventChatType(event)
      const dbEntry = await db.query.message.findFirst({
        where: and(
          eq(schema.message.instanceId, instance.id),
          eq(schema.message.qqRoomId, BigInt(event.chatId)),
          eq(schema.message.qqChatType, qqChatType),
          eq(schema.message.seq, Number(event.messageId)),
        ),
      })

      if (!dbEntry) {
        ctx.logger.debug(`No corresponding TG message found for QQ message: ${event.messageId}`)
        return
      }

      // 已经处理过一次（例如 TG 删除 → QQ 撤回 → QQ 撤回回执），避免重复留痕/重复删除
      if ((dbEntry as any).ignoreDelete) {
        ctx.logger.debug(`TG message ${dbEntry.tgMsgId} already handled, skipping`)
        return
      }

      await handleQqRecallToTg(ctx, tgBot, dbEntry as unknown as RecallMessageRecord, tombstone)

      await db.update(schema.message)
        .set({ ignoreDelete: true })
        .where(eq(schema.message.id, dbEntry.id))
    }
    catch (error) {
      ctx.logger.error(error, 'Failed to handle QQ recall:')
    }
  }

  const handleTGDelete = async (update: any) => {
    try {
      if (!hasConfiguredWorkMode(instance)) {
        return
      }

      const normalized = normalizeTelegramDeleteUpdate(update)
      if (!normalized) {
        ctx.logger.debug('Invalid delete update: chatId/messageIds are missing or invalid')
        return
      }

      const { chatId, messageIds } = normalized
      ctx.logger.info(`TG messages deleted in ${chatId}: ${messageIds.join(', ')}`)

      if (!env.ENABLE_AUTO_RECALL) {
        ctx.logger.debug('Auto recall disabled, skipping QQ message recall')
        return
      }

      for (const tgMsgId of messageIds) {
        try {
          const dbEntry = await db.query.message.findFirst({
            where: and(
              eq(schema.message.instanceId, instance.id),
              eq(schema.message.tgChatId, chatId),
              eq(schema.message.tgMsgId, tgMsgId),
            ),
          })

          if (!dbEntry) {
            ctx.logger.debug(`No corresponding QQ message found for TG message: ${tgMsgId}`)
            continue
          }

          if (!dbEntry.seq) {
            ctx.logger.debug(`No seq found for TG message: ${tgMsgId}`)
            continue
          }

          // QQ 侧保持整条撤回：NapCat / OneBot11 没有编辑已发送消息的接口，
          // 无法像 TG 那样把原文改成删除线留痕。
          try {
            if (typeof qqClient.recallMessage !== 'function') {
              throw new Error('QQ client recallMessage API not available')
            }
            await qqClient.recallMessage(String(dbEntry.seq))
            ctx.logger.info(`QQ message ${dbEntry.seq} recalled after TG message ${tgMsgId} deleted`)
          }
          catch (error) {
            ctx.logger.warn(error, `Failed to recall QQ message ${dbEntry.seq}:`)
          }
        }
        catch (error) {
          ctx.logger.error(error, `Failed to process deleted TG message ${tgMsgId}:`)
        }
      }
    }
    catch (error) {
      ctx.logger.error(error, 'Failed to handle TG delete:')
    }
  }

  qqClient.on('recall', handleQQRecall)
  tgBot.addDeletedMessageEventHandler(handleTGDelete)

  ctx.logger.info(
    { instanceId: instance.id, recallTombstone: tombstone.enabled },
    'Recall plugin attached',
  )

  return {
    detach: async () => {
      qqClient.off?.('recall', handleQQRecall)
      tgBot.removeDeletedMessageEventHandler?.(handleTGDelete)
      ctx.logger.info({ instanceId: instance.id }, 'Recall plugin detached')
    },
  }
}

const plugin = definePlugin({
  id: 'recall',
  name: 'Recall Plugin',
  version: '2.1.0',
  author: 'NapGram Team',
  description: 'Synchronizes QQ and Telegram message recalls, leaving a tombstone on the Telegram side',

  defaultConfig: DEFAULT_RECALL_CONFIG,

  permissions: {
    instances: [],
  },

  install: async (ctx: PluginContext, config?: unknown) => {
    ctx.logger.info('Recall plugin installed')

    const rawConfig = config ?? ctx.config
    const bindings = new Map<number, RecallInstanceBinding>()

    const lifecycle = await bindInstanceLifecycle<RecallNativeInstance>(ctx, {
      attach: async (instance) => {
        const instanceId = Number(instance.id ?? 0)
        if (bindings.has(instanceId)) {
          return false
        }

        const binding = createInstanceRecallBinding(ctx, instance, rawConfig)
        if (!binding) {
          return false
        }

        bindings.set(instanceId, binding)
        return true
      },
      detach: async (instance) => {
        const instanceId = Number(instance.id ?? 0)
        const binding = bindings.get(instanceId)
        if (!binding) {
          return
        }

        await binding.detach()
        bindings.delete(instanceId)
      },
    })

    ctx.onUnload(async () => {
      await lifecycle.dispose()
      bindings.clear()
    })
  },
})

export default plugin
