import type { UnifiedMessage } from '@napgram/message-kit'
import type { ForwardMap, ForwardPairRecord } from '../../../runtime-types.js'
import { db, sql } from '../../../capabilities/db.js'
import { getLogger } from '../../../capabilities/logging.js'

const logger = getLogger('ForwardPairChatType')

export type QqChatType = 'group' | 'private' | 'channel'

export interface TypedForwardPair extends ForwardPairRecord {
  qqChatType: QqChatType
  qqDisplayName?: string | null
  tgProvisionedByUserSessionId?: number | null
  autoCreated?: boolean
}

export interface ForwardPairMetadata {
  qqDisplayName?: string | null
  tgProvisionedByUserSessionId?: number | null
  autoCreated?: boolean
  forwardMode?: string | null
  nicknameMode?: string | null
}

export const FORWARD_PAIR_TG_CONFLICT = 'FORWARD_PAIR_TG_CONFLICT'

export interface ForwardPairTgConflictDetails {
  tgChatId: string | number | bigint
  tgThreadId?: bigint | null
  /** 已持有该 TG 会话的实例。 */
  instanceId: number
  pairId?: number | null
  qqRoomId?: string | number | bigint | null
}

/**
 * 同一个 TG 会话只能被一个实例/一条配对占用。
 *
 * 以前这种情况会**静默**返回旧配对（调用方以为绑定成功，实际一条都没改），
 * 现在抛这个错误，让 `/bind` 与网页端把真实原因（哪个实例占着、怎么解绑）告诉运维。
 */
export class ForwardPairTgConflictError extends Error {
  readonly code = FORWARD_PAIR_TG_CONFLICT
  readonly tgChatId: bigint
  readonly tgThreadId: bigint | null
  readonly boundInstanceId: number
  readonly boundPairId: number | null
  readonly boundQqRoomId: bigint | null

  constructor(details: ForwardPairTgConflictDetails) {
    const threadLabel = details.tgThreadId ? ` 的话题 ${details.tgThreadId}` : ''
    const qqLabel = details.qqRoomId === null || details.qqRoomId === undefined
      ? ''
      : `，已绑定到 QQ ${details.qqRoomId}`
    super(
      `该 TG 会话${threadLabel}已被实例 #${details.instanceId} 绑定${qqLabel}，本次绑定未做任何改动。`
      + `如需改绑：先在实例 #${details.instanceId} 上解绑（Telegram 里发送 /unbind，或管理端删除该配对），再重试。`,
    )
    this.name = 'ForwardPairTgConflictError'
    this.tgChatId = BigInt(details.tgChatId)
    this.tgThreadId = details.tgThreadId ?? null
    this.boundInstanceId = Number(details.instanceId)
    this.boundPairId = details.pairId ?? null
    this.boundQqRoomId = details.qqRoomId === null || details.qqRoomId === undefined
      ? null
      : BigInt(details.qqRoomId)
  }
}

export function isForwardPairTgConflictError(error: unknown): error is ForwardPairTgConflictError {
  return error instanceof Error && (error as any).code === FORWARD_PAIR_TG_CONFLICT
}

const CHAT_TYPE_ALIASES: Record<string, QqChatType> = {
  group: 'group',
  groups: 'group',
  qqgroup: 'group',
  群: 'group',
  群聊: 'group',
  friend: 'private',
  friends: 'private',
  private: 'private',
  qqfriend: 'private',
  好友: 'private',
  私聊: 'private',
  channel: 'channel',
  channels: 'channel',
  guild: 'channel',
  频道: 'channel',
}

function isMissingPersonalModeColumn(error: unknown): boolean {
  const message = String((error as any)?.message || error)
  return /qqChatType|qqDisplayName|tgProvisionedByUserSessionId|autoCreated/i.test(message)
    && /does not exist|不存在|no such column/i.test(message)
}

function bigintOrNull(value: unknown): bigint | null {
  return value === null || value === undefined ? null : BigInt(value as any)
}

function numberOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value)
}

function normalizeRawPair(row: any): TypedForwardPair {
  return {
    id: Number(row.id),
    qqRoomId: BigInt(row.qqRoomId),
    tgChatId: BigInt(row.tgChatId),
    tgThreadId: bigintOrNull(row.tgThreadId),
    flags: Number(row.flags ?? 0),
    instanceId: Number(row.instanceId),
    apiKey: String(row.apiKey ?? ''),
    ignoreRegex: row.ignoreRegex ?? null,
    ignoreSenders: row.ignoreSenders ?? null,
    forwardMode: row.forwardMode ?? null,
    nicknameMode: row.nicknameMode ?? null,
    commandReplyMode: row.commandReplyMode ?? null,
    commandReplyFilter: row.commandReplyFilter ?? null,
    commandReplyList: row.commandReplyList ?? null,
    commandPolicy: row.commandPolicy ?? null,
    qqChatType: normalizeQqChatType(row.qqChatType),
    qqDisplayName: row.qqDisplayName ?? null,
    tgProvisionedByUserSessionId: numberOrNull(row.tgProvisionedByUserSessionId),
    autoCreated: Boolean(row.autoCreated ?? false),
  }
}

function attachChatType(pair: ForwardPairRecord, chatType: QqChatType): TypedForwardPair {
  const typed = pair as TypedForwardPair
  typed.qqChatType = chatType
  return typed
}

async function executeRows<T = any>(query: any): Promise<T[]> {
  const res = await db.execute(query)
  // bun-sql returns an array directly, node-postgres returns { rows }.
  return (Array.isArray(res) ? res : ((res as any)?.rows ?? [])) as T[]
}

async function selectPairById(pairId: number): Promise<TypedForwardPair | undefined> {
  const rows = await executeRows(sql`
    SELECT
      "id",
      "qqRoomId",
      "tgChatId",
      "tgThreadId",
      "instanceId",
      "flags",
      "apiKey",
      "ignoreRegex",
      "ignoreSenders",
      "forwardMode",
      "nicknameMode",
      "commandReplyMode",
      "commandReplyFilter",
      "commandReplyList",
      "commandPolicy",
      "qqChatType",
      "qqDisplayName",
      "tgProvisionedByUserSessionId",
      "autoCreated"
    FROM "ForwardPair"
    WHERE "id" = ${pairId}
    LIMIT 1
  `)
  return rows[0] ? normalizeRawPair(rows[0]) : undefined
}

async function selectPairByQQ(
  instanceId: number,
  qqRoomId: string | number | bigint,
  chatType: QqChatType,
): Promise<TypedForwardPair | undefined> {
  const rows = await executeRows(sql`
    SELECT
      "id",
      "qqRoomId",
      "tgChatId",
      "tgThreadId",
      "instanceId",
      "flags",
      "apiKey",
      "ignoreRegex",
      "ignoreSenders",
      "forwardMode",
      "nicknameMode",
      "commandReplyMode",
      "commandReplyFilter",
      "commandReplyList",
      "commandPolicy",
      "qqChatType",
      "qqDisplayName",
      "tgProvisionedByUserSessionId",
      "autoCreated"
    FROM "ForwardPair"
    WHERE "instanceId" = ${instanceId}
      AND "qqChatType" = ${chatType}
      AND "qqRoomId" = ${BigInt(qqRoomId)}
    LIMIT 1
  `)
  return rows[0] ? normalizeRawPair(rows[0]) : undefined
}

/**
 * 查这个 TG 会话（含话题）在整个库里被哪条配对占着 —— **跨实例**。
 *
 * `ForwardMap.findByTG` 只覆盖本实例，所以“别的实例已经绑了这个群”在内存表里看不见；
 * 而 `ForwardPair_tgChatId_tgThreadId_instanceId_key` 把 instanceId 也算进了唯一键，
 * 数据库也不会替我们挡这一刀。插入前必须显式查一次，否则两个实例会同时往同一个群转发。
 */
async function selectPairOwnerByTgTarget(
  tgChatId: string | number | bigint,
  tgThreadId: bigint | null,
): Promise<{ pairId: number, instanceId: number, qqRoomId: bigint } | undefined> {
  const rows = await executeRows<any>(sql`
    SELECT "id", "instanceId", "qqRoomId"
    FROM "ForwardPair"
    WHERE "tgChatId" = ${BigInt(tgChatId)}
      AND "tgThreadId" IS NOT DISTINCT FROM ${tgThreadId}::bigint
    ORDER BY "instanceId", "id"
    LIMIT 1
  `)
  const row = rows[0]
  if (!row)
    return undefined
  return {
    pairId: Number(row.id),
    instanceId: Number(row.instanceId),
    qqRoomId: BigInt(row.qqRoomId),
  }
}

function findLoadedPairById(forwardMap: ForwardMap, pairId: number): ForwardPairRecord | undefined {
  const all = typeof (forwardMap as any).getAll === 'function' ? (forwardMap as any).getAll() : []
  return Array.isArray(all) ? all.find((pair: ForwardPairRecord) => pair.id === pairId) : undefined
}

/**
 * QQ 反查（`findPairByQQWithChatType`）的回填缓存。
 *
 * 背景：这个函数以前**每次调用都先打一条 18 列的 SELECT**，而 QQ→TG 的每条消息
 * 都要反查一次配对。`ForwardMap` 里本来就有 `byQQ`（键就是 `${type}:${roomId}`），
 * 先查它；只有在内存表里查不到时才回 DB，并把结果回填到这里。
 *
 * - 键：`${instanceId}:${chatType}:${roomId}`
 * - TTL：60 秒（配对改绑 / 停用由 `PairLifecycleService` 与绑定的写路径主动失效；
 *   网页端改绑走的是那边的写路径，这里留一个短 TTL 兜底，避免把消息转到旧群）
 * - 只缓存命中，不缓存"查不到"：新建的配对必须能立刻被查到。
 */
const PAIR_BY_QQ_TTL_MS = 60_000
const PAIR_BY_QQ_MAX_ENTRIES = 512

const pairByQQCache = new Map<string, { pair: TypedForwardPair, expiresAt: number }>()

function pairByQQCacheKey(instanceId: number, chatType: QqChatType, qqRoomId: string | number | bigint): string {
  return `${Number(instanceId)}:${chatType}:${qqRoomId}`
}

/**
 * 失效某个 `(instanceId, chatType, roomId)` 的回填缓存。
 *
 * `flags` 变更 / 配对停用 / 改绑之后**必须**调用：缓存里躺着的是旧记录，
 * 不清掉的话"停用配对"对反查这条快路径不生效。
 */
export function invalidateForwardPairByQQCache(
  instanceId: number | string | bigint,
  qqRoomId: string | number | bigint | null | undefined,
  chatType: unknown = 'group',
): void {
  if (qqRoomId === null || qqRoomId === undefined)
    return
  pairByQQCache.delete(pairByQQCacheKey(Number(instanceId), normalizeQqChatType(chatType), qqRoomId))
}

/** 整表清空（删除配对 / 批量 reload 之后用）。 */
export function clearForwardPairByQQCache(): void {
  pairByQQCache.clear()
}

function findLoadedPairByQQ(
  forwardMap: ForwardMap,
  qqRoomId: string | number | bigint,
  chatType: QqChatType,
): TypedForwardPair | undefined {
  try {
    const rec = forwardMap.findByQQ({ type: chatType, id: qqRoomId })
    if (!rec)
      return undefined
    // 旧库里的记录可能没有 qqChatType（归一化成 group）：私聊/频道请求不能吃它。
    if (normalizeQqChatType((rec as any).qqChatType) !== chatType)
      return undefined
    return attachChatType(rec, chatType)
  }
  catch {
    return undefined
  }
}

function getCachedPairByQQ(key: string): TypedForwardPair | undefined {
  const entry = pairByQQCache.get(key)
  if (!entry)
    return undefined
  if (entry.expiresAt <= Date.now()) {
    pairByQQCache.delete(key)
    return undefined
  }
  return entry.pair
}

function setCachedPairByQQ(key: string, pair: TypedForwardPair): void {
  pairByQQCache.set(key, { pair, expiresAt: Date.now() + PAIR_BY_QQ_TTL_MS })
  while (pairByQQCache.size > PAIR_BY_QQ_MAX_ENTRIES) {
    const oldest = pairByQQCache.keys().next()
    if (oldest.done)
      break
    pairByQQCache.delete(oldest.value)
  }
}

export function normalizeQqChatType(value: unknown): QqChatType {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase().replace(/[\s_-]/g, '')
    return CHAT_TYPE_ALIASES[normalized] ?? 'group'
  }
  return 'group'
}

export function parseQqChatType(value: unknown): QqChatType | undefined {
  if (typeof value !== 'string')
    return undefined
  const normalized = value.trim().toLowerCase().replace(/[\s_-]/g, '')
  return CHAT_TYPE_ALIASES[normalized]
}

export function qqChatTypeFromMessage(msg: UnifiedMessage): QqChatType {
  return msg.chat.type === 'private' ? 'private' : msg.chat.type === 'channel' ? 'channel' : 'group'
}

export function qqChatTypeToMessageChatType(chatType: QqChatType): 'private' | 'group' | 'channel' {
  return chatType === 'private' ? 'private' : chatType === 'channel' ? 'channel' : 'group'
}

export function formatQqChatTypeLabel(chatType: QqChatType): string {
  return chatType === 'private' ? 'QQ 好友' : chatType === 'channel' ? 'QQ 频道' : 'QQ 群'
}

export async function getForwardPairChatType(pair: ForwardPairRecord | undefined | null): Promise<QqChatType> {
  if (!pair)
    return 'group'

  const existing = (pair as any).qqChatType
  if (existing)
    return normalizeQqChatType(existing)

  try {
    const typed = await selectPairById(pair.id)
    if (typed)
      return attachChatType(pair, typed.qqChatType).qqChatType
  }
  catch (error) {
    if (!isMissingPersonalModeColumn(error))
      logger.debug(error, `Failed to read qqChatType for pair ${pair.id}`)
  }

  return 'group'
}

export async function findPairByTGWithChatType(
  forwardMap: ForwardMap,
  tgChatId: string | number | bigint,
  tgThreadId: bigint | undefined,
  allowFallback: boolean,
): Promise<TypedForwardPair | undefined> {
  if (!forwardMap || typeof (forwardMap as any).findByTG !== 'function')
    return undefined
  const pair = forwardMap.findByTG(tgChatId, tgThreadId, allowFallback)
  if (!pair)
    return undefined

  const chatType = await getForwardPairChatType(pair)
  return attachChatType(pair, chatType)
}

export async function findPairByQQWithChatType(
  forwardMap: ForwardMap,
  instanceId: number,
  qqRoomId: string | number | bigint,
  chatType: QqChatType,
): Promise<TypedForwardPair | undefined> {
  if (!forwardMap || typeof (forwardMap as any).findByQQ !== 'function')
    return undefined
  // 1) 内存表优先：`ForwardMap.byQQ` 的键就是 `${type}:${roomId}`，命中就不用碰数据库。
  const fromMap = findLoadedPairByQQ(forwardMap, qqRoomId, chatType)
  if (fromMap)
    return fromMap

  // 2) 回填缓存：内存表里没有、但最近已经从库里查出来的那一份。
  const cacheKey = pairByQQCacheKey(instanceId, chatType, qqRoomId)
  const cached = getCachedPairByQQ(cacheKey)
  if (cached)
    return cached

  // 3) 只有上面都 miss 才真去查那条 18 列的 SELECT。
  try {
    const rawPair = await selectPairByQQ(instanceId, qqRoomId, chatType)
    if (rawPair) {
      const loadedPair = findLoadedPairById(forwardMap, rawPair.id)
      const resolved = loadedPair ? attachChatType(loadedPair, rawPair.qqChatType) : rawPair
      setCachedPairByQQ(cacheKey, resolved)
      return resolved
    }
  }
  catch (error) {
    if (!isMissingPersonalModeColumn(error))
      logger.debug(error, `Failed to find ${chatType} pair by QQ ${qqRoomId}`)
  }

  if (chatType !== 'group')
    return undefined

  const fallback = forwardMap.findByQQ(qqRoomId)
  return fallback ? attachChatType(fallback, 'group') : undefined
}

export async function addForwardPairWithChatType(
  forwardMap: ForwardMap,
  instanceId: number,
  qqRoomId: string | number | bigint,
  tgChatId: string | number | bigint,
  tgThreadId: bigint | undefined,
  chatType: QqChatType,
  metadata: ForwardPairMetadata = {},
): Promise<TypedForwardPair> {
  const normalizedThreadId = tgThreadId ?? null
  const existingByTG = await findPairByTGWithChatType(forwardMap, tgChatId, tgThreadId, false)
  const existingByQQ = await findPairByQQWithChatType(forwardMap, instanceId, qqRoomId, chatType)

  // 这个 TG 会话已经属于另一条配对：以前这里直接 return 旧对象，
  // 调用方拿到 200/“绑定成功”却什么都没改。现在明确报冲突。
  if (existingByTG && (!existingByQQ || existingByTG.id !== existingByQQ.id)) {
    throw new ForwardPairTgConflictError({
      tgChatId,
      tgThreadId: normalizedThreadId,
      instanceId: existingByTG.instanceId ?? instanceId,
      pairId: existingByTG.id,
      qqRoomId: existingByTG.qqRoomId,
    })
  }

  try {
    // 内存表只覆盖本实例：插入/改绑之前都要查一次全库归属，
    // 否则两个实例会各自绑同一个 TG 群，然后同时往那边转发。
    const owner = await selectPairOwnerByTgTarget(tgChatId, normalizedThreadId)
    if (owner && owner.pairId !== existingByQQ?.id) {
      throw new ForwardPairTgConflictError({
        tgChatId,
        tgThreadId: normalizedThreadId,
        instanceId: owner.instanceId,
        pairId: owner.pairId,
        qqRoomId: owner.qqRoomId,
      })
    }

    if (existingByQQ) {
      await db.execute(sql`
        UPDATE "ForwardPair"
        SET
          "tgChatId" = ${BigInt(tgChatId)},
          "tgThreadId" = ${normalizedThreadId},
          "qqChatType" = ${chatType},
          "qqDisplayName" = ${metadata.qqDisplayName ?? existingByQQ.qqDisplayName ?? null},
          "tgProvisionedByUserSessionId" = ${metadata.tgProvisionedByUserSessionId ?? existingByQQ.tgProvisionedByUserSessionId ?? null},
          "autoCreated" = ${metadata.autoCreated ?? existingByQQ.autoCreated ?? false},
          "forwardMode" = ${metadata.forwardMode ?? existingByQQ.forwardMode ?? null},
          "nicknameMode" = ${metadata.nicknameMode ?? existingByQQ.nicknameMode ?? null}
        WHERE "id" = ${existingByQQ.id}
      `)
    }
    else {
      await db.execute(sql`
        INSERT INTO "ForwardPair" (
          "qqRoomId",
          "tgChatId",
          "tgThreadId",
          "instanceId",
          "qqChatType",
          "qqDisplayName",
          "tgProvisionedByUserSessionId",
          "autoCreated",
          "forwardMode",
          "nicknameMode",
          "apiKey"
        )
        VALUES (
          ${BigInt(qqRoomId)},
          ${BigInt(tgChatId)},
          ${normalizedThreadId},
          ${instanceId},
          ${chatType},
          ${metadata.qqDisplayName ?? null},
          ${metadata.tgProvisionedByUserSessionId ?? null},
          ${metadata.autoCreated ?? false},
          ${metadata.forwardMode ?? null},
          ${metadata.nicknameMode ?? null},
          ${crypto.randomUUID()}
        )
      `)
    }

    // 改绑/插入会改动 tgChatId 与 qqChatType：反查缓存必须一起失效。
    invalidateForwardPairByQQCache(instanceId, qqRoomId, chatType)
    await forwardMap.reload()
    const rec = await findPairByTGWithChatType(forwardMap, tgChatId, tgThreadId, false)
    if (!rec)
      throw new Error('绑定失败：操作未生效，请重试')
    return rec
  }
  catch (error) {
    if (isMissingPersonalModeColumn(error)) {
      if (chatType === 'group') {
        const rec = await forwardMap.add(qqRoomId, tgChatId, tgThreadId)
        invalidateForwardPairByQQCache(instanceId, qqRoomId, 'group')
        return attachChatType(rec, 'group')
      }
      throw new Error('数据库尚未应用个人模式迁移，无法绑定 QQ 好友')
    }
    throw error
  }
}

/** 一条配对被自动改指到新会话的现场记录（日志 / 回执直接用）。 */
export interface TgChatMigrationUpdate {
  pairId: number
  instanceId: number
  qqRoomId: string
  oldChatId: string
  newChatId: string
}

/** 迁移自愈的结果：改成功的逐条列出，改失败的留原因（调用方据此 warn + 让用户 /addgroup）。 */
export interface TgChatMigrationOutcome {
  updated: TgChatMigrationUpdate[]
  failed: Array<{ pairId?: number, error: string }>
}

/** 只读 `tgChatId` 及其归属：老库没有个人模式那几列，这里不碰它们。 */
async function selectPairsByTgChatId(tgChatId: bigint, instanceId?: number): Promise<any[]> {
  if (instanceId !== undefined) {
    return await executeRows(sql`
      SELECT "id", "instanceId", "qqRoomId", "qqChatType"
      FROM "ForwardPair"
      WHERE "tgChatId" = ${tgChatId}
        AND "instanceId" = ${instanceId}
    `)
  }
  return await executeRows(sql`
    SELECT "id", "instanceId", "qqRoomId", "qqChatType"
    FROM "ForwardPair"
    WHERE "tgChatId" = ${tgChatId}
  `)
}

/**
 * TG 群升级成超级群之后的**自愈**：把指向旧群的配对改指新群。
 *
 * 为什么需要：TG 的「群 → 超级群」升级会给 `chat.id` 换一个新值（`-100…` 标记 id）。
 * 配对里存的是字符串，换掉之后 `findByTG` 整键 miss，消息进来被当成「没有配对」丢掉，
 * 用户看到的就是**静默断联**，只能人工 `/addgroup` 重绑（Q2TG 的做法见
 * `ConfigController.ts:103-121` / `Pair.ts:92-100`，它同时会把 bot 补回管理员）。
 *
 * 这里复用 `addForwardPairWithChatType()` 的改绑路径，因此：
 * - **apiKey / flags / 昵称模式等字段原样保留**（那条 UPDATE 只写目标与元数据列）；
 * - 新群若已被别的实例/别的配对占着 → 抛 `ForwardPairTgConflictError`，落进 `failed`，
 *   不会造成「两个实例同时往同一个群转发」；
 * - `findPairByQQWithChatType` 的 60 秒反查缓存与内存表都会一起失效 / reload。
 *
 * `updatePair` 只为测试注入：真实调用一律走 `addForwardPairWithChatType`。
 */
export async function applyTgChatMigration(
  forwardMap: ForwardMap,
  oldTgChatId: string | number | bigint,
  newTgChatId: string | number | bigint,
  depsOrInstanceId: { updatePair?: typeof addForwardPairWithChatType, instanceId?: number } | number = {},
  instanceId?: number,
): Promise<TgChatMigrationOutcome> {
  const deps = typeof depsOrInstanceId === 'number' ? {} : (depsOrInstanceId ?? {})
  const filterInstanceId = typeof depsOrInstanceId === 'number'
    ? depsOrInstanceId
    : (instanceId ?? deps.instanceId)
  const newChat = BigInt(newTgChatId)
  const oldChat = BigInt(oldTgChatId)
  const outcome: TgChatMigrationOutcome = { updated: [], failed: [] }
  if (newChat === oldChat)
    return outcome

  const rows = await selectPairsByTgChatId(oldChat, filterInstanceId)
  if (rows.length === 0)
    return outcome

  const updatePair = deps.updatePair ?? addForwardPairWithChatType
  for (const row of rows) {
    const pairId = Number(row.id)
    const instanceId = Number(row.instanceId)
    const qqRoomId = String(row.qqRoomId)
    // 私聊 / 频道不会发生「升级成超级群」；缺列（老库）时 normalize 也给 'group'。
    const chatType = normalizeQqChatType(row.qqChatType)
    try {
      await updatePair(forwardMap, instanceId, row.qqRoomId, newChat, undefined, chatType)
      outcome.updated.push({ pairId, instanceId, qqRoomId, oldChatId: String(oldChat), newChatId: String(newChat) })
    }
    catch (error) {
      logger.warn(
        { pairId, instanceId, qqRoomId, oldChatId: String(oldChat), newChatId: String(newChat), error },
        '[Forward] TG 群迁移后自动更新配对失败，需要人工 /addgroup 重绑',
      )
      outcome.failed.push({ pairId, error: String((error as any)?.message ?? error) })
    }
  }
  return outcome
}

export async function removeForwardPairById(forwardMap: ForwardMap, pairId: number): Promise<boolean> {
  // Use RETURNING instead of the driver's rowCount: bun-sql does not expose the
  // node-postgres { rowCount } shape, so the old check always reported false.
  const res = await db.execute(sql`
    DELETE FROM "ForwardPair"
    WHERE "id" = ${pairId}
    RETURNING "id"
  `)
  await forwardMap.reload()
  // 删除只知道 pairId，直接整表清：这个操作本来就不频繁。
  clearForwardPairByQQCache()
  const rows = (Array.isArray(res) ? res : ((res as any)?.rows ?? [])) as unknown[]
  return rows.length > 0
}
