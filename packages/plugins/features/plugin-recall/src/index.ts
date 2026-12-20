import { definePlugin } from '@napgram/sdk'
import type { PluginContext, PluginQqClientLike, PluginRuntimeInstance, PluginTgBotLike, PluginTgChatLike } from '@napgram/plugin-kit'
import type { RecallEvent } from '@napgram/message-kit'
import * as dbKit from '@napgram/db-kit'
import { and, db, eq, schema } from '@napgram/db-kit'
import { env, flags } from '@napgram/env-kit'
import { bindInstanceLifecycle } from '@napgram/plugin-kit'

const CONFIGURED_WORK_MODES = new Set(['personal', 'group', 'public'])

/**
 * 双向撤回同步。
 *
 * QQ 撤回 → TG 的取舍（验收标准：**被撤回的内容必须还看得见**）：
 *
 * 1. 原消息是**文字**：把 TG 消息编辑成「~~原文~~ 此消息已删除」。
 *    划线用 mtcute 的 `messageEntityStrike` 实体实现（`InputText = string | { text, entities }`，
 *    mtcute 的 `editMessage` **没有** `parseMode` 参数，传了会被忽略，
 *    `<del>` 会原样显示成字面量）。
 * 2. 原消息是**媒体**（图片 / 视频 / 文件 / 语音 / 贴纸 / 动图 …）：不能编辑成纯文本
 *    （TG 只允许改媒体消息的 caption，去掉媒体是不行的），所以**只改 caption**：
 *    `原 caption\n\n🗑️ 对方已撤回`；原 caption 为空则 caption 直接变成标记。
 * 3. 编辑失败（太旧 / 不是我们发的 / 权限不足 / 消息已被删）→ **不删除、不静默**，
 *    改成**回复原消息**发一条 `🗑️ 此消息已被撤回`（媒体用 `🗑️ 对方已撤回`），
 *    原文 / 原媒体一律保留。
 *
 * 任何情况下都不会「删掉内容只留一句提示」——只有显式配置 `recallTombstone: false`
 * 才会恢复旧的整条删除行为。
 *
 * TG 删除事件的入口是 mtcute dispatcher 的 `delete_message`，经
 * `Telegram.addDeletedMessageEventHandler` 转给本插件；事件里 `channelId` 只有频道/超级群
 * 才有（`updateDeleteChannelMessages`），私聊 / 普通群的 `updateDeleteMessages` 不带 peer，
 * 需要通过 `tgMsgId` 反查映射补齐。
 */
export type RecallPluginConfig = {
  /** 是否在 TG 侧留痕（编辑 / 补提示）而不是整条删除，默认 true */
  recallTombstone?: boolean
  /** 文字消息留痕提示文案，默认 `此消息已删除` */
  recallTombstonePlaceholder?: string
  /** 媒体消息撤回标记，默认 `🗑️ 对方已撤回`；含 `{type}` 时替换成媒体类型（图片/视频/文件…） */
  recallMediaMarker?: string
  /** 编辑失败或拿不到原文时补发的新消息文案，默认 `🗑️ 此消息已被撤回` */
  recallFallbackNotice?: string
}

const DEFAULT_RECALL_CONFIG: Required<RecallPluginConfig> = {
  recallTombstone: true,
  recallTombstonePlaceholder: '此消息已删除',
  recallMediaMarker: '🗑️ 对方已撤回',
  recallFallbackNotice: '🗑️ 此消息已被撤回',
}

type RecallQqClient = PluginQqClientLike & {
  uin?: number | bigint | string
  on: (event: 'recall', listener: (event: RecallEvent) => void | Promise<void>) => unknown
  off?: (event: 'recall', listener: (event: RecallEvent) => void | Promise<void>) => unknown
}

type RecallTgBot = PluginTgBotLike & {
  /** mtcute 的自身信息，用来区分 userbot 会话与 bot 会话，并校验原消息是不是我们发的 */
  me?: { id?: number, isBot?: boolean }
  client?: RecallTgClientLike
  getMessages?: RecallTgClientLike['getMessages']
  editMessage?: RecallTgEditFn
  sendText?: RecallTgClientLike['sendText']
  addDeletedMessageEventHandler: (handler: (update: any) => void | Promise<void>) => void
  removeDeletedMessageEventHandler: (handler: (update: any) => void | Promise<void>) => void
}

/** mtcute 的实体形状（划线用 `messageEntityStrike`），offset/length 是 UTF-16 码元 */
type RecallTgEntity = { _: string, offset: number, length: number }

/** `InputText = string | TextWithEntities`，`editMessage` / `sendText` 都接受它 */
type RecallTgInputText = string | { text: string, entities: RecallTgEntity[] }

type RecallTgWebPageMedia = {
  type: 'webpage'
  url: string
  size?: 'small' | 'large'
  required?: boolean
}

type RecallTgEditPayload = {
  chatId: number
  message: number
  text: RecallTgInputText
  media?: RecallTgWebPageMedia
  invertMedia?: boolean
}

type RecallTgEditFn = (payload: RecallTgEditPayload) => Promise<unknown>

/**
 * 运行时能拿到的 TG chat 实际是 `TelegramChat`（包装类），它公开 `parent`（Telegram 客户端）
 * 而客户端内部持有 mtcute 的 `TelegramClient`。插件边界上只声明了 send/delete，
 * 所以编辑 / 读消息 / 补发能力按“存在即用”的方式探测，见 {@link collectTgEditCandidates}。
 */
type RecallTgChat = PluginTgChatLike & {
  editMessage?: RecallTgEditFn
  parent?: {
    editMessage?: RecallTgEditFn
    client?: RecallTgClientLike
  }
  client?: RecallTgClientLike
}

/** mtcute 客户端上插件会用到的三个方法 */
type RecallTgClientLike = {
  editMessage?: RecallTgEditFn
  sendText?: (chatId: any, text: RecallTgInputText, params?: { replyTo?: number }) => Promise<unknown>
  getMessages?: (chatId: any, messageIds: any, fromReply?: boolean) => Promise<any>
}

type RecallNativeInstance = PluginRuntimeInstance & {
  id: number
  workMode?: string
  qqUin?: number | bigint | string
  qq?: { uin?: number | bigint | string | null } | null
  qqClient?: RecallQqClient | null
  tgBot?: RecallTgBot | null
  tgUserBot?: RecallTgBot | null
  forwardPairs?: {
    findByQQ?: (target: { type: string, id: string | number | bigint }) => { tgThreadId?: bigint | number | null } | undefined
    findByTG?: (tgChatId: string | number | bigint, tgThreadId?: bigint, allowFallback?: boolean) => unknown
    getAll?: () => any[]
  } | null
  on?: (event: string, listener: (...args: any[]) => void) => unknown
  off?: (event: string, listener: (...args: any[]) => void) => unknown
}

type RecallInstanceBinding = {
  detach: () => Promise<void>
}

type RecallTombstoneOptions = {
  enabled: boolean
  placeholder: string
  mediaMarker: string
  fallbackNotice: string
}

/** 最终对 TG 采取的动作，用于日志与测试断言 */
type RecallAction = 'tombstoned' | 'media-marked' | 'notice' | 'deleted' | 'untouched'

/** 动作 + 原因：全链路日志需要「最终动作」和「失败原因」同时可查 */
type RecallOutcome = {
  action: RecallAction
  /** 编辑成功走的哪条通道；失败时是最后一次尝试的通道 */
  via?: string
  /** 失败原因归类，便于线上按字段检索 */
  reason?: 'edit-failed' | 'no-content' | 'foreign-sender' | 'chat-unavailable' | 'notice-failed' | 'disabled' | 'already-deleted'
  /** 原始错误对象 */
  error?: unknown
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

/** `123` → `-100123`（mtcute 的 channel 标记形式），已标记的原样返回 */
function markChannelId(value: bigint): bigint {
  if (value > 0n) {
    return BigInt(`-100${value}`)
  }
  return value
}

/**
 * 解析 TG 删除事件。实际运行期收到的是 mtcute 的 `DeleteMessageUpdate`
 * （`UpdateContext<DeleteMessageUpdate>`），它的形状是：
 * - `messageIds`：被删消息 id 列表（getter，取自 `raw.messages`）
 * - `channelId`：只有 `updateDeleteChannelMessages`（频道/超级群）才有，否则是 `null`
 *
 * 关键点：`updateDeleteMessages`（私聊 / 普通群）**不带 peer**，所以 chatId 允许缺失，
 * 由 {@link lookupTgDeleteMapping} 用 `tgMsgId` 反查兜底。
 */
function normalizeTelegramDeleteUpdate(update: any): TgDeleteEvent | undefined {
  const raw = update?.raw ?? {}
  const rawChatId = update?.channelId
    ?? update?.chatId
    ?? update?.peer?.channelId
    ?? update?.peer?.chatId
    ?? update?.peer?.userId
    ?? update?.peerId

  let chatId = toBigIntValue(rawChatId)
  if (chatId === undefined) {
    const rawChannelId = toBigIntValue(raw?.channelId)
    if (rawChannelId !== undefined) {
      chatId = markChannelId(rawChannelId)
    }
  }

  const rawMessageIds = update?.messageIds
    ?? update?.messages
    ?? update?.deletedIds
    ?? raw?.messages
  if (!Array.isArray(rawMessageIds)) {
    return undefined
  }

  const messageIds = rawMessageIds
    .map(toBigIntValue)
    .filter((id): id is bigint => id !== undefined && id > 0n)

  if (!messageIds.length) {
    return undefined
  }

  return { chatId, messageIds }
}

type TgDeleteEvent = {
  /** 频道/超级群删除时有值；私聊、普通群删除时为 undefined（MTProto 该 update 不带 peer） */
  chatId?: bigint
  messageIds: bigint[]
}

type RecallMessageRow = {
  id?: number
  qqChatType?: string | null
  qqRoomId?: bigint | number | string | null
  qqSenderId?: bigint | number | string | null
  tgChatId: bigint
  tgMsgId: bigint
  seq?: number | bigint | null
  ignoreDelete?: boolean | null
}

function resolveSelfQqUin(instance: RecallNativeInstance, qqClient: RecallQqClient): bigint | undefined {
  const candidates = [qqClient.uin, instance.qqUin, instance.qq?.uin]
  for (const candidate of candidates) {
    const val = toBigIntValue(candidate)
    if (val !== undefined && val > 0n) {
      return val
    }
  }
  return undefined
}

/**
 * TG → QQ 反查：`instanceId + tgChatId + tgMsgId` → `Message` 行（`seq` 即 QQ message_id）。
 *
 * - 有 chatId（频道/超级群）：直接精确命中。
 * - 无 chatId（私聊 / 普通群）：只按 `instanceId + tgMsgId` 查，并要求唯一命中；
 *   命中多条不同会话时视为歧义，宁可不撤回也不误伤。
 *
 * `instanceId` 条件本身就是跨实例去重的第一道闸：三个客户端共用同一个 TG 账号，
 * 同一条删除事件会被三个实例各收一次，但映射行只属于持有该 pair 的那个实例。
 */
function buildOrderByIdDesc(): any[] | undefined {
  const descFn = (dbKit as any).desc
  if (typeof descFn === 'function' && schema.message?.id) {
    return [descFn(schema.message.id)]
  }
  return undefined
}

async function lookupTgDeleteMapping(
  instanceId: number,
  chatId: bigint | undefined,
  tgMsgId: bigint,
): Promise<RecallMessageRow | undefined> {
  const orderBy = buildOrderByIdDesc()
  if (chatId !== undefined) {
    const row = await db.query.message.findFirst({
      where: and(
        eq(schema.message.instanceId, instanceId),
        eq(schema.message.tgChatId, chatId),
        eq(schema.message.tgMsgId, tgMsgId),
        eq(schema.message.ignoreDelete, false),
      ),
      ...(orderBy ? { orderBy } : {}),
    })
    return row as unknown as RecallMessageRow | undefined
  }

  const base = and(
    eq(schema.message.instanceId, instanceId),
    eq(schema.message.tgMsgId, tgMsgId),
    eq(schema.message.ignoreDelete, false),
  )

  const messageQuery = db.query.message as any
  if (typeof messageQuery?.findMany === 'function') {
    const rows = await messageQuery.findMany({
      where: base,
      ...(orderBy ? { orderBy } : {}),
      limit: 2,
    }) as RecallMessageRow[] | undefined
    if (!Array.isArray(rows) || !rows.length) {
      return undefined
    }
    const distinctChats = new Set(rows.map(row => String(row.tgChatId)))
    if (rows.length > 1 && distinctChats.size > 1) {
      return undefined
    }
    return rows[0]
  }

  return await db.query.message.findFirst({
    where: base,
    ...(orderBy ? { orderBy } : {}),
  }) as unknown as RecallMessageRow | undefined
}

function normalizeRecallConfig(raw: unknown): Required<RecallPluginConfig> {
  const input = (raw && typeof raw === 'object') ? raw as RecallPluginConfig : {}
  const envPlaceholder = typeof process !== 'undefined' ? process.env?.RECALL_TOMBSTONE_PLACEHOLDER : undefined

  const text = (value: unknown, fallback: string): string => (
    typeof value === 'string' && value.trim() ? value.trim() : fallback
  )

  return {
    recallTombstone: typeof input.recallTombstone === 'boolean'
      ? input.recallTombstone
      : DEFAULT_RECALL_CONFIG.recallTombstone,
    recallTombstonePlaceholder: text(input.recallTombstonePlaceholder ?? envPlaceholder, DEFAULT_RECALL_CONFIG.recallTombstonePlaceholder),
    recallMediaMarker: text(input.recallMediaMarker, DEFAULT_RECALL_CONFIG.recallMediaMarker),
    recallFallbackNotice: text(input.recallFallbackNotice, DEFAULT_RECALL_CONFIG.recallFallbackNotice),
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
    mediaMarker: config.recallMediaMarker,
    fallbackNotice: config.recallFallbackNotice,
  }
}

function sanitizeSourceText(value: unknown): string {
  if (typeof value !== 'string') {
    return ''
  }
  return value.trim()
}

/**
 * 文字消息留痕：`原文 此消息已删除`，原文部分用 `messageEntityStrike` 划线。
 *
 * 不能截断原文——编辑是**替换**操作，截断等于把用户的内容删掉。
 * 也不能传 `parseMode`：mtcute 的 `editMessage` 只认 `text: InputText`，
 * HTML 标签会被当成普通字符发出去。
 */
function buildStrikeText(
  source: string,
  placeholder: string,
  senderPrefix?: string,
): { text: string, entities: RecallTgEntity[] } {
  const prefix = senderPrefix ? `${senderPrefix}: ` : ''
  const text = `${prefix}${source} ${placeholder}`
  return {
    text,
    entities: [{ _: 'messageEntityStrike', offset: prefix.length, length: source.length }],
  }
}

const CAPTIONABLE_MEDIA_TYPES = new Set(['photo', 'audio', 'voice', 'document'])

const MEDIA_KIND_LABELS: Record<string, string> = {
  photo: '图片',
  video: '视频',
  audio: '音频',
  voice: '语音',
  sticker: '贴纸',
  document: '文件',
  location: '位置',
  contact: '联系人',
  game: '游戏',
}

/**
 * 判断 TG 消息是否带「必须保留」的媒体。
 *
 * 链接预览（mtcute 的判别式是 `type: 'webpage'`）只是文字消息的附属，可以安全地改文字，
 * 不算媒体。其余（photo / video / audio / voice / sticker / document …）一旦用纯文本编辑，
 * 媒体就没了，所以只能改 caption 或补消息。
 * 其中只有 photo / audio / voice / document 以及非圆形视频（`!isRound`）支持编辑 caption；
 * sticker / location / contact / game / dice / poll / 圆形视频不支持编辑 caption，应直接补提示。
 */
function describeTgMedia(media: any): { isMedia: boolean, label: string, canEditCaption: boolean } {
  if (!media || typeof media !== 'object') {
    return { isMedia: false, label: '', canEditCaption: false }
  }

  const type = String((media as any).type || '')
  if (!type || type === 'webpage') {
    return { isMedia: false, label: '', canEditCaption: false }
  }

  if (type === 'video' && (media as any).isAnimation === true) {
    return { isMedia: true, label: '动图', canEditCaption: !(media as any).isRound }
  }

  const canEditCaption = type === 'video'
    ? !(media as any).isRound
    : CAPTIONABLE_MEDIA_TYPES.has(type)

  return { isMedia: true, label: MEDIA_KIND_LABELS[type] ?? '媒体', canEditCaption }
}

/** 媒体撤回标记：模板里写 `{type}` 才会带上类型，默认文案保持短句 */
function buildMediaMarker(template: string, label: string): string {
  if (!template.includes('{type}')) {
    return template
  }
  return template.replace(/\{type\}/g, label || '媒体')
}

function tgClientCandidates(
  chat?: RecallTgChat,
  tgBot?: RecallTgBot,
): Array<{ label: string, client: RecallTgClientLike }> {
  const seen = new Set<object>()
  const candidates: Array<{ label: string, client: RecallTgClientLike }> = []

  const push = (label: string, client: unknown) => {
    if (!client || typeof client !== 'object' || seen.has(client as object)) {
      return
    }
    seen.add(client as object)
    candidates.push({ label, client: client as RecallTgClientLike })
  }

  // TelegramChat 的 `client` 字段在 TS 里是 private，运行期是同一个 mtcute 客户端
  push('chat.client', chat?.client)
  push('chat.parent.client', chat?.parent?.client)
  push('tgBot.client', (tgBot as any)?.client)

  return candidates
}

function collectTgEditCandidates(
  chat?: RecallTgChat,
  tgBot?: RecallTgBot,
): Array<{ label: string, owner: object, fn: RecallTgEditFn }> {
  const candidates: Array<{ label: string, owner: object, fn: RecallTgEditFn }> = []

  const push = (label: string, owner: any) => {
    const fn = owner?.editMessage
    if (typeof fn === 'function' && !candidates.some(candidate => candidate.owner === owner)) {
      candidates.push({ label, owner, fn })
    }
  }

  // Object-native clients (Telegram / mtcute TelegramClient) accept `{ chatId, message, text }`.
  // Prefer them before wrapper `chat.editMessage` so custom wrappers taking positional args
  // don't burn a failing `400 MESSAGE_ID_INVALID` call first.
  push('chat.parent.editMessage', chat?.parent)
  push('tgBot.editMessage', tgBot)
  for (const { label, client } of tgClientCandidates(chat, tgBot)) {
    push(`${label}.editMessage`, client)
  }
  push('chat.editMessage', chat)

  return candidates
}

function collectTgSnapshotReaders(
  chat?: RecallTgChat,
  tgBot?: RecallTgBot,
): Array<{ label: string, owner: object, getMessages: NonNullable<RecallTgClientLike['getMessages']> }> {
  const seen = new Set<object>()
  const readers: Array<{ label: string, owner: object, getMessages: NonNullable<RecallTgClientLike['getMessages']> }> = []

  const push = (label: string, owner: any) => {
    if (!owner || typeof owner !== 'object' || seen.has(owner) || typeof owner.getMessages !== 'function') {
      return
    }
    seen.add(owner)
    readers.push({ label, owner, getMessages: owner.getMessages })
  }

  for (const { label, client } of tgClientCandidates(chat, undefined)) {
    push(label, client)
  }
  push('tgBot', tgBot)
  push('tgBot.client', (tgBot as any)?.client)

  return readers
}

type RecallTgEditResult = {
  ok: boolean
  via?: string
  error?: unknown
}

/**
 * 把 TG 消息原地编辑成留痕。插件契约里没有编辑 API，因此按运行时对象图依次探测
 * （TelegramChat → Telegram 客户端 → mtcute TelegramClient），第一个成功的方法生效。
 *
 * 失败原因必须回传：旧实现只打 debug，失败后静默改成删除，线上就表现为「消息凭空消失」。
 */
async function editTgMessage(
  ctx: PluginContext,
  chat: RecallTgChat | undefined,
  payload: RecallTgEditPayload,
  tgBot?: RecallTgBot,
): Promise<RecallTgEditResult> {
  const candidates = collectTgEditCandidates(chat, tgBot)
  if (!candidates.length) {
    ctx.logger.warn('No TG edit API available on chat object, cannot tombstone in place')
    return { ok: false }
  }

  let lastError: unknown
  let lastVia: string | undefined

  for (const candidate of candidates) {
    try {
      await candidate.fn.call(candidate.owner, payload)
      return { ok: true, via: candidate.label }
    }
    catch (error) {
      lastError = error
      lastVia = candidate.label
      ctx.logger.warn(
        { error, via: candidate.label, messageId: payload.message },
        'TG tombstone edit attempt failed',
      )
    }
  }

  return { ok: false, via: lastVia, error: lastError }
}

type RecallTgSnapshot = {
  /** 消息是否还在（`getMessages` 返回 null 表示已被删除） */
  exists: boolean
  /** 是否带必须保留的媒体 */
  isMedia: boolean
  /** 媒体类型中文名（图片 / 视频 / 文件 …） */
  mediaLabel: string
  /** 是否支持原地编辑 caption */
  canEditCaption: boolean
  /** 是否带链接预览（Rich Header v3 的 webpage 卡片） */
  hasWebPage: boolean
  /** 网页预览链接（来自高层 media 或 raw.media.webpage.url） */
  webPageUrl?: string
  /** 网页预览卡片尺寸 */
  webPageSize?: 'small' | 'large'
  /** 预览是否置顶于文字上方 */
  invertMedia?: boolean
  /** 原文字（媒体消息里就是 caption），来自 TG 而不是数据库里的 50 字摘要 */
  text: string
  senderId?: string
  isOutgoing?: boolean
}

/**
 * 识别消息上的网页预览信息（Rich Header 卡片依赖它）。
 *
 * mtcute 在 `raw.media.webpage._` 为 `webPageEmpty` / `webPagePending` 时会把高层
 * `message.media` 置为 `null`，所以必须同时检查高层 `message.media` 与原始
 * `message.raw.media._ === 'messageMediaWebPage'`。
 */
function extractWebPageInfo(message: any): {
  hasWebPage: boolean
  webPageUrl?: string
  webPageSize?: 'small' | 'large'
  invertMedia?: boolean
} {
  const media = message?.media
  const rawMedia = message?.raw?.media
  const hasWebPage = media?.type === 'webpage' || rawMedia?._ === 'messageMediaWebPage'
  if (!hasWebPage) {
    return { hasWebPage: false }
  }

  const urlCandidates = [media?.url, media?.raw?.url, rawMedia?.webpage?.url]
  let webPageUrl: string | undefined
  for (const candidate of urlCandidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      webPageUrl = candidate.trim()
      break
    }
  }

  let webPageSize: 'small' | 'large' | undefined
  if (rawMedia?.forceSmallMedia === true) {
    webPageSize = 'small'
  }
  else if (rawMedia?.forceLargeMedia === true) {
    webPageSize = 'large'
  }
  else if (media?.size === 'small' || media?.size === 'large') {
    webPageSize = media.size
  }

  const invertMedia = typeof message?.raw?.invertMedia === 'boolean'
    ? message.raw.invertMedia
    : (typeof message?.invertMedia === 'boolean' ? message.invertMedia : undefined)

  return { hasWebPage: true, webPageUrl, webPageSize, invertMedia }
}

/**
 * 读取 TG 侧真实消息，作为「文本还是媒体」「原文是什么」的唯一权威来源。
 *
 * 不能靠数据库：`MessageMapper.insertMessage` 的 INSERT 列里根本没有 `tgMessageText`
 * （main/src/features/runtime/features/forward/services/MessageMapper.ts:51-82），
 * QQ→TG 的映射行里这一列永远是 NULL，只能拿到 50 字截断的 `brief`
 * （图片消息的 brief 是 `[图片]`，见 forward/utils/render.ts）。
 *
 * 返回 `undefined` 表示「探测不到」（没有可用的读取 API），调用方按降级路径处理。
 */
async function fetchTgSnapshot(
  ctx: PluginContext,
  chat: RecallTgChat | undefined,
  tgChatId: bigint,
  tgMsgId: bigint,
  tgBot?: RecallTgBot,
): Promise<RecallTgSnapshot | undefined> {
  const readers = collectTgSnapshotReaders(chat, tgBot)
  if (!readers.length) {
    return undefined
  }

  const chatIdNumber = Number(tgChatId)
  const msgIdNumber = Number(tgMsgId)

  for (const { label, owner, getMessages } of readers) {
    try {
      const result = await getMessages.call(owner, chatIdNumber, msgIdNumber)
      const list = Array.isArray(result) ? result : [result]
      const message = list.find((item: any) => item && Number(item.id) === msgIdNumber)

      if (!message) {
        ctx.logger.warn(
          { via: label, tgChatId: String(tgChatId), tgMsgId: String(tgMsgId) },
          'TG message not found while reading recall snapshot (may already be deleted)',
        )
        return { exists: false, isMedia: false, mediaLabel: '', canEditCaption: false, hasWebPage: false, text: '' }
      }

      const media = describeTgMedia((message as any).media)
      const text = typeof (message as any).text === 'string' ? (message as any).text : ''
      const senderId = (message as any).sender?.id
      const webPageInfo = extractWebPageInfo(message)
      const isOutgoing = Boolean((message as any).isOutgoing)

      return {
        exists: true,
        isMedia: media.isMedia,
        mediaLabel: media.label,
        canEditCaption: media.canEditCaption,
        hasWebPage: webPageInfo.hasWebPage,
        webPageUrl: webPageInfo.webPageUrl,
        webPageSize: webPageInfo.webPageSize,
        invertMedia: webPageInfo.invertMedia,
        text,
        senderId: senderId === undefined || senderId === null ? undefined : String(senderId),
        isOutgoing,
      }
    }
    catch (error) {
      ctx.logger.warn({ error, via: label }, 'Failed to read TG message for recall snapshot')
    }
  }

  return undefined
}

/**
 * TG 只允许编辑自己发的消息。这里能拿到自身 id 就校验一次，
 * 不匹配时不必浪费一次必然失败的编辑请求，直接走补消息路径。
 */
function isForeignTgMessage(tgBot: RecallTgBot, snapshot: RecallTgSnapshot | undefined): boolean {
  if (snapshot?.isOutgoing === true) {
    return false
  }
  const meId = tgBot.me?.id
  if (meId === undefined || meId === null || !snapshot?.senderId) {
    return false
  }
  return String(meId) !== snapshot.senderId
}

/**
 * 兜底留痕：回复原消息补一条提示。
 *
 * 编辑失败（消息太旧、不是我们发的、权限不足）或者拿不到原文时，**绝不删除**——
 * 删掉就回到了「用户什么都没看到」的老问题。回复失败再退化成一条普通消息。
 */
async function sendTgNotice(
  ctx: PluginContext,
  chat: RecallTgChat | undefined,
  tgChatId: bigint,
  tgMsgId: bigint,
  text: string,
  threadId?: bigint,
  tgBot?: RecallTgBot,
): Promise<boolean> {
  const chatIdNumber = Number(tgChatId)
  const msgIdNumber = Number(tgMsgId)
  const fallbackThreadId = threadId !== undefined && threadId > 0n ? Number(threadId) : undefined

  const attempts: Array<{ label: string, run: () => Promise<unknown> }> = []

  if (typeof chat?.sendMessage === 'function') {
    attempts.push({
      label: 'chat.sendMessage(replyTo)',
      run: async () => await chat.sendMessage!(text, { replyTo: msgIdNumber }),
    })
    attempts.push({
      label: 'chat.sendMessage',
      run: async () => fallbackThreadId !== undefined
        ? await chat.sendMessage!(text, { replyTo: fallbackThreadId })
        : await chat.sendMessage!(text),
    })
  }
  else {
    const seen = new Set<object>()
    const targets: Array<{ label: string, owner: object, sendText: NonNullable<RecallTgClientLike['sendText']> }> = []
    const pushTarget = (label: string, owner: any) => {
      if (!owner || typeof owner !== 'object' || seen.has(owner) || typeof owner.sendText !== 'function') {
        return
      }
      seen.add(owner)
      targets.push({ label, owner, sendText: owner.sendText })
    }

    pushTarget('tgBot', tgBot)
    for (const { label, client } of tgClientCandidates(chat, tgBot)) {
      pushTarget(label, client)
    }

    for (const target of targets) {
      attempts.push({
        label: `${target.label}.sendText(replyTo)`,
        run: async () => await target.sendText.call(target.owner, chatIdNumber, text, { replyTo: msgIdNumber }),
      })
      attempts.push({
        label: `${target.label}.sendText`,
        run: async () => fallbackThreadId !== undefined
          ? await target.sendText.call(target.owner, chatIdNumber, text, { replyTo: fallbackThreadId })
          : await target.sendText.call(target.owner, chatIdNumber, text),
      })
    }
  }

  if (!attempts.length) {
    ctx.logger.error(
      { tgChatId: String(tgChatId), tgMsgId: String(tgMsgId) },
      'No TG send API available, recall notice could not be delivered',
    )
    return false
  }

  for (const attempt of attempts) {
    try {
      await attempt.run()
      ctx.logger.info(
        { via: attempt.label, tgChatId: String(tgChatId), tgMsgId: String(tgMsgId) },
        'Recall notice posted to TG',
      )
      return true
    }
    catch (error) {
      ctx.logger.warn(
        { error, via: attempt.label, tgChatId: String(tgChatId), tgMsgId: String(tgMsgId) },
        'Failed to post recall notice, trying next transport',
      )
    }
  }

  ctx.logger.error(
    { tgChatId: String(tgChatId), tgMsgId: String(tgMsgId) },
    'Recall notice could not be delivered through any transport',
  )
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
  nick?: string | null
  qqChatType?: string | null
  richHeaderUsed?: boolean | null
}

/**
 * 判断原文首行是否已经包含发送者前缀（如 `葛冰冰: ...` 或 `🔴葛冰冰:\n...`），
 * 避免 `@葛冰冰 hi` 或 `葛冰冰真棒` 这类正文被误判为已带发送者头。
 */
function sourceAlreadyIncludesSender(source: string, nick: string): boolean {
  if (!nick) {
    return false
  }
  const firstLine = source.split('\n', 1)[0] ?? ''
  const idx = firstLine.indexOf(nick)
  if (idx < 0 || idx > 6) {
    return false
  }
  const after = firstLine.slice(idx + nick.length)
  return after.startsWith(':') || after.startsWith('：')
}

/**
 * QQ 撤回 → TG 留痕主流程。
 *
 * 优先级（任何一步都保证用户「看得见」）：
 * 1. 媒体消息 → 改 caption（保留媒体 + 追加标记），不支持改 caption 或超长或失败则回复补提示；
 * 2. 文字消息 → 整段划线编辑（带 Rich Header 卡片时补上未划线的发送者昵称前缀），超长或失败则回复补提示；
 * 3. 拿不到原文（读取失败、只有 50 字截断的 brief）→ 只补提示，**不动原消息**。
 *
 * 只有显式 `recallTombstone: false` 才走整条删除。
 */
async function handleQqRecallToTg(
  ctx: PluginContext,
  tgBot: RecallTgBot,
  record: RecallMessageRecord,
  tombstone: RecallTombstoneOptions,
  threadId?: bigint,
  options?: { isCompanionHeaderCandidate?: boolean },
): Promise<RecallOutcome> {
  const logContext = {
    tgChatId: String(record.tgChatId),
    tgMsgId: String(record.tgMsgId),
    instanceMessageId: record.id,
  }

  if (!tombstone.enabled) {
    ctx.logger.info({ ...logContext, action: 'deleted' }, 'recallTombstone disabled, deleting the TG message')
    const deleted = await deleteTgMessage(ctx, tgBot, record.tgChatId, record.tgMsgId)
    return deleted
      ? { action: 'deleted', reason: 'disabled' }
      : { action: 'untouched', reason: 'disabled' }
  }

  let chat: RecallTgChat | undefined
  if (typeof tgBot.getChat === 'function') {
    try {
      chat = await tgBot.getChat(Number(record.tgChatId)) as RecallTgChat | undefined
    }
    catch (error) {
      ctx.logger.debug({ ...logContext, error }, 'tgBot.getChat failed, attempting direct transport fallback')
      chat = undefined
    }
  }

  const hasDirectTransport = Boolean(
    collectTgSnapshotReaders(chat, tgBot).length
    || collectTgEditCandidates(chat, tgBot).length
    || typeof (tgBot as any)?.sendText === 'function'
    || tgClientCandidates(chat, tgBot).some(({ client }) => typeof client.sendText === 'function'),
  )

  if (!chat && !hasDirectTransport) {
    // 拿不到 chat 且没有直连传输通道就什么也做不了；此时删除等于把内容抹掉，所以保持原样。
    ctx.logger.warn({ ...logContext }, 'TG chat unavailable, leaving the recalled message untouched')
    return { action: 'untouched', reason: 'chat-unavailable' }
  }

  const snapshot = await fetchTgSnapshot(ctx, chat, record.tgChatId, record.tgMsgId, tgBot)
  if (snapshot?.exists === false) {
    ctx.logger.info({ ...logContext, action: 'untouched', reason: 'already-deleted' }, 'TG message already deleted, skipping recall notice')
    return { action: 'untouched', reason: 'already-deleted' }
  }

  // 多气泡场景（Rich Header 卡片 + 媒体/正文气泡）：保留卡片气泡本身，避免删掉头像/昵称卡片或重复发提示
  const isCompanionRichHeader = Boolean(
    options?.isCompanionHeaderCandidate
    && snapshot?.hasWebPage === true
    && !snapshot.isMedia
    && (!snapshot.webPageUrl || /\/richHeader\//i.test(snapshot.webPageUrl)),
  )
  if (isCompanionRichHeader) {
    ctx.logger.info({ ...logContext, action: 'untouched' }, 'Keeping companion Rich Header card bubble intact')
    return { action: 'untouched' }
  }

  const foreign = isForeignTgMessage(tgBot, snapshot)

  if (snapshot?.isMedia) {
    const marker = buildMediaMarker(tombstone.mediaMarker, snapshot.mediaLabel)
    const caption = sanitizeSourceText(snapshot.text)
    const nextCaption = caption ? `${caption}\n\n${marker}` : marker
    const canEditMediaCaption = snapshot.canEditCaption && nextCaption.length <= 1024

    ctx.logger.info(
      {
        ...logContext,
        media: snapshot.mediaLabel,
        hasCaption: Boolean(caption),
        canEditCaption: snapshot.canEditCaption,
        captionTooLong: nextCaption.length > 1024,
        foreignSender: foreign,
      },
      'Recalled TG message is a media message, editing caption only',
    )

    if (!foreign && canEditMediaCaption) {
      const result = await editTgMessage(ctx, chat, {
        chatId: Number(record.tgChatId),
        message: Number(record.tgMsgId),
        text: nextCaption,
      }, tgBot)
      if (result.ok) {
        ctx.logger.info({ ...logContext, action: 'media-caption', via: result.via }, 'Media recall marked on caption')
        return { action: 'media-marked', via: result.via }
      }
      ctx.logger.warn(
        { ...logContext, via: result.via, error: result.error },
        'Caption edit failed, falling back to a notice message (media is kept)',
      )
    }

    const posted = await sendTgNotice(ctx, chat, record.tgChatId, record.tgMsgId, marker, threadId, tgBot)
    if (posted) {
      ctx.logger.info({ ...logContext, action: 'media-notice' }, 'Media recall reported through a notice message')
      return { action: 'notice', reason: foreign ? 'foreign-sender' : 'edit-failed' }
    }
    return { action: 'untouched', reason: 'notice-failed' }
  }

  // 文字消息：优先用 TG 上读到的完整原文；读不到时退回映射行里的 `tgMessageText`
  // （QQ→TG 的写入路径目前不写这一列，所以线上通常只能读到 TG 上的原文）。
  const source = sanitizeSourceText(snapshot?.text) || sanitizeSourceText(record.tgMessageText)

  if (source && !foreign) {
    const recordNick = sanitizeSourceText(record.nick)
    const isPrivateMessage = record.qqChatType === 'private'
    const isGroupMessage = record.qqChatType === 'group' || record.qqChatType === 'channel'
    const canPreserveWebPage = Boolean(snapshot?.hasWebPage && snapshot.webPageUrl)

    if (canPreserveWebPage) {
      const cardStrikePayload = buildStrikeText(source, tombstone.placeholder)
      if (cardStrikePayload.text.length <= 4096) {
        const cardResult = await editTgMessage(ctx, chat, {
          chatId: Number(record.tgChatId),
          message: Number(record.tgMsgId),
          text: cardStrikePayload,
          media: {
            type: 'webpage',
            url: snapshot!.webPageUrl!,
            size: snapshot!.webPageSize ?? 'small',
            required: false,
          },
          invertMedia: snapshot!.invertMedia ?? true,
        }, tgBot)
        if (cardResult.ok) {
          ctx.logger.info(
            { ...logContext, action: 'tombstone', via: cardResult.via, preservedWebPage: true },
            'Text recall tombstoned with strikethrough (Rich Header preserved)',
          )
          return { action: 'tombstoned', via: cardResult.via }
        }
        ctx.logger.warn(
          { ...logContext, via: cardResult.via, error: cardResult.error },
          'Tombstone edit preserving Rich Header failed, falling back to plain text with sender prefix',
        )
      }
    }

    const needsSenderPrefix = Boolean(
      recordNick
      && !isPrivateMessage
      && (snapshot?.hasWebPage === true || isGroupMessage)
      && !sourceAlreadyIncludesSender(source, recordNick),
    )
    const senderPrefix = needsSenderPrefix ? recordNick : undefined
    const strikePayload = buildStrikeText(source, tombstone.placeholder, senderPrefix)

    if (strikePayload.text.length > 4096) {
      ctx.logger.warn(
        { ...logContext, textLength: strikePayload.text.length },
        'Tombstone text exceeds Telegram 4096-char limit, falling back to a notice message',
      )
      const posted = await sendTgNotice(ctx, chat, record.tgChatId, record.tgMsgId, tombstone.fallbackNotice, threadId, tgBot)
      if (posted) {
        ctx.logger.info({ ...logContext, action: 'notice' }, 'Recall reported through a notice message')
        return { action: 'notice', reason: 'edit-failed' }
      }
      return { action: 'untouched', reason: 'notice-failed' }
    }

    const result = await editTgMessage(ctx, chat, {
      chatId: Number(record.tgChatId),
      message: Number(record.tgMsgId),
      text: strikePayload,
    }, tgBot)
    if (result.ok) {
      ctx.logger.info({ ...logContext, action: 'tombstone', via: result.via }, 'Text recall tombstoned with strikethrough')
      return { action: 'tombstoned', via: result.via }
    }
    ctx.logger.warn(
      { ...logContext, via: result.via, error: result.error },
      'Tombstone edit failed, falling back to a notice message',
    )

    const posted = await sendTgNotice(ctx, chat, record.tgChatId, record.tgMsgId, tombstone.fallbackNotice, threadId, tgBot)
    if (posted) {
      ctx.logger.info({ ...logContext, action: 'notice' }, 'Recall reported through a notice message')
      return { action: 'notice', via: result.via, reason: 'edit-failed', error: result.error }
    }
    return { action: 'untouched', via: result.via, reason: 'notice-failed', error: result.error }
  }

  if (!source) {
    ctx.logger.warn(
      { ...logContext, hasSnapshotText: Boolean(snapshot?.text), hasStoredText: Boolean(record.tgMessageText) },
      'No full original text available, keeping the message intact and posting a notice',
    )
  }
  else {
    ctx.logger.warn({ ...logContext }, 'Recalled TG message was not sent by us, skipping edit')
  }

  const posted = await sendTgNotice(ctx, chat, record.tgChatId, record.tgMsgId, tombstone.fallbackNotice, threadId, tgBot)
  if (posted) {
    ctx.logger.info({ ...logContext, action: 'notice' }, 'Recall reported through a notice message')
    return { action: 'notice', reason: source ? 'foreign-sender' : 'no-content' }
  }
  return { action: 'untouched', reason: 'notice-failed' }
}

function createInstanceRecallBinding(
  ctx: PluginContext,
  instance: RecallNativeInstance,
  rawConfig: unknown,
): RecallInstanceBinding | null {
  const qqClient = instance.qqClient ?? undefined
  const tgBot = instance.tgBot ?? undefined
  const initialDeleteSource = instance.tgUserBot ?? tgBot

  if (!qqClient || !tgBot) {
    ctx.logger.debug({ instanceId: instance.id }, 'Recall plugin skipped: instance clients not ready')
    return null
  }

  if (typeof qqClient.on !== 'function' || typeof qqClient.off !== 'function') {
    ctx.logger.warn({ instanceId: instance.id }, 'Recall plugin skipped: QQ client does not expose recall events')
    return null
  }

  if (!initialDeleteSource || typeof initialDeleteSource.addDeletedMessageEventHandler !== 'function' || typeof initialDeleteSource.removeDeletedMessageEventHandler !== 'function') {
    ctx.logger.warn({ instanceId: instance.id }, 'Recall plugin skipped: Telegram client does not expose delete handlers')
    return null
  }

  const tombstone = resolveRecallTombstone(rawConfig, instance)

  /**
   * QQ→TG 的幂等闸：同一条 QQ 消息的重复 recall（客户端重连补发、QQ 侧重试）
   * 只处理一次；DB 上的 `ignoreDelete` 是第二道闸（跨进程重启后仍然有效）。
   * 处理抛异常时把 key 放回去，允许后续重复事件重试。
   */
  const handledQqRecalls = new Set<string>()
  const HANDLED_QQ_RECALL_LIMIT = 4096

  const rememberQqRecall = (key: string): boolean => {
    if (handledQqRecalls.has(key)) {
      return false
    }
    handledQqRecalls.add(key)
    if (handledQqRecalls.size > HANDLED_QQ_RECALL_LIMIT) {
      const oldest = handledQqRecalls.values().next().value
      if (oldest !== undefined) {
        handledQqRecalls.delete(oldest)
      }
    }
    return true
  }

  const handleQQRecall = async (event: RecallEvent) => {
    const qqChatType = recallEventChatType(event)
    const dedupeKey = `${instance.id}:${qqChatType}:${String(event.chatId)}:${String(event.messageId)}`

    try {
      if (!hasConfiguredWorkMode(instance)) {
        return
      }

      ctx.logger.info(
        { instanceId: instance.id, qqMessageId: String(event.messageId), qqChatId: String(event.chatId), qqChatType },
        'QQ recall received',
      )

      if (!env.ENABLE_AUTO_RECALL) {
        ctx.logger.info({ instanceId: instance.id }, 'Auto recall is disabled, recall event ignored')
        return
      }

      const qqRoomId = toBigIntValue(event.chatId)
      const seqNum = Number(event.messageId)
      if (qqRoomId === undefined || !Number.isFinite(seqNum)) {
        ctx.logger.debug(
          { instanceId: instance.id, qqMessageId: String(event.messageId), qqChatId: String(event.chatId) },
          'Invalid QQ recall chatId or messageId, ignoring',
        )
        return
      }

      if (!rememberQqRecall(dedupeKey)) {
        ctx.logger.info({ instanceId: instance.id, qqMessageId: String(event.messageId) }, 'Duplicate QQ recall event, skipping')
        return
      }

      const whereClause = and(
        eq(schema.message.instanceId, instance.id),
        eq(schema.message.qqRoomId, qqRoomId),
        eq(schema.message.qqChatType, qqChatType),
        eq(schema.message.seq, seqNum),
        eq(schema.message.ignoreDelete, false),
      )
      const orderBy = buildOrderByIdDesc()
      const messageQuery = db.query.message as any
      let dbEntries: any[] = []
      if (typeof messageQuery?.findMany === 'function') {
        const rows = await messageQuery.findMany({
          where: whereClause,
          ...(orderBy ? { orderBy } : {}),
        })
        if (Array.isArray(rows) && rows.length > 0) {
          dbEntries = rows
        }
      }
      if (dbEntries.length === 0) {
        const single = await db.query.message.findFirst({
          where: whereClause,
          ...(orderBy ? { orderBy } : {}),
        })
        if (single) {
          dbEntries = [single]
        }
      }

      if (dbEntries.length === 0) {
        ctx.logger.info(
          { instanceId: instance.id, qqMessageId: String(event.messageId), qqChatId: String(event.chatId), qqChatType },
          'QQ recall has no TG mapping, nothing to mark',
        )
        return
      }

      const pair = instance.forwardPairs?.findByQQ?.({ type: qqChatType, id: event.chatId })
      const threadId = toBigIntValue(pair?.tgThreadId)

      for (const dbEntry of dbEntries) {
        ctx.logger.info(
          {
            instanceId: instance.id,
            instanceMessageId: dbEntry.id,
            tgChatId: String(dbEntry.tgChatId),
            tgMsgId: String(dbEntry.tgMsgId),
          },
          'QQ recall mapping resolved',
        )

        // 已经处理过一次（例如 TG 删除 → QQ 撤回 → QQ 撤回回执），避免重复留痕/重复删除
        if ((dbEntry as any).ignoreDelete) {
          ctx.logger.info({ instanceId: instance.id, tgMsgId: String(dbEntry.tgMsgId) }, 'TG message already handled, skipping')
          continue
        }

        const outcome = await handleQqRecallToTg(
          ctx,
          tgBot,
          dbEntry as unknown as RecallMessageRecord,
          tombstone,
          threadId,
          { isCompanionHeaderCandidate: dbEntries.length > 1 },
        )

        ctx.logger.info(
          {
            instanceId: instance.id,
            instanceMessageId: dbEntry.id,
            tgChatId: String(dbEntry.tgChatId),
            tgMsgId: String(dbEntry.tgMsgId),
            action: outcome.action,
            via: outcome.via,
            reason: outcome.reason,
            error: outcome.error,
          },
          'QQ recall handled',
        )

        await db.update(schema.message)
          .set({ ignoreDelete: true })
          .where(eq(schema.message.id, dbEntry.id))
      }
    }
    catch (error) {
      handledQqRecalls.delete(dedupeKey)
      ctx.logger.error({ instanceId: instance.id, error }, 'Failed to handle QQ recall:')
    }
  }

  /**
   * TG 删除事件的幂等闸。三个实例共用同一个 TG 账号，同一条删除会被每个客户端各收一次；
   * 这里按 `instanceId + chatId + tgMsgId` 记忆，跨实例靠 `instanceId` 过滤，
   * 同实例内的重复投递（重连补发、pts 重放）靠这个集合挡住。
   */
  const handledTgDeletes = new Set<string>()
  const HANDLED_TG_DELETE_LIMIT = 4096

  const rememberTgDelete = (key: string): boolean => {
    if (handledTgDeletes.has(key)) {
      return false
    }
    handledTgDeletes.add(key)
    if (handledTgDeletes.size > HANDLED_TG_DELETE_LIMIT) {
      const oldest = handledTgDeletes.values().next().value
      if (oldest !== undefined) {
        handledTgDeletes.delete(oldest)
      }
    }
    return true
  }

  const recallQqMessage = async (instanceId: number, row: RecallMessageRow, tgMsgId: bigint): Promise<void> => {
    const seq = row.seq === null || row.seq === undefined ? 0 : Number(row.seq)
    if (!seq) {
      ctx.logger.debug({ instanceId, tgMsgId: String(tgMsgId) }, 'No QQ seq mapped for deleted TG message, skipping')
      return
    }

    // QQ 侧保持整条撤回：NapCat / OneBot11 没有编辑已发送消息的接口，
    // 无法像 TG 那样把原文改成删除线留痕。
    if (typeof qqClient.recallMessage !== 'function') {
      ctx.logger.debug({ instanceId }, 'QQ client does not expose recallMessage, skipping')
      return
    }

    const echoKey = row.qqRoomId !== undefined && row.qqRoomId !== null
      ? `${instanceId}:${row.qqChatType === 'private' ? 'private' : 'group'}:${String(row.qqRoomId)}:${String(seq)}`
      : undefined
    if (echoKey) {
      rememberQqRecall(echoKey)
    }

    try {
      await qqClient.recallMessage(String(seq))
      ctx.logger.info(
        { instanceId, tgMsgId: String(tgMsgId), seq },
        `QQ message ${seq} recalled after TG message ${tgMsgId} deleted`,
      )
    }
    catch (error) {
      if (echoKey) {
        handledQqRecalls.delete(echoKey)
      }
      // 消息太旧 / 已被撤回 / 无权限：只降级到 debug，不刷屏
      ctx.logger.debug(
        { instanceId, tgMsgId: String(tgMsgId), seq, error },
        `Failed to recall QQ message ${seq}, ignored`,
      )
      return
    }

    // 撤回成功后打标：QQ 侧随后会回吐一条 recall 事件（回显），
    // 打标后 QQ→TG 分支会跳过，避免对已删除的 TG 消息再留痕/再删除。
    if (typeof row.id === 'number') {
      try {
        await db.update(schema.message)
          .set({ ignoreDelete: true })
          .where(eq(schema.message.id, row.id))
      }
      catch (error) {
        ctx.logger.debug({ instanceId, error }, 'Failed to persist ignoreDelete after QQ recall')
      }
    }
  }

  let boundDeleteSource: RecallTgBot | undefined

  const handleTGDelete = async (update: any) => {
    try {
      if (!hasConfiguredWorkMode(instance)) {
        return
      }

      // 仅当触发删除监听的客户端本身是 Bot 会话时忽略；
      // UserBot 会话（或单元测试里 tgBot.me.isBot === false）正常处理。
      const activeSource = boundDeleteSource ?? instance.tgUserBot ?? tgBot
      if (activeSource.me?.isBot === true) {
        ctx.logger.debug({ instanceId: instance.id }, 'TG delete ignored: bot session')
        return
      }

      const normalized = normalizeTelegramDeleteUpdate(update)
      if (!normalized) {
        ctx.logger.debug('Invalid delete update: chatId/messageIds are missing or invalid')
        return
      }

      const { chatId, messageIds } = normalized
      if (chatId !== undefined && instance.forwardPairs) {
        const pairsApi = instance.forwardPairs as any
        const hasChatBinding = typeof pairsApi?.getAll === 'function'
          ? pairsApi.getAll().some((p: any) => String(p?.tgChatId) === String(chatId))
          : typeof pairsApi?.findByTG === 'function'
            ? Boolean(pairsApi.findByTG(chatId, undefined, true))
            : true
        if (!hasChatBinding) {
          return
        }
      }

      ctx.logger.debug(
        { instanceId: instance.id, chatId: chatId === undefined ? null : String(chatId), messageIds: messageIds.map(String) },
        'TG delete event received',
      )

      if (!env.ENABLE_AUTO_RECALL) {
        ctx.logger.debug('Auto recall disabled, skipping QQ message recall')
        return
      }

      for (const tgMsgId of messageIds) {
        const key = `${instance.id}:${chatId === undefined ? '*' : String(chatId)}:${String(tgMsgId)}`
        if (!rememberTgDelete(key)) {
          ctx.logger.debug({ instanceId: instance.id, tgMsgId: String(tgMsgId) }, 'Duplicate TG delete event, skipping')
          continue
        }

        try {
          const row = await lookupTgDeleteMapping(instance.id, chatId, tgMsgId)
          if (!row) {
            ctx.logger.debug(
              { instanceId: instance.id, tgMsgId: String(tgMsgId) },
              'No mapping for deleted TG message (not this instance or never forwarded), skipping',
            )
            continue
          }

          if (row.ignoreDelete) {
            ctx.logger.debug({ instanceId: instance.id, tgMsgId: String(tgMsgId) }, 'TG message already handled, skipping')
            continue
          }

          const selfUin = resolveSelfQqUin(instance, qqClient)
          const rowQqSenderId = toBigIntValue(row.qqSenderId)
          if (
            selfUin !== undefined
            && rowQqSenderId !== undefined
            && rowQqSenderId > 0n
            && rowQqSenderId !== selfUin
          ) {
            ctx.logger.debug(
              {
                instanceId: instance.id,
                tgMsgId: String(tgMsgId),
                qqSenderId: String(rowQqSenderId),
                selfUin: String(selfUin),
              },
              'Deleted TG message was sent by another QQ user, skipping QQ recall',
            )
            continue
          }

          await recallQqMessage(instance.id, row, tgMsgId)
        }
        catch (error) {
          handledTgDeletes.delete(key)
          ctx.logger.debug(
            { instanceId: instance.id, tgMsgId: String(tgMsgId), error },
            'Failed to process deleted TG message, ignored',
          )
        }
      }
    }
    catch (error) {
      ctx.logger.debug({ instanceId: instance.id, error }, 'Failed to handle TG delete, ignored')
    }
  }

  let userBotPollTimer: ReturnType<typeof setInterval> | undefined

  const rebindDeleteSource = () => {
    if (!env.ENABLE_AUTO_RECALL) {
      if (boundDeleteSource) {
        boundDeleteSource.removeDeletedMessageEventHandler?.(handleTGDelete)
        boundDeleteSource = undefined
      }
      if (userBotPollTimer) {
        clearInterval(userBotPollTimer)
        userBotPollTimer = undefined
      }
      return
    }
    const preferred = instance.tgUserBot ?? tgBot
    if (!preferred || typeof preferred.addDeletedMessageEventHandler !== 'function') {
      return
    }
    if (boundDeleteSource === preferred) {
      if (instance.tgUserBot && userBotPollTimer) {
        clearInterval(userBotPollTimer)
        userBotPollTimer = undefined
      }
      return
    }
    boundDeleteSource?.removeDeletedMessageEventHandler?.(handleTGDelete)
    boundDeleteSource = preferred
    preferred.addDeletedMessageEventHandler(handleTGDelete)
    if (instance.tgUserBot && userBotPollTimer) {
      clearInterval(userBotPollTimer)
      userBotPollTimer = undefined
    }
  }

  const handleUserBotOnline = () => {
    rebindDeleteSource()
  }

  qqClient.on('recall', handleQQRecall)
  rebindDeleteSource()
  instance.on?.('userbot-online', handleUserBotOnline)

  if (env.ENABLE_AUTO_RECALL && !instance.tgUserBot && instance.workMode === 'personal') {
    let attempts = 0
    userBotPollTimer = setInterval(() => {
      attempts++
      if (instance.tgUserBot) {
        rebindDeleteSource()
      }
      else if (attempts >= 30 && userBotPollTimer) {
        clearInterval(userBotPollTimer)
        userBotPollTimer = undefined
      }
    }, 2000)
    ;(userBotPollTimer as { unref?: () => void }).unref?.()
  }

  ctx.logger.info(
    {
      instanceId: instance.id,
      recallTombstone: tombstone.enabled,
      mediaMarker: tombstone.mediaMarker,
      fallbackNotice: tombstone.fallbackNotice,
    },
    'Recall plugin attached',
  )

  return {
    detach: async () => {
      if (userBotPollTimer) {
        clearInterval(userBotPollTimer)
        userBotPollTimer = undefined
      }
      instance.off?.('userbot-online', handleUserBotOnline)
      qqClient.off?.('recall', handleQQRecall)
      boundDeleteSource?.removeDeletedMessageEventHandler?.(handleTGDelete)
      boundDeleteSource = undefined
      ctx.logger.info({ instanceId: instance.id }, 'Recall plugin detached')
    },
  }
}

const plugin = definePlugin({
  id: 'recall',
  name: 'Recall Plugin',
  version: '2.3.0',
  author: 'NapGram Team',
  description: 'Synchronizes QQ and Telegram message recalls, leaving a visible mark on the Telegram side',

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
