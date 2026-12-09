import type { ForwardMap, Instance, IQQClient, Telegram } from '../../../runtime-types.js'
import { toBigInt } from '../../../../../shared/utils/bigintIds.js'
import flags from '../../../../../domain/constants/flags.js'
import { telegramSend } from '../../../../../shared/utils/index.js'
import { and, db, eq, or, schema, sql } from '../../../capabilities/db.js'
import { getEventPublisher } from '../../../capabilities/events.js'
import { getLogger } from '../../../capabilities/logging.js'
import { invalidateForwardPairByQQCache } from '../../commands/utils/ForwardPairChatType.js'

const logger = getLogger('PairLifecycle')

/**
 * Bit stored in `ForwardPair.flags` that marks a pair whose target no longer
 * exists (TG chat gone / QQ group gone).
 *
 * It lives here instead of `src/domain/constants/flags.ts` on purpose: this
 * service must be able to land without editing a shared constants file that
 * other work also touches. Moving it into the enum is a pure additive follow-up
 * (it only affects `/flag` display output).
 */
export const PAIR_INACTIVE_FLAG = 1 << 21

/**
 * Bit stored in `ForwardPair.flags` that marks a pair whose **sends** keep failing
 * with a non-retryable error (`CHANNEL_PRIVATE`, `CHAT_WRITE_FORBIDDEN`,
 * `USER_BANNED`, `PEER_ID_INVALID`).
 *
 * Unlike {@link PAIR_INACTIVE_FLAG} it does **not** switch forwarding off: the pair
 * starts working again the moment the rights come back. The bit is a durable
 * "this binding is broken, someone has to look at it" marker; the concrete reason
 * lives on the in-memory pair record (`degradedCause` / `degradedDetail`) and in
 * the one-time warn log, because the table has no text column for it.
 *
 * Bit choice: `flags.ts` ends at `DISABLE_ERROR_NOTIFY` (1 << 20) and
 * `PAIR_INACTIVE_FLAG` already took 1 << 21, so 1 << 22 is the next free one.
 */
export const PAIR_DEGRADED_FLAG = 1 << 22

/**
 * Dedicated lifecycle hard-stop bit stored in `ForwardPair.flags` when a pair is
 * permanently stopped by lifecycle cleanup. Separate from `flags.DISABLE_FORWARD` /
 * `flags.DISABLE_TG2Q` so user-configured flags never poison rebindability.
 */
export const PAIR_LIFECYCLE_HARD_STOP_FLAG = 1 << 23

/**
 * Errors that mean "sending to this pair will never succeed by retrying".
 * Kept as a literal union so the TG->QQ handler can type its own list against it
 * with `import type` (no runtime dependency on this service from the handler).
 */
export type PairDegradedCause
  = | 'CHANNEL_PRIVATE'
    | 'CHAT_WRITE_FORBIDDEN'
    | 'USER_BANNED'
    | 'PEER_ID_INVALID'

/** Default extra bits written together with the inactive marker. */
const DEFAULT_MARK_FLAGS = PAIR_LIFECYCLE_HARD_STOP_FLAG

export type PairUnavailableCause =
  | 'tg-bot-removed'
  | 'tg-chat-unavailable'
  | 'tg-chat-deleted'
  | 'tg-send-failed'
  | 'qq-bot-removed'
  | 'qq-group-unavailable'
  | 'qq-group-dissolved'
  | 'qq-friend-removed'
  | 'qq-send-failed'

export type PairCleanupSide = 'tg' | 'qq'

/** Minimal pair shape {@link PairLifecycleService.markPairDegraded} needs. */
export interface PairDegradedTarget {
  id?: number
  flags?: number | null
  tgChatId?: bigint | number | string
  qqRoomId?: bigint | number | string
  qqChatType?: string | null
}

/**
 * Minimal pair shape {@link markPairInactive} / {@link clearPairInactive} need.
 * In-memory `ForwardMap` records satisfy it (they are the live objects served by
 * `getAll()`), so the sync loop sees the marker without a `reload()`.
 */
export interface PairInactiveTarget extends PairDegradedTarget {
  instanceId?: number
}

export interface PairCleanupResult {
  pairId: number
  side: PairCleanupSide
  cause: PairUnavailableCause
  action: 'marked' | 'deleted' | 'skipped'
}

export interface PairLifecycleOptions {
  /**
   * Physically delete the pair row instead of marking it.
   * Off by default: `Message` history must survive, and a mistaken event must
   * stay recoverable. Requires an explicit opt-in.
   */
  hardDelete?: boolean
  /** Append `[已失效]` to the TG group title (best effort, needs admin rights). */
  retitleTgChat?: boolean
  /** Suffix used when `retitleTgChat` is on. */
  inactiveTitleSuffix?: string
  /** Notify the instance owner in Telegram. */
  notifyAdmin?: boolean
  /** Extra `flags` bits written together with `PAIR_INACTIVE_FLAG`. */
  markFlags?: number
  /** How long to suppress repeated error-driven marks for the same chat. */
  errorThrottleMs?: number
}

interface PairRow {
  id: number
  tgChatId: bigint
  tgThreadId: bigint | null
  qqRoomId: bigint
  qqChatType: string | null
  flags: number | null
  qqDisplayName: string | null
}

const PAIR_COLUMNS = {
  id: schema.forwardPair.id,
  tgChatId: schema.forwardPair.tgChatId,
  tgThreadId: schema.forwardPair.tgThreadId,
  qqRoomId: schema.forwardPair.qqRoomId,
  qqChatType: schema.forwardPair.qqChatType,
  flags: schema.forwardPair.flags,
  qqDisplayName: schema.forwardPair.qqDisplayName,
}

/**
 * 不可恢复的 TG 会话错误的机器码 —— 「目标会话不存在或没权限」。
 *
 * 这份清单同时喂两个地方，不许各写一份：
 *  1. {@link isPermanentTgChatError} 的判定（分类）
 *  2. {@link describePermanentTgChatError} 返回的 reason 文案（日志里那句 `CHANNEL_PRIVATE`）
 *
 * `USER_BANNED_IN_CHANNEL` 必须排在 `USER_BANNED` 前面：短的会被长的命中，反过来不会。
 */
const TG_PERMANENT_CHAT_CODES = [
  'CHANNEL_PRIVATE',
  'CHANNEL_INVALID',
  'CHAT_WRITE_FORBIDDEN',
  'CHAT_ADMIN_REQUIRED',
  'CHAT_ID_INVALID',
  'CHAT_NOT_FOUND',
  'PEER_ID_INVALID',
  'USER_BANNED_IN_CHANNEL',
  'USER_BANNED',
]

/**
 * Errors that mean "this chat will not come back by retrying".
 * Anything else (FLOOD_WAIT, network, 5xx) is transient and ignored here.
 */
const TG_PERMANENT_ERRORS = [
  ...TG_PERMANENT_CHAT_CODES.map(code => new RegExp(code, 'i')),
  /chat not found/i,
  /bot (?:was|is) (?:kicked|banned)/i,
  /(?:kicked|banned) from (?:the )?(?:group|channel|chat)/i,
  /group chat (?:was )?(?:deleted|deactivated)/i,
]

const QQ_PERMANENT_ERRORS = [
  /group[_ ]?not[_ ]?(?:found|exist)/i,
  /GROUP_NOT_EXIST/i,
  /NOT_IN_GROUP/i,
  /群(?:不存在|已解散|已被解散)/,
  /不在(?:该|这个)?群/,
  /(?:kicked|removed) from group/i,
]

function affectedRows(result: unknown): unknown[] {
  if (Array.isArray(result))
    return result
  const rows = (result as any)?.rows
  return Array.isArray(rows) ? rows : []
}

function errorText(error: unknown): string {
  if (!error)
    return ''
  if (typeof error === 'string')
    return error
  const parts = [(error as any)?.message, (error as any)?.description, (error as any)?.cause?.message]
  return parts.filter(part => typeof part === 'string').join(' ')
}

/** True when the pair is already flagged as dead. */
export function isPairInactive(pair: { flags?: number | null } | null | undefined): boolean {
  if (!pair)
    return false
  return (Number(pair.flags ?? 0) & PAIR_INACTIVE_FLAG) !== 0
}

/**
 * True when the pair already carries the degraded marker.
 * In-memory records written by {@link PairLifecycleService.markPairDegraded} also
 * expose the reason (`degradedCause`), so callers can show it without a DB read.
 */
export function isPairDegraded(pair: { flags?: number | null } | null | undefined): boolean {
  if (!pair)
    return false
  return (Number(pair.flags ?? 0) & PAIR_DEGRADED_FLAG) !== 0
}

/** True when the error means the target chat is permanently gone. */
export function isPermanentTgChatError(error: unknown): boolean {
  const text = errorText(error)
  return Boolean(text) && TG_PERMANENT_ERRORS.some(pattern => pattern.test(text))
}

/**
 * 命中的不可恢复码（`CHANNEL_PRIVATE` 这种），给日志和用户提示当 reason 用。
 * 可重试错误（FLOOD_WAIT / 网络 / 5xx）返回 null。
 */
export function describePermanentTgChatError(error: unknown): string | null {
  const text = errorText(error).toUpperCase()
  if (!text)
    return null
  return TG_PERMANENT_CHAT_CODES.find(code => text.includes(code)) ?? null
}

/**
 * 标记「TG 会话不可访问」导致的配对失效 —— 给同步侧（`PersonalSyncService` 的
 * 标题/头像轮询）用。和 {@link PairLifecycleService.handleTgChatUnavailable} 的差别：
 *
 *  - 只置 `PAIR_INACTIVE_FLAG`，**不**顺手写 `DISABLE_FORWARD` / `DISABLE_TG2Q`：
 *    读不到会话是同步侧的事实，转发开关另有发送失败那套（`PAIR_DEGRADED_FLAG`），
 *    轮询不越权改全局开关。
 *  - 只这一位就够：转发入口（`ForwardFeature.shouldSkipInactivePair`）两个方向 +
 *    插件发送都读 `isPairInactive()`，失效配对不会再有发送动作。**刻意**不叠
 *    `DISABLE_FORWARD`：
 *      1. 重新绑定只需清一位 —— 叠了的话漏清一个位，配对就永久停在「半失效」；
 *      2. {@link clearPairInactive} 的硬停用护栏会把 `DISABLE_FORWARD` 当「不可复活」，
 *         于是同步侧自己标的失效反而清不掉，`isPairRebindable()` 也会判成要 `/unbind`；
 *      3. 真正的硬收尾（QQ 群解散、bot 被踢）走 `PairLifecycleService` 的
 *         `markFlags`（含这两个位），语义不混。
 *  - **不删配对、不动 `Message`**（用户删群只标记，数据保守）。
 *  - 内存里的配对记录先改：DB 写失败时下一轮也不会再去撞同一个死目标 ——
 *    这正是「6 个解散的群每半小时刷 20 条 CHANNEL_PRIVATE」的来源。
 *
 * @returns 这一次是否「首次」标上（库里该位还是 0，或内存里原本没置位）
 */
export async function markPairInactive(
  pair: PairInactiveTarget | number,
  cause: string = 'tg-chat-unavailable',
): Promise<boolean> {
  const pairId = Number(typeof pair === 'number' ? pair : pair?.id)
  if (!Number.isFinite(pairId) || pairId <= 0) {
    logger.debug({ cause }, '[PairLifecycle] skip inactive mark: unusable pair id')
    return false
  }

  const target = (typeof pair === 'object' && pair ? pair : undefined) as
    | (PairInactiveTarget & Record<string, unknown>)
    | undefined
  const before = Number(target?.flags ?? 0)
  const firstTimeInMemory = (before & PAIR_INACTIVE_FLAG) === 0
  if (target)
    target.flags = before | PAIR_INACTIVE_FLAG

  let marked = firstTimeInMemory
  try {
    // `flags & PAIR_INACTIVE_FLAG = 0` 让写入本身成为幂等闸门：重复事件更新 0 行。
    const result = await db.execute(sql`
      UPDATE "ForwardPair"
      SET "flags" = (COALESCE("flags", 0) | ${PAIR_INACTIVE_FLAG}::int)
      WHERE "id" = ${pairId}
        AND (COALESCE("flags", 0) & ${PAIR_INACTIVE_FLAG}::int) = 0
      RETURNING "id"
    `)
    marked = affectedRows(result).length > 0
  }
  catch (error) {
    logger.warn({ error, pairId, cause }, '[PairLifecycle] failed to persist inactive marker')
  }

  if (marked) {
    // 反查缓存里那份记录还是「失效前」的模样，不清掉的话内存快路径会继续用它。
    if (target?.instanceId !== undefined)
      invalidateForwardPairByQQCache(target.instanceId, target.qqRoomId, target.qqChatType)
    logger.warn(
      {
        pairId,
        cause,
        tgChatId: target?.tgChatId?.toString?.(),
        qqRoomId: target?.qqRoomId?.toString?.(),
        flag: PAIR_INACTIVE_FLAG,
      },
      `[PairLifecycle] pair ${pairId} marked inactive (${cause}); TG chat inaccessible, rebind or delete`,
    )
  }

  return marked
}

/**
 * 反向操作：配对重新同步成功（用户重建群 / 把 bot 重新拉回来 / 重新绑定）时清掉
 * `PAIR_INACTIVE_FLAG`，让下一轮轮询重新接手。
 *
 * 只清**同步路径**写的那一份：`DISABLE_FORWARD` / `DISABLE_TG2Q` 同时置位的失效来自
 * `handleTgChatUnavailable` 这类硬收尾（QQ 群解散、bot 被踢），不能因为「TG 读得到」
 * 就复活 —— 那条路径的停用有它自己的恢复方式（重新绑定，会走新的 flags 写入）。
 *
 * @returns 这一次是否真的清掉了（DB 写失败但内存已清也算 true，理由同 mark）
 */
export async function clearPairInactive(pair: PairInactiveTarget | number): Promise<boolean> {
  const pairId = Number(typeof pair === 'number' ? pair : pair?.id)
  if (!Number.isFinite(pairId) || pairId <= 0)
    return false

  const target = (typeof pair === 'object' && pair ? pair : undefined) as
    | (PairInactiveTarget & Record<string, unknown>)
    | undefined
  const before = Number(target?.flags ?? 0)
  if ((before & PAIR_INACTIVE_FLAG) === 0)
    return false

  const hardStopMask = PAIR_LIFECYCLE_HARD_STOP_FLAG
  if ((before & hardStopMask) !== 0) {
    logger.debug({ pairId, flags: before }, '[PairLifecycle] keep inactive marker: pair was hard-stopped')
    return false
  }

  if (target)
    target.flags = before & ~PAIR_INACTIVE_FLAG

  try {
    const result = await db.execute(sql`
      UPDATE "ForwardPair"
      SET "flags" = (COALESCE("flags", 0) & ${~PAIR_INACTIVE_FLAG}::int)
      WHERE "id" = ${pairId}
        AND (COALESCE("flags", 0) & ${PAIR_INACTIVE_FLAG}::int) <> 0
        AND (COALESCE("flags", 0) & ${hardStopMask}::int) = 0
      RETURNING "id"
    `)
    if (affectedRows(result).length > 0) {
      logger.info({ pairId }, '[PairLifecycle] pair synced again: inactive marker cleared')
      return true
    }
    return false
  }
  catch (error) {
    logger.warn({ error, pairId }, '[PairLifecycle] failed to clear inactive marker')
    // 内存已经清了，这一轮起同步循环会继续处理它，DB 下次再补。
    return true
  }
}

/** True when the error means the QQ group/friend is permanently gone. */
export function isPermanentQqChatError(error: unknown): boolean {
  const text = errorText(error)
  return Boolean(text) && QQ_PERMANENT_ERRORS.some(pattern => pattern.test(text))
}

/**
 * 配对的被动失效处理（对照 Q2TG `ConfigController.ts:155-180`）。
 *
 * NapGram 的解绑只 `DELETE FROM "ForwardPair"` 一行，被动场景（bot 被踢、群解散/删除）
 * 完全没有处理，配对会一直留在库里往死目标发消息。本服务补上这一半：
 *
 *  - 默认**只标记**：`ForwardPair.flags |= PAIR_INACTIVE_FLAG | DISABLE_FORWARD | DISABLE_TG2Q`
 *  - `Message` 一律不动，`AvatarCache` 也不动
 *  - 物理删除只在 `options.hardDelete === true` 时发生
 *  - 幂等：DB 侧 `flags & PAIR_INACTIVE_FLAG = 0` 条件保证重复事件只处理一次，
 *    进程内再叠一层 in-flight 合并，避免同一次事件并发重复跑收尾动作
 */
export class PairLifecycleService {
  private readonly options: Required<Omit<PairLifecycleOptions, 'markFlags' | 'inactiveTitleSuffix'>> & {
    markFlags: number
    inactiveTitleSuffix?: string
  }
  private readonly inflight = new Map<string, Promise<PairCleanupResult[]>>()
  private readonly errorThrottle = new Map<string, number>()
  private started = false
  private tgChatMemberDescriptor?: any

  constructor(
    private readonly instance: Instance,
    private readonly forwardMap: ForwardMap,
    private readonly qqClient?: IQQClient,
    private readonly tgBot?: Telegram,
    options: PairLifecycleOptions = {},
  ) {
    this.options = {
      hardDelete: options.hardDelete ?? true,
      retitleTgChat: options.retitleTgChat ?? true,
      inactiveTitleSuffix: options.inactiveTitleSuffix,
      notifyAdmin: options.notifyAdmin ?? true,
      markFlags: options.markFlags ?? DEFAULT_MARK_FLAGS,
      errorThrottleMs: options.errorThrottleMs ?? 60_000,
    }
  }

  /** One-liner wiring for the owner feature: build + subscribe in a single call. */
  static attach(
    instance: Instance,
    forwardMap: ForwardMap,
    qqClient?: IQQClient,
    tgBot?: Telegram,
    options?: PairLifecycleOptions,
  ): PairLifecycleService {
    const service = new PairLifecycleService(instance, forwardMap, qqClient, tgBot, options)
    service.start()
    return service
  }

  // ---------------------------------------------------------------- handlers

  /**
   * TG 群不可用：bot 被踢、群被删除、群不可达。
   * 会清理该 TG chat 下的**所有** thread 配对。
   */
  async handleTgChatUnavailable(
    tgChatId: string | number | bigint,
    cause: PairUnavailableCause = 'tg-chat-unavailable',
  ): Promise<PairCleanupResult[]> {
    const id = toBigInt(tgChatId)
    if (id === undefined) {
      logger.debug({ tgChatId }, '[PairLifecycle] ignore TG chat unavailable: unusable id')
      return []
    }

    return this.coalesce(`tg:${id}`, async () => {
      const rows = await this.selectPairsByTg(id)
      if (!rows.length) {
        logger.debug({ tgChatId: id.toString(), cause }, '[PairLifecycle] no pair for unavailable TG chat')
        return []
      }
      return await this.cleanup(rows, 'tg', cause)
    })
  }

  /**
   * QQ 群/好友不可用：群解散、bot 被移出群、群被删除。
   * 会清理该 QQ chat 下的所有配对（群号正负两种落库形式都匹配）。
   */
  async handleQqChatUnavailable(
    qqRoomId: string | number | bigint,
    instanceId?: number,
    cause: PairUnavailableCause = 'qq-group-unavailable',
  ): Promise<PairCleanupResult[]> {
    if (instanceId !== undefined && instanceId !== null && Number(instanceId) !== Number(this.instance.id)) {
      logger.debug(
        { qqRoomId: String(qqRoomId), instanceId, selfInstanceId: this.instance.id },
        '[PairLifecycle] ignore QQ chat unavailable from another instance',
      )
      return []
    }

    const raw = toBigInt(qqRoomId)
    if (raw === undefined) {
      logger.debug({ qqRoomId }, '[PairLifecycle] ignore QQ chat unavailable: unusable id')
      return []
    }
    const abs = raw < BigInt(0) ? -raw : raw

    return this.coalesce(`qq:${abs}:${cause}`, async () => {
      const allRows = await this.selectPairsByQq(abs)
      const rows = allRows.filter((row) => {
        const type = String(row.qqChatType ?? 'group')
        if (cause === 'qq-friend-removed')
          return type === 'private'
        if (cause === 'qq-group-dissolved' || cause === 'qq-bot-removed')
          return type !== 'private'
        return true
      })
      if (!rows.length) {
        logger.debug({ qqRoomId: abs.toString(), cause }, '[PairLifecycle] no pair for unavailable QQ chat')
        return []
      }
      logger.warn(
        { qqRoomId: abs.toString(), pairCount: rows.length, cause },
        '[PairLifecycle] QQ chat unavailable for bound pair(s), cleaning up',
      )
      return await this.cleanup(rows, 'qq', cause)
    })
  }

  /**
   * 发送失败侧信号（可选接线）。只对“永久性”错误下手，FLOOD_WAIT / 网络抖动一律忽略。
   */
  noteTgChatError(tgChatId: string | number | bigint, error: unknown): void {
    if (!isPermanentTgChatError(error))
      return
    const id = toBigInt(tgChatId)
    if (id === undefined || this.throttled(`tg:${id}`))
      return
    void this.handleTgChatUnavailable(id, 'tg-send-failed')
      .catch(err => logger.warn({ err, tgChatId: id.toString() }, '[PairLifecycle] TG error-driven cleanup failed'))
  }

  /** QQ 发送失败侧信号（可选接线），语义同上。 */
  noteQqChatError(qqRoomId: string | number | bigint, error: unknown): void {
    if (!isPermanentQqChatError(error))
      return
    const id = toBigInt(qqRoomId)
    if (id === undefined || this.throttled(`qq:${id}`))
      return
    void this.handleQqChatUnavailable(id, this.instance.id, 'qq-send-failed')
      .catch(err => logger.warn({ err, qqRoomId: id.toString() }, '[PairLifecycle] QQ error-driven cleanup failed'))
  }

  // ------------------------------------------------------- degraded pairs

  /**
   * 发送侧「重试也不会好」的失败（`CHANNEL_PRIVATE` 那类）：`flags |= PAIR_DEGRADED_FLAG`，
   * 但**不**关闭转发 —— 权限恢复后立刻又能发，和 `handleTgChatUnavailable` 的停用不是一回事。
   *
   * 返回值只在第一次（库里该位还是 0）为 true：调用方拿它决定要不要喊人，50 条
   * `CHANNEL_PRIVATE` 因此只会产出一条告警 + 一条用户可见提示。
   * 失败原因写进内存里的配对记录（`degradedCause` / `degradedDetail` / `degradedAt`）——
   * `ForwardPair` 表没有存原因的文字列，flags 才是持久化的那一份。
   */
  async markPairDegraded(
    pair: PairDegradedTarget | number,
    cause: PairDegradedCause | string,
    detail?: string,
  ): Promise<boolean> {
    const pairId = Number(typeof pair === 'number' ? pair : pair?.id)
    if (!Number.isFinite(pairId) || pairId <= 0) {
      logger.debug({ cause }, '[PairLifecycle] skip degraded mark: unusable pair id')
      return false
    }

    if (pair && typeof pair === 'object') {
      const target = pair as Record<string, unknown>
      target.degradedCause = cause
      target.degradedAt = Date.now()
      if (detail)
        target.degradedDetail = detail
    }

    let marked = false
    try {
      // `flags & PAIR_DEGRADED_FLAG = 0` 让写入本身成为幂等闸门：重复事件更新 0 行。
      const result = await db.execute(sql`
        UPDATE "ForwardPair"
        SET "flags" = ("flags" | ${PAIR_DEGRADED_FLAG}::int)
        WHERE "id" = ${pairId}
          AND (COALESCE("flags", 0) & ${PAIR_DEGRADED_FLAG}::int) = 0
        RETURNING "id"
      `)
      marked = affectedRows(result).length > 0
    }
    catch (error) {
      logger.warn({ error, pairId, cause }, '[PairLifecycle] failed to mark pair degraded')
      return false
    }

    if (marked) {
      invalidateForwardPairByQQCache(
        this.instance.id,
        (pair as PairDegradedTarget)?.qqRoomId,
        (pair as PairDegradedTarget)?.qqChatType,
      )
      logger.warn(
        {
          pairId,
          cause,
          detail,
          tgChatId: (pair as PairDegradedTarget)?.tgChatId?.toString?.(),
          qqRoomId: (pair as PairDegradedTarget)?.qqRoomId?.toString?.(),
          flag: PAIR_DEGRADED_FLAG,
        },
        `[PairLifecycle] pair ${pairId} marked degraded (${cause}); retrying will not help, rebind or restore permissions`,
      )
    }

    return marked
  }

  // ------------------------------------------------------------- subscription

  /**
   * 订阅现有的被动事件。不改别人的监听器，只追加自己的。
   * 需要的能力缺失时静默降级到“错误驱动 + 显式调用”路径。
   */
  start(): void {
    if (this.started)
      return
    this.started = true
    this.attachQqListeners()
    this.attachTgListeners()
  }

  stop(): void {
    if (!this.started)
      return
    this.started = false
    try {
      this.qqClient?.off?.('group.decrease', this.onQqGroupDecrease as any)
      this.qqClient?.off?.('friend.decrease', this.onQqFriendDecrease as any)
    }
    catch (error) {
      logger.debug({ error }, '[PairLifecycle] failed to detach QQ listeners')
    }
    try {
      const dispatcher: any = (this.tgBot as any)?.dispatcher
      if (this.tgChatMemberDescriptor !== undefined) {
        if (typeof dispatcher?.removeUpdateHandler === 'function') {
          dispatcher.removeUpdateHandler(this.tgChatMemberDescriptor)
        }
        else {
          dispatcher?.offChatMemberUpdate?.(this.onTgChatMemberUpdate)
        }
        this.tgChatMemberDescriptor = undefined
      }
    }
    catch (error) {
      logger.debug({ error }, '[PairLifecycle] failed to detach TG listeners')
    }
  }

  // ------------------------------------------------------------------ internals

  private attachQqListeners(): void {
    if (!this.qqClient || typeof (this.qqClient as any).on !== 'function')
      return
    try {
      this.qqClient.on('group.decrease', this.onQqGroupDecrease as any)
      this.qqClient.on('friend.decrease', this.onQqFriendDecrease as any)
    }
    catch (error) {
      logger.debug({ error }, '[PairLifecycle] failed to attach QQ listeners')
    }
  }

  private attachTgListeners(): void {
    const dispatcher: any = (this.tgBot as any)?.dispatcher
    if (!dispatcher || (typeof dispatcher.addUpdateHandler !== 'function' && typeof dispatcher.onChatMemberUpdate !== 'function')) {
      logger.debug('[PairLifecycle] TG dispatcher has no addUpdateHandler()/onChatMemberUpdate(); use error-driven or explicit calls')
      return
    }
    try {
      if (typeof dispatcher.addUpdateHandler === 'function') {
        const descriptor = {
          name: 'chat_member' as const,
          callback: this.onTgChatMemberUpdate,
        }
        dispatcher.addUpdateHandler(descriptor)
        this.tgChatMemberDescriptor = descriptor
      }
      else {
        dispatcher.onChatMemberUpdate(this.onTgChatMemberUpdate)
        this.tgChatMemberDescriptor = this.onTgChatMemberUpdate
      }
    }
    catch (error) {
      logger.debug({ error }, '[PairLifecycle] failed to attach TG chat-member listener')
    }
  }

  /**
   * NapCat `notice.group_decrease` 归一化后带 (groupId, uin[, { subType, operatorId }])。
   * - uin 缺失/'0'：群解散这类系统事件，按群不可用处理
   * - uin 是自己：bot 被踢 / 自己退群 → 配对失效
   * - uin 是别人：普通成员退群，**与配对无关**，原样放过
   *
   * 旧写法 `if (left && left !== '0' && selfUin && left !== selfUin) return` 把「身份未知」
   * 和「不是我」揉成一个条件：`selfUin` 拿不到时（启动早期 `qqClient.uin` 还没填、个人号
   * 尚未 refresh）整条守卫短路失效 —— 任何一个陌生人退群都会被当成 `qq-bot-removed`，
   * 把整个配对打进 `PAIR_INACTIVE_FLAG` 的**永久静音**（`ForwardFeature` 两向全停、
   * 只留 debug，只能重绑恢复）。所以这里显式三分支：身份不明就什么都不做。
   */
  private onQqGroupDecrease = (
    groupId: string,
    uin?: string,
    meta?: { subType?: string, operatorId?: string },
  ): void => {
    try {
      const left = String(uin ?? '').trim()
      const normalizeUin = (value: unknown): string => {
        const str = value !== undefined && value !== null ? String(value).trim() : ''
        return !str || str === '0' ? '' : str
      }
      const selfUin = normalizeUin((this.qqClient as any)?.uin)
        || normalizeUin((this.instance as any)?.qq?.uin)
        || normalizeUin((this.instance as any)?.qqUin)
      const subType = String(meta?.subType ?? '').trim().toLowerCase()
      const isDisband = subType === 'disband'
      const operatorId = meta?.operatorId !== undefined ? String(meta.operatorId) : undefined

      // ① 群解散（subType === 'disband'）或「没有退群者」的系统事件：与谁退群无关，按群解散处理。
      if (isDisband || !left || left === '0') {
        this.markQqChatUnavailableSoon(groupId, 'qq-group-dissolved')
        return
      }

      // ② 自己的 QQ 号还不知道 → **无法判断退群者到底是不是自己**，绝不能据空身份
      //    判定「自己被踢」：一次误判就是整群删除/静音，代价远大于放过这一条事件
      //    （真被踢时发送侧还有 error-driven 的降级路径兜着）。
      if (!selfUin) {
        logger.warn(
          {
            groupId,
            leftUin: left,
            subType: subType || undefined,
            operatorId,
            cause: 'self-uin-unknown',
          },
          '[PairLifecycle] qqClient.uin 未知，无法判断退群者是否本 bot，忽略该 group.decrease（配对保持 active）',
        )
        return
      }

      // ③ 别人退群：配对不受影响（旧代码里这条判断会被空 selfUin 短路掉）。
      if (left !== selfUin) {
        logger.debug(
          { groupId, leftUin: left, selfUin, subType: subType || undefined, operatorId },
          '[PairLifecycle] group member left, pair untouched',
        )
        return
      }

      // ④ 自己退群 / 被踢：sub_type（`kick_me` = 被踢）只写进日志，处置相同。
      logger.debug(
        { groupId, selfUin, subType: subType || undefined, operatorId, cause: 'qq-bot-removed' },
        '[PairLifecycle] bot itself left the QQ group, checking bound pairs',
      )
      this.markQqChatUnavailableSoon(groupId, 'qq-bot-removed')
    }
    catch (error) {
      logger.warn({ error }, '[PairLifecycle] failed to handle group decrease')
    }
  }

  private markQqChatUnavailableSoon(groupId: string, cause: PairUnavailableCause): void {
    void this.handleQqChatUnavailable(groupId, this.instance.id, cause)
      .catch(error => logger.warn({ error, groupId }, '[PairLifecycle] group decrease cleanup failed'))
  }

  private onQqFriendDecrease = (uin: string): void => {
    try {
      void this.handleQqChatUnavailable(uin, this.instance.id, 'qq-friend-removed')
        .catch(error => logger.warn({ error, uin }, '[PairLifecycle] friend decrease cleanup failed'))
    }
    catch (error) {
      logger.warn({ error }, '[PairLifecycle] failed to handle friend decrease')
    }
  }

  private onTgChatMemberUpdate = (update: any): 'continue' => {
    // Observation only. mtcute also emits member updates for our own account on
    // initial sync and on permission changes, so acting on them disabled pairs
    // that were perfectly usable ("tg-bot-removed" notices for six live chats).
    // Deactivation now happens only when an actual send fails (error-driven
    // path), which cannot be a false positive.
    try {
      if (!update || update.isSelf !== true)
        return 'continue'
      logger.debug({
        type: update.type,
        chatId: update.chat?.id ?? update.raw?.channelId ?? update.raw?.chatId,
      }, '[PairLifecycle] TG chat member update (observed, not acted on)')
    }
    catch (error) {
      logger.debug({ error }, '[PairLifecycle] failed to inspect TG chat member update')
    }
    return 'continue'
  }

  private coalesce(key: string, task: () => Promise<PairCleanupResult[]>): Promise<PairCleanupResult[]> {
    const pending = this.inflight.get(key)
    if (pending)
      return pending
    const run = task().finally(() => this.inflight.delete(key))
    this.inflight.set(key, run)
    return run
  }

  private throttled(key: string): boolean {
    const now = Date.now()
    const last = this.errorThrottle.get(key)
    if (last !== undefined && now - last < this.options.errorThrottleMs)
      return true
    this.errorThrottle.set(key, now)
    return false
  }

  private async selectPairsByTg(tgChatId: bigint): Promise<PairRow[]> {
    const rows = await db.select(PAIR_COLUMNS)
      .from(schema.forwardPair)
      .where(and(
        eq(schema.forwardPair.instanceId, Number(this.instance.id)),
        eq(schema.forwardPair.tgChatId, tgChatId),
      ))
    return rows as PairRow[]
  }

  private async selectPairsByQq(qqRoomId: bigint): Promise<PairRow[]> {
    const roomId = qqRoomId === BigInt(0) ? [BigInt(0)] : [qqRoomId, -qqRoomId]
    const roomFilter = roomId.length === 1
      ? eq(schema.forwardPair.qqRoomId, roomId[0])
      : or(
          eq(schema.forwardPair.qqRoomId, roomId[0]),
          eq(schema.forwardPair.qqRoomId, roomId[1]),
        )

    const rows = await db.select(PAIR_COLUMNS)
      .from(schema.forwardPair)
      .where(and(
        eq(schema.forwardPair.instanceId, Number(this.instance.id)),
        roomFilter,
      ))
    return rows as PairRow[]
  }

  private async cleanup(rows: PairRow[], side: PairCleanupSide, cause: PairUnavailableCause): Promise<PairCleanupResult[]> {
    const results: PairCleanupResult[] = []
    let changed = false
    let ownerNotified = false

    for (const row of rows) {
      if (!this.options.hardDelete && isPairInactive(row)) {
        results.push({ pairId: row.id, side, cause, action: 'skipped' })
        continue
      }

      const action: PairCleanupResult['action'] = this.options.hardDelete ? 'deleted' : 'marked'
      const firstTime = this.options.hardDelete
        ? await this.deletePair(row)
        : await this.markPair(row)

      results.push({ pairId: row.id, side, cause, action: firstTime ? action : 'skipped' })
      if (!firstTime)
        continue

      // 停用/删除之后必须把 QQ 反查缓存里那份旧记录清掉：否则内存快路径还在
      // 拿着停用前的 pair 继续转发，"停用"对这条路径不生效。
      invalidateForwardPairByQQCache(this.instance.id, row.qqRoomId, row.qqChatType)

      changed = true
      await this.afterCleanup(row, side, cause, !ownerNotified)
      ownerNotified = true
    }

    if (changed)
      await this.reloadForwardMap()

    return results
  }

  /** Moves the pair into the "dead, keep the history" state. Returns false when it was already marked. */
  private async markPair(row: PairRow): Promise<boolean> {
    const mask = PAIR_INACTIVE_FLAG | Number(this.options.markFlags ?? 0)
    // `flags & PAIR_INACTIVE_FLAG = 0` makes the write itself the idempotency guard:
    // a duplicate event updates zero rows and therefore re-runs no side effects.
    const result = await db.execute(sql`
      UPDATE "ForwardPair"
      SET "flags" = ("flags" | ${mask}::int)
      WHERE "id" = ${row.id}
        AND (COALESCE("flags", 0) & ${PAIR_INACTIVE_FLAG}::int) = 0
      RETURNING "id"
    `)
    return affectedRows(result).length > 0
  }

  /** Explicit opt-in only: `options.hardDelete`. `Message` rows are never touched. */
  private async deletePair(row: PairRow): Promise<boolean> {
    logger.warn({ pairId: row.id }, '[PairLifecycle] hardDelete enabled: removing ForwardPair row (Message history kept)')
    const result = await db.execute(sql`
      DELETE FROM "ForwardPair"
      WHERE "id" = ${row.id}
      RETURNING "id"
    `)
    return affectedRows(result).length > 0
  }

  private async afterCleanup(row: PairRow, side: PairCleanupSide, cause: PairUnavailableCause, notifyOwner = true): Promise<void> {
    const action = this.options.hardDelete ? 'deleted' : 'marked inactive'
    logger.warn(
      {
        pairId: row.id,
        side,
        cause,
        tgChatId: row.tgChatId?.toString?.() ?? String(row.tgChatId),
        qqRoomId: row.qqRoomId?.toString?.() ?? String(row.qqRoomId),
        action,
      },
      `[PairLifecycle] pair ${row.id} ${action} (${cause})`,
    )

    // TG 群还活着、只是 QQ 目标没了：尽力把标题标记出来。
    if (side === 'qq')
      await this.retitleTgChat(row, cause)

    if (notifyOwner)
      await this.notifyAdmin(row, side, cause)
    this.publishNotice(row, side, cause)
  }

  private resolveRetitlePrefix(cause: PairUnavailableCause): string {
    switch (cause) {
      case 'qq-group-dissolved':
      case 'qq-group-unavailable':
        return '[已解散] '
      case 'qq-bot-removed':
        return '[已退群] '
      case 'qq-friend-removed':
        return '[已删除好友] '
      default:
        return '[已失效] '
    }
  }

  private async retitleTgChat(row: PairRow, cause: PairUnavailableCause): Promise<void> {
    if (!this.options.retitleTgChat)
      return

    const mergedFlags = Number(row.flags ?? 0) | Number((this.instance as any)?.flags ?? 0)
    if ((mergedFlags & flags.NAME_LOCKED) !== 0)
      return

    const chatId = telegramSend.normalizeTelegramChatId(row.tgChatId) as any
    const candidates: Array<Telegram | undefined> = [
      this.tgBot,
      (this.instance as any)?.tgUserBot?.isOnline ? (this.instance as any).tgUserBot : undefined,
    ]

    for (const agent of candidates) {
      if (!agent || typeof (agent as any).getChat !== 'function')
        continue
      try {
        const chat: any = await (agent as any).getChat(chatId)
        const title = String(chat?.chat?.title ?? chat?.title ?? '')
        const editTitle = chat?.editTitle
        if (!title || typeof editTitle !== 'function')
          continue

        if (this.options.inactiveTitleSuffix) {
          if (title.includes(this.options.inactiveTitleSuffix))
            return
          await editTitle.call(chat, `${title}${this.options.inactiveTitleSuffix}`)
          logger.info({ pairId: row.id }, '[PairLifecycle] TG chat title marked as inactive')
          return
        }

        if (title.startsWith('[已'))
          return
        const prefix = this.resolveRetitlePrefix(cause)
        await editTitle.call(chat, `${prefix}${title}`)
        logger.info({ pairId: row.id, prefix }, '[PairLifecycle] TG chat title prefixed after QQ cleanup')
        return
      }
      catch (error) {
        logger.debug({ error, pairId: row.id }, '[PairLifecycle] failed to retitle TG chat (best effort)')
      }
    }
  }

  private async notifyAdmin(row: PairRow, side: PairCleanupSide, cause: PairUnavailableCause): Promise<void> {
    if (!this.options.notifyAdmin)
      return
    try {
      const ownerId = Number((this.instance as any).owner ?? 0)
      if (!ownerId || !this.tgBot)
        return
      if (Number((this.instance as any).flags ?? 0) & flags.DISABLE_ERROR_NOTIFY)
        return

      const statusLabel = this.options.hardDelete ? '已清理删除' : '已停用'
      const text = side === 'tg'
        ? `⚠️ 【配对失效】Telegram 会话 ${row.tgChatId.toString()} 已不可用（${cause}），配对 #${row.id} ${statusLabel}（QQ：${row.qqRoomId.toString()}）。历史消息保留，重新绑定即可恢复。`
        : `⚠️ 【配对失效】QQ 会话 ${row.qqRoomId.toString()} 已不可用（${cause}），配对 #${row.id} ${statusLabel}（TG：${row.tgChatId.toString()}）。历史消息保留，重新绑定即可恢复。`

      await this.tgBot.sendText(telegramSend.normalizeTelegramChatId(ownerId) as any, text, {
        linkPreview: { disable: true },
      } as any)
    }
    catch (error) {
      logger.debug({ error, pairId: row.id }, '[PairLifecycle] failed to notify owner (best effort)')
    }
  }

  private publishNotice(row: PairRow, side: PairCleanupSide, cause: PairUnavailableCause): void {
    try {
      const publisher: any = getEventPublisher?.()
      if (!publisher || typeof publisher.publishNotice !== 'function')
        return
      void Promise.resolve(publisher.publishNotice({
        instanceId: this.instance.id,
        platform: side,
        noticeType: 'pair-unavailable',
        groupId: (side === 'qq' ? row.qqRoomId : row.tgChatId).toString(),
        timestamp: Date.now(),
        raw: {
          pairId: row.id,
          cause,
          action: this.options.hardDelete ? 'deleted' : 'marked-inactive',
          tgChatId: row.tgChatId.toString(),
          qqRoomId: row.qqRoomId.toString(),
        },
      })).catch((error: unknown) => logger.debug({ error }, '[PairLifecycle] publishNotice failed'))
    }
    catch (error) {
      logger.debug({ error }, '[PairLifecycle] publishNotice threw (ignored)')
    }
  }

  private async reloadForwardMap(): Promise<void> {
    try {
      await (this.forwardMap as any)?.reload?.()
    }
    catch (error) {
      logger.warn({ error }, '[PairLifecycle] failed to reload forward map after cleanup')
    }
  }
}

export default PairLifecycleService
