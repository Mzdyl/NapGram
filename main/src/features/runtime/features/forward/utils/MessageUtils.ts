import type { UnifiedMessage } from '@napgram/message-kit'
import type { Instance, IQQClient, Telegram } from '../../../runtime-types.js'
import { and, db, eq, schema } from '../../../capabilities/db.js'
import { telegramSend } from '../../../../../shared/utils/index.js'
import { isInstanceAdmin } from '../../../admin-access.js'
import { getLogger } from '../../../capabilities/logging.js'
import { describePermanentTgChatError, isPermanentTgChatError, markPairInactive } from '../services/PairLifecycleService.js'

const logger = getLogger('MessageUtils')

/**
 * 同一个 chat 的失败日志/静默窗口。
 *
 * `CHANNEL_PRIVATE` 是**永久**错误：每次 `/mode` 之类的命令都会再撞一次，13 小时日志里
 * 同一个死目标就刷了 6 条。窗口内只保留一条 warn，发送也直接跳过（不可能成功）。
 */
const TG_REPLY_FAIL_WINDOW_MS = 10 * 60 * 1000
/** 「这个 chat 已知发不出去」的静默窗口：比 warn 窗口短一半，恢复得比日志快。 */
const TG_REPLY_COOLDOWN_MS = 5 * 60 * 1000

/**
 * 把 mtcute / grammy 抛出来的错误压成一行 `code: message`（`400 CHANNEL_PRIVATE`）。
 *
 * 为什么不让 logger 自己序列化：pino 风格的 logger 会把 `err.stack` 原样带出来，而
 * **Bun 的 stack 第一行是源码帧**（`19 |   is(text) {` / `20 |     return this.text === text;`），
 * 于是线上日志长这样：
 *
 *   WARN [MessageUtils] Failed to send TG reply: 19 |   is(text) {
 *   20 |     return this.text === text;
 *   …
 *   error: Telegram API error 400: CHANNEL_PRIVATE
 *
 * 真正的 `400 CHANNEL_PRIVATE` 被埋在最后几行，按关键词 `grep` 都搜不到。这里只留一行
 * 「错误码 + 机器码」，既够定位，也不会再有人把它当成代码帧读。
 */
export function formatTelegramError(error: unknown): string {
  if (!error)
    return 'unknown error'
  if (typeof error === 'string')
    return error.replace(/\s+/g, ' ').trim() || 'unknown error'

  const err = error as any
  const code = err?.code ?? err?.error_code ?? err?.errorCode ?? err?.status
  // mtcute 的 RpcError：`text` 是 TL 机器码（CHANNEL_PRIVATE），`message` 已经是完整句子
  const label = err?.text ?? err?.description ?? err?.errorMessage ?? err?.message
  const text = typeof label === 'string' ? label.replace(/\s+/g, ' ').trim() : ''
  // `message` 本身常带 `Telegram API error 400: `，避免打出 `400 Telegram API error 400: X`
  const tail = text.replace(/^Telegram API error\s+\d+:\s*/i, '')

  if (code !== undefined && code !== null && String(code).trim()) {
    const head = String(code).trim()
    return tail ? (tail.startsWith(head) ? tail : `${head} ${tail}`) : head
  }
  if (tail)
    return tail
  try {
    return String(error).replace(/\s+/g, ' ').trim() || 'unknown error'
  }
  catch {
    return 'unknown error'
  }
}

/** chat 维度的失败状态（warn 限流 + 静默窗口）。 */
const chatFailureState = new Map<string, { warnedAt: number, silentUntil: number, cause: string }>()

/** 测试用：清掉模块级的限流状态。 */
export function resetTelegramReplyFailureState(): void {
  chatFailureState.clear()
}

function chatKey(chatId: string | number | bigint): string {
  return String(telegramSend.normalizeTelegramChatId(chatId))
}

/**
 * 把「TG 会话不可访问」落到配对上（`PAIR_INACTIVE_FLAG`），否则下一次、下一条命令
 * 还会接着撞同一个死目标。
 *
 * `replyTG` 手上只有 `chatId`，没有 pair：直接按 `ForwardPair.tgChatId` 反查，把指向这个
 * 会话的配对全部标失效（一个 chat 在正常部署里只会有一条）。`markPairInactive` 是幂等的
 * （DB 侧 `flags & PAIR_INACTIVE_FLAG = 0` 当闸门），这里失败也绝不影响命令本身。
 */
async function markChatPairsInactive(
  chatId: string | number | bigint,
  cause: string,
  instanceId?: number,
): Promise<void> {
  let tgChatId: bigint
  try {
    const raw = telegramSend.normalizeTelegramChatId(chatId)
    tgChatId = typeof raw === 'bigint' ? raw : BigInt(String(raw))
  }
  catch {
    logger.debug(`[MessageUtils] skip pair invalidation: unusable tgChatId ${String(chatId)}`)
    return
  }

  try {
    const whereClause = instanceId !== undefined
      ? and(eq(schema.forwardPair.tgChatId, tgChatId), eq(schema.forwardPair.instanceId, Number(instanceId)))
      : eq(schema.forwardPair.tgChatId, tgChatId)

    const rows = await db
      .select({
        id: schema.forwardPair.id,
        flags: schema.forwardPair.flags,
        tgChatId: schema.forwardPair.tgChatId,
        tgThreadId: schema.forwardPair.tgThreadId,
        qqRoomId: schema.forwardPair.qqRoomId,
        qqChatType: schema.forwardPair.qqChatType,
        instanceId: schema.forwardPair.instanceId,
      })
      .from(schema.forwardPair)
      .where(whereClause)

    if (!rows.length) {
      logger.debug(`[MessageUtils] no pair bound to tgChatId=${String(tgChatId)}，only logging the failure`)
      return
    }
    for (const row of rows)
      await markPairInactive(row as any, cause)
  }
  catch (e) {
    // 反查/标记失败绝不能把「回复失败」升级成「命令崩了」
    logger.debug(`[MessageUtils] pair invalidation failed for tgChatId=${String(chatId)}: ${formatTelegramError(e)}`)
  }
}

/**
 * 消息处理工具
 */
export class MessageUtils {
  /**
   * 填充 QQ @提及显示名。
   */
  static async populateAtDisplayNames(msg: UnifiedMessage, qqClient: IQQClient): Promise<void> {
    if (msg.chat.type !== 'group') {
      return
    }

    const nameCache = new Map<string, string>()
    for (const content of msg.content) {
      if (content.type !== 'at') {
        continue
      }

      const userId = String(content.data?.userId ?? '')
      if (!userId) {
        continue
      }

      // @全体成员：NapCat 的 at 段 `qq` 是 `all`，不是真实 UIN——查不到群名片，
      // 也不能把 `all` 当名字发出去。文案对齐 Q2TG 的 `@全体成员`。
      if (userId === 'all' || content.data?.isAll === true) {
        content.data.userName = '全体成员'
        continue
      }

      const cached = nameCache.get(userId)
      if (cached) {
        content.data.userName = cached
        continue
      }

      const providedName = (content.data?.userName || '').trim()
      if (providedName && providedName !== userId) {
        nameCache.set(userId, providedName)
        content.data.userName = providedName
        continue
      }

      try {
        const memberInfo = await qqClient.getGroupMemberInfo(msg.chat.id, userId)
        const card = memberInfo?.card?.trim()
        const nickname = memberInfo?.nickname?.trim()
        const resolvedName = card || nickname || userId

        content.data.userName = resolvedName
        nameCache.set(userId, resolvedName)
      }
      catch (error) {
        logger.warn(error, `Failed to resolve @ mention name for ${userId} in group ${msg.chat.id}`)
        content.data.userName = providedName || userId
        nameCache.set(userId, content.data.userName)
      }
    }
  }

  /**
   * 检查是否为管理员
   */
  static isAdmin(userId: string, instance: Instance): boolean {
    return isInstanceAdmin(userId, instance.owner)
  }

  /**
   * 发送 Telegram 回复
   *
   * 失败处理的两条硬规则：
   *  1. **日志只打一行 `code: message`**（`400 CHANNEL_PRIVATE`），不要 `String(e)` /
   *     不要直接把 error 对象交给 logger —— Bun 的 stack 第一行是源码帧，`grep` 关键词搜不到。
   *  2. **永久错误不再重试**：`CHANNEL_PRIVATE` 这类错误重发一万次也一样，命中后
   *     按 chat 限流 warn 一次、把配对标记失效（`markPairInactive`），并在冷却窗口内
   *     直接跳过发送 —— 否则每个命令都会再撞一次死目标、再刷一条日志。
   */
  static async replyTG(
    tgBot: Telegram,
    chatId: string | number | bigint,
    text: string,
    replyTo?: string | number | bigint,
    instanceId?: number,
  ): Promise<void> {
    const key = chatKey(chatId)
    const state = chatFailureState.get(key)
    const now = Date.now()
    if (state && state.silentUntil > now) {
      logger.debug(`[MessageUtils] skip TG reply to ${key}: still cooling down after ${state.cause}`)
      return
    }

    try {
      await tgBot.sendText(
        telegramSend.normalizeTelegramChatId(chatId),
        text,
        telegramSend.buildTelegramTextSendParams(replyTo),
      )
      // 发得出去 = 之前的冷却作废（群被拉回来了）
      if (state)
        chatFailureState.delete(key)
    }
    catch (error) {
      const detail = formatTelegramError(error)
      const cause = describePermanentTgChatError(error) ?? (isPermanentTgChatError(error) ? 'permanent' : null)
      const warnedAt = state?.warnedAt ?? 0
      const shouldWarn = now - warnedAt >= TG_REPLY_FAIL_WINDOW_MS
      if (shouldWarn) {
        logger.warn(
          cause
            ? `[MessageUtils] Failed to send TG reply to ${key}: ${detail}（永久错误，不再重试；配对将标记失效）`
            : `[MessageUtils] Failed to send TG reply to ${key}: ${detail}`,
        )
      }
      else {
        logger.debug(`[MessageUtils] Failed to send TG reply to ${key}: ${detail}（同 chat 10 分钟内已 warn 过）`)
      }

      chatFailureState.set(key, {
        warnedAt: shouldWarn ? now : warnedAt,
        silentUntil: cause ? now + TG_REPLY_COOLDOWN_MS : (state?.silentUntil ?? 0),
        cause: cause ?? detail,
      })

      // 永久错误：把指向这个会话的 pair 标失效，下一次连发送都不会再发生
      if (cause)
        await markChatPairsInactive(chatId, cause, instanceId)
    }
  }
}
