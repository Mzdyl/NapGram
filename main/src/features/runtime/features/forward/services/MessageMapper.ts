import type { MessageContent, UnifiedMessage } from '@napgram/message-kit'
import { bunEnv } from '../../../../../shared/utils/runtime.js'
import { db, sql } from '../../../capabilities/db.js'
import { getLogger } from '../../../capabilities/logging.js'
import { buildReplyPreviewFromMessage, lookupReplyPreview, rememberReplyPreview, renderContent, summarizeReplyText } from '../utils/render.js'

/** 取被引用消息的超时：引用预览是锦上添花，绝不拖住转发本身 */
const REPLY_PREVIEW_TIMEOUT_MS = 3000
const INT32_MIN = -2_147_483_648
const INT32_MAX = 2_147_483_647

type QqChatType = 'private' | 'group' | 'channel'

interface MessageInsertValues {
  qqChatType: QqChatType
  qqRoomId: bigint
  qqSenderId: bigint
  time: number
  seq: number
  realSeq?: string | null
  rand: bigint
  pktnum: number
  tgChatId: bigint
  tgMsgId: bigint
  tgSenderId: bigint
  tgMessageText?: string | null
  tgFileId?: bigint | null
  instanceId: number
  nick?: string | null
  brief: string
}

function toSignedInt64(value: unknown, fallback = BigInt(0)): bigint {
  if (value === undefined || value === null || value === '')
    return BigInt.asIntN(64, fallback)
  if (typeof value === 'bigint')
    return BigInt.asIntN(64, value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      return BigInt.asIntN(64, fallback)
    return BigInt.asIntN(64, BigInt(Math.trunc(value)))
  }
  const str = String(value).trim()
  if (!/^-?\d+$/.test(str))
    return BigInt.asIntN(64, fallback)
  try {
    return BigInt.asIntN(64, BigInt(str))
  }
  catch {
    return BigInt.asIntN(64, fallback)
  }
}

export function extractTgTextAndFileId(tgMsg: any): { tgMessageText: string | null, tgFileId: bigint | null } {
  const rawText = tgMsg?.text ?? tgMsg?.caption ?? tgMsg?.raw?.message ?? null
  const tgMessageText = typeof rawText === 'string'
    ? rawText
    : (rawText !== null && rawText !== undefined ? String(rawText) : null)

  const rawFileId = tgMsg?.media?.id
    ?? tgMsg?.media?.raw?.id
    ?? tgMsg?.raw?.media?.photo?.id
    ?? tgMsg?.raw?.media?.document?.id
    ?? tgMsg?.media?.fileId
    ?? tgMsg?.fileId
  let tgFileId: bigint | null = null
  if (rawFileId !== undefined && rawFileId !== null) {
    const str = String(rawFileId).trim()
    if (/^-?\d+$/.test(str)) {
      try {
        tgFileId = BigInt.asIntN(64, BigInt(str))
      }
      catch {
        tgFileId = null
      }
    }
  }
  return { tgMessageText, tgFileId }
}

function isMissingRealSeqColumn(error: unknown): boolean {
  const text = String((error as any)?.message ?? error ?? '')
  return /realSeq/i.test(text) && /does not exist|no such column/i.test(text)
}

export class ForwardMapper {
  private readonly logger = getLogger('ForwardFeature')

  constructor(
    private readonly contentRenderer: (content: MessageContent) => string = renderContent,
  ) { }

  private shouldSkipPersistence() {
    // Avoid touching the real database during test runs.
    return bunEnv.NODE_ENV === 'test'
  }

  private getQqChatTypeFromPair(pair: any): QqChatType {
    return pair?.qqChatType === 'private' ? 'private' : pair?.qqChatType === 'channel' ? 'channel' : 'group'
  }

  private getQqChatTypeFromMessage(msg: UnifiedMessage): QqChatType {
    return msg.chat?.type === 'private' ? 'private' : msg.chat?.type === 'channel' ? 'channel' : 'group'
  }

  private async executeRows<T = any>(query: any): Promise<T[]> {
    const res = await db.execute(query)
    // bun-sql returns an array directly, node-postgres returns { rows }.
  return (Array.isArray(res) ? res : ((res as any)?.rows ?? [])) as T[]
  }

  private async insertMessage(values: MessageInsertValues): Promise<void> {
    try {
      await db.execute(sql`
        INSERT INTO "Message" (
          "qqChatType",
          "qqRoomId",
          "qqSenderId",
          "time",
          "seq",
          "realSeq",
          "rand",
          "pktnum",
          "tgChatId",
          "tgMsgId",
          "tgSenderId",
          "tgMessageText",
          "tgFileId",
          "instanceId",
          "nick",
          "brief"
        )
        VALUES (
          ${values.qqChatType},
          ${values.qqRoomId},
          ${values.qqSenderId},
          ${values.time},
          ${values.seq},
          ${values.realSeq ?? null},
          ${values.rand},
          ${values.pktnum},
          ${values.tgChatId},
          ${values.tgMsgId},
          ${values.tgSenderId},
          ${values.tgMessageText ?? null},
          ${values.tgFileId ?? null},
          ${values.instanceId},
          ${values.nick ?? null},
          ${values.brief}
        )
      `)
    }
    catch (error) {
      if (!isMissingRealSeqColumn(error))
        throw error
      await db.execute(sql`
        INSERT INTO "Message" (
          "qqChatType",
          "qqRoomId",
          "qqSenderId",
          "time",
          "seq",
          "rand",
          "pktnum",
          "tgChatId",
          "tgMsgId",
          "tgSenderId",
          "tgMessageText",
          "tgFileId",
          "instanceId",
          "nick",
          "brief"
        )
        VALUES (
          ${values.qqChatType},
          ${values.qqRoomId},
          ${values.qqSenderId},
          ${values.time},
          ${values.seq},
          ${values.rand},
          ${values.pktnum},
          ${values.tgChatId},
          ${values.tgMsgId},
          ${values.tgSenderId},
          ${values.tgMessageText ?? null},
          ${values.tgFileId ?? null},
          ${values.instanceId},
          ${values.nick ?? null},
          ${values.brief}
        )
      `)
    }
  }

  private pickFirstDefined(...values: any[]) {
    return values.find(value => value !== undefined && value !== null && value !== '')
  }

  private normalizeRealSeq(value: unknown): string | null {
    if (value === undefined || value === null || value === '')
      return null
    if (typeof value === 'bigint')
      return value >= BigInt(0) ? value.toString() : null
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value))
        return null
      return String(value)
    }
    const str = String(value).trim()
    if (!/^\d+$/.test(str))
      return null
    return str
  }

  private toSignedInt32OrNull(value: unknown): number | null {
    if (value === undefined || value === null)
      return null
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (!trimmed || !/^-?\d+$/.test(trimmed))
        return null
      const numeric = Number(trimmed)
      if (!Number.isSafeInteger(numeric) || numeric < INT32_MIN || numeric > INT32_MAX)
        return null
      return numeric
    }
    if (typeof value === 'bigint') {
      if (value < BigInt(INT32_MIN) || value > BigInt(INT32_MAX))
        return null
      return Number(value)
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || !Number.isInteger(value))
        return null
      if (value < INT32_MIN || value > INT32_MAX)
        return null
      return value
    }
    return null
  }

  private toSignedInt32(value: unknown, fallback = 0): number {
    const parsed = this.toSignedInt32OrNull(value)
    if (parsed !== null)
      return parsed
    if (typeof value === 'number' && Number.isFinite(value)) {
      const truncated = Math.trunc(value)
      if (truncated >= INT32_MIN && truncated <= INT32_MAX)
        return truncated
    }
    return fallback
  }

  private normalizeBigInt(value: unknown, fallback = BigInt(0)): bigint {
    return toSignedInt64(value, fallback)
  }

  private getReceiptRaw(receipt: any) {
    return receipt?.raw ?? receipt?.data ?? receipt ?? {}
  }

  private getReceiptMessageId(receipt: any) {
    const raw = this.getReceiptRaw(receipt)
    return this.pickFirstDefined(
      receipt?.messageId,
      receipt?.message_id,
      receipt?.id,
      raw?.message_id,
      raw?.messageId,
      raw?.id,
    )
  }

  private getReceiptSeq(receipt: any) {
    const raw = this.getReceiptRaw(receipt)
    return this.toSignedInt32(this.pickFirstDefined(
      receipt?.seq,
      receipt?.messageSeq,
      receipt?.message_seq,
      raw?.seq,
      raw?.messageSeq,
      raw?.message_seq,
      raw?.fetched?.message_id,
      raw?.fetched?.messageId,
      this.getReceiptMessageId(receipt),
    ), 0)
  }

  async saveTgToQqMapping(unified: UnifiedMessage, tgMsg: any, receipt: any, pair: any) {
    if (this.shouldSkipPersistence()) {
      return
    }
    const raw = this.getReceiptRaw(receipt)
    const msgId = this.getReceiptMessageId(receipt)
    if (!msgId) {
      this.logger.warn('TG->QQ forwarded but no messageId in receipt, cannot save mapping.')
      return
    }
    try {
      const nick = unified.sender?.name || tgMsg?.sender?.name || tgMsg?.sender?.username || tgMsg?.sender?.displayName || null
      const seq = this.getReceiptSeq(receipt)
      const realSeq = this.normalizeRealSeq(this.pickFirstDefined(receipt?.realSeq, receipt?.real_seq, raw?.real_seq, raw?.realSeq, raw?.fetched?.real_seq, raw?.fetched?.realSeq))
      const rand = BigInt.asIntN(64, this.normalizeBigInt(this.pickFirstDefined(receipt?.rand, raw?.rand, raw?.fetched?.rand)))
      const pktnum = this.toSignedInt32(this.pickFirstDefined(receipt?.pktnum, receipt?.pktNum, raw?.pktnum, raw?.pktNum, raw?.fetched?.pktnum, raw?.fetched?.pktNum), 1)
      const time = this.toSignedInt32(this.pickFirstDefined(receipt?.time, raw?.time, raw?.fetched?.time), Math.floor(Date.now() / 1000))
      const qqSenderId = BigInt.asIntN(64, this.normalizeBigInt(this.pickFirstDefined(receipt?.senderId, raw?.sender_id, raw?.user_id, raw?.sender?.user_id, raw?.fetched?.sender_id, raw?.fetched?.user_id, raw?.fetched?.sender?.user_id)))
      const { tgMessageText, tgFileId } = extractTgTextAndFileId(tgMsg)
      await this.insertMessage({
        qqChatType: this.getQqChatTypeFromPair(pair),
        qqRoomId: BigInt.asIntN(64, this.normalizeBigInt(pair.qqRoomId)),
        qqSenderId,
        time,
        seq,
        realSeq,
        rand,
        pktnum,
        tgChatId: BigInt.asIntN(64, this.normalizeBigInt(pair.tgChatId)),
        tgMsgId: BigInt.asIntN(64, this.normalizeBigInt(tgMsg?.id)),
        tgSenderId: BigInt.asIntN(64, this.normalizeBigInt(tgMsg?.sender?.id)),
        tgMessageText,
        tgFileId,
        instanceId: pair.instanceId,
        nick,
        brief: unified.content.map(c => this.contentRenderer(c)).join(' ').slice(0, 50),
      })
      this.logger.debug(`Saved TG->QQ mapping: seq=${seq} <-> tgMsgId=${tgMsg.id}`)
    }
    catch (e) {
      this.logger.warn(e, 'Failed to save TG->QQ message mapping:')
    }
  }

  async saveMessage(qqMsg: UnifiedMessage, tgMsg: any, instanceId: number, qqRoomId: bigint, tgChatId: bigint) {
    if (this.shouldSkipPersistence()) {
      return
    }
    try {
      const raw = qqMsg.metadata?.raw || {}
      const rawSender = raw?.sender || {}
      const card = typeof rawSender.card === 'string' ? rawSender.card.trim() : ''
      const nickname = typeof rawSender.nickname === 'string' ? rawSender.nickname.trim() : ''
      const senderName = typeof qqMsg.sender?.name === 'string' ? qqMsg.sender.name.trim() : ''
      const nick = card || nickname || senderName || null
      const seq = this.toSignedInt32(this.pickFirstDefined(raw.message_id, raw.seq), 0)
      const realSeq = this.normalizeRealSeq(this.pickFirstDefined(raw?.real_seq, raw?.realSeq))
      const rand = BigInt.asIntN(64, this.normalizeBigInt(raw.rand))
      const time = this.toSignedInt32(Math.floor(qqMsg.timestamp / 1000), Math.floor(Date.now() / 1000))
      const qqSenderId = BigInt.asIntN(64, this.normalizeBigInt(qqMsg.sender?.id))
      const tgMsgId = BigInt.asIntN(64, this.normalizeBigInt(tgMsg?.id))
      const tgSenderId = BigInt.asIntN(64, this.normalizeBigInt(tgMsg?.sender?.id))
      const { tgMessageText, tgFileId } = extractTgTextAndFileId(tgMsg)

      await this.insertMessage({
        qqChatType: this.getQqChatTypeFromMessage(qqMsg),
        qqRoomId: BigInt.asIntN(64, this.normalizeBigInt(qqRoomId)),
        qqSenderId,
        time,
        seq,
        realSeq,
        rand,
        pktnum: this.toSignedInt32(0, 0),
        tgChatId: BigInt.asIntN(64, this.normalizeBigInt(tgChatId)),
        tgMsgId,
        tgSenderId,
        tgMessageText,
        tgFileId,
        instanceId,
        nick,
        brief: qqMsg.content.map(c => this.contentRenderer(c)).join(' ').slice(0, 50),
      })
    }
    catch (e) {
      this.logger.warn(e, 'Failed to save message mapping:')
    }
  }

  async findTgMsgId(instanceId: number, qqRoomId: bigint, qqMsgId: string, qqChatType: QqChatType = 'group'): Promise<bigint | undefined> {
    const trimmed = String(qqMsgId ?? '').trim()
    if (!trimmed) {
      this.logger.debug('TG Msg ID not found for reply')
      return undefined
    }

    const numericId = this.toSignedInt32OrNull(trimmed)
    if (numericId !== null) {
      this.logger.debug(`Finding TG Msg ID by seq: instanceId=${instanceId}, qqRoomId=${qqRoomId}, seq=${numericId}`)
      const bySeq = (await this.executeRows<{ tgMsgId: string | number | bigint }>(sql`
        SELECT "tgMsgId"
        FROM "Message"
        WHERE "instanceId" = ${instanceId}
          AND "qqChatType" = ${qqChatType}
          AND "qqRoomId" = ${qqRoomId}
          AND "seq" = ${numericId}
          AND "ignoreDelete" = false
        ORDER BY "id" DESC
        LIMIT 1
      `))[0]
      if (bySeq) {
        this.logger.debug(`Found TG Msg ID by seq: ${bySeq.tgMsgId}`)
        return BigInt(bySeq.tgMsgId)
      }
    }

    if (this.shouldSkipPersistence()) {
      return undefined
    }

    // 没命中 seq = 被引用的那条消息不在我们的映射里（订阅前的旧消息、或对方自己删了）。
    // 以前这里拿 `msgId` 当 `qqSenderId` 再查一次 —— 纯幻觉代码，永不命中，等于没有兜底。
    // 现在改成**真的有用**的事：把被引用消息的「昵称 + 摘要」取回来喂给 render 的引用预览，
    // 让正文至少长得像 `(回复 张三：你好…)` 而不是一个内部 message_id。
    await this.resolveReplyPreview(instanceId, qqRoomId, trimmed, qqChatType)

    this.logger.debug('TG Msg ID not found for reply')
    return undefined
  }

  /**
   * 取回「被引用的那条消息」，缓存成 `(回复 昵称：摘要…)` 需要的预览。
   *
   * 两条路，先便宜后贵：
   *  ① 我们自己落过库：`Message.nick` + `Message.brief` 就是「昵称 + 前 50 字」，零 RPC；
   *  ② 库里没有：走 QQ 客户端的 `get_msg`（Q2TG `NapCatClient/client.ts:105-112` 同款做法）。
   * 取不到（超时 / 被撤 / 客户端不在）就缓存 `null`，正文降级成 `(回复了一条消息)`。
   *
   * 缓存按 message_id 命中，同一条被引用消息在整个进程里只取一次 —— 一条消息被回复 N 次时
   * 也只有第一次真的打 RPC。
   */
  async resolveReplyPreview(
    instanceId: number,
    qqRoomId: bigint,
    qqMsgId: string,
    qqChatType: QqChatType = 'group',
  ): Promise<void> {
    const messageId = String(qqMsgId ?? '').trim()
    if (!messageId || !/^-?\d+$/.test(messageId))
      return

    // undefined = 没查过；null = 查过但没有 —— 两种都不该再打一次 RPC
    if (lookupReplyPreview(messageId) !== undefined)
      return

    if (this.shouldSkipPersistence()) {
      return
    }

    const numericId = this.toSignedInt32OrNull(messageId)
    if (numericId !== null) {
      try {
        const row = (await this.executeRows<{ nick?: string | null, brief?: string | null }>(sql`
          SELECT "nick", "brief"
          FROM "Message"
          WHERE "instanceId" = ${instanceId}
            AND "qqChatType" = ${qqChatType}
            AND "qqRoomId" = ${qqRoomId}
            AND "seq" = ${numericId}
            AND "ignoreDelete" = false
          ORDER BY "id" DESC
          LIMIT 1
        `))[0]

        const localName = typeof row?.nick === 'string' ? row.nick.trim() : ''
        const localText = summarizeReplyText(row?.brief)
        if (localName || localText) {
          rememberReplyPreview(messageId, { name: localName, text: localText })
          this.logger.debug(`Reply preview resolved from db: ${messageId}`)
          return
        }
      }
      catch (e) {
        this.logger.warn(e, 'Failed to read reply preview from db:')
      }
    }

    const client = await this.resolveQqClient(instanceId)
    if (!client) {
      rememberReplyPreview(messageId, null)
      return
    }

    try {
      const referenced = await this.withNullOnTimeout(client.getMessage(messageId), REPLY_PREVIEW_TIMEOUT_MS)
      rememberReplyPreview(messageId, buildReplyPreviewFromMessage(referenced))
      this.logger.debug(`Reply preview resolved from get_msg: ${messageId}`)
    }
    catch (e) {
      rememberReplyPreview(messageId, null)
      this.logger.warn(e, `Failed to fetch referenced message ${messageId} for reply preview:`)
    }
  }

  /**
   * 从实例注册表拿 QQ 客户端（只为了 `get_msg`）。
   *
   * 不注入构造函数：`ForwardMapper` 被三个 handler 各自 `new` 出来，其中两个（TG→QQ 方向）
   * 根本不需要这一步；按实例 id 惰性解析既不改构造签名，也不会在无实例的测试里炸。
   */
  private async resolveQqClient(instanceId: number): Promise<{ getMessage: (id: string) => Promise<any> } | undefined> {
    try {
      const { instanceRegistry } = await import('../../../instance-registry.js')
      const instance = instanceRegistry.getById(instanceId) as any
      const client = instance?.qqClient
      if (!client || typeof client.getMessage !== 'function')
        return undefined
      return client
    }
    catch {
      return undefined
    }
  }

  /**
   * 取引用是**锦上添花**：超时就当取不到，绝不拖住这条消息的转发。
   *
   * 与 `shared/utils/promise.ts` 的 `withTimeout` **语义不同**（那个超时是 reject）：
   * 这里把超时折成 `null`，调用方据此走「引用预览为空」的既有分支。名字里带
   * `Null` 就是为了别让人误以为它能直接换掉共享实现。
   */
  private async withNullOnTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs)
        }),
      ])
    }
    finally {
      if (timer)
        clearTimeout(timer)
    }
  }

  async findQqSource(instanceId: number, tgChatId: bigint, tgMsgId: bigint) {
    return await this.findLatestActiveTgMapping(instanceId, tgChatId, tgMsgId)
  }

  async findLatestActiveTgMapping(instanceId: number, tgChatId: bigint, tgMsgId: bigint) {
    if (this.shouldSkipPersistence()) {
      return undefined
    }
    this.logger.debug(`Finding QQ source: instanceId=${instanceId}, tgChatId=${tgChatId}, tgMsgId=${tgMsgId}`)
    type SourceRow = {
      seq?: number
      realSeq?: string | number | bigint | null
      rand?: string | number | bigint
      pktnum?: number
      qqRoomId?: string | number | bigint
      qqChatType?: string
      qqSenderId?: string | number | bigint
      time?: number
      tgMessageText?: string | null
      tgFileId?: string | number | bigint | null
      nick?: string | null
      brief?: string | null
    }
    let msg: SourceRow | undefined
    try {
      msg = (await this.executeRows<SourceRow>(sql`
        SELECT "seq", "realSeq", "rand", "pktnum", "qqRoomId", "qqChatType", "qqSenderId", "time", "tgMessageText", "tgFileId", "nick", "brief"
        FROM "Message"
        WHERE "tgChatId" = ${BigInt(tgChatId)}
          AND "tgMsgId" = ${tgMsgId}
          AND "instanceId" = ${instanceId}
          AND "ignoreDelete" = false
        ORDER BY "id" DESC
        LIMIT 1
      `))[0]
    }
    catch (error) {
      if (!isMissingRealSeqColumn(error))
        throw error
      msg = (await this.executeRows<SourceRow>(sql`
        SELECT "seq", "rand", "pktnum", "qqRoomId", "qqChatType", "qqSenderId", "time", "tgMessageText", "tgFileId", "nick", "brief"
        FROM "Message"
        WHERE "tgChatId" = ${BigInt(tgChatId)}
          AND "tgMsgId" = ${tgMsgId}
          AND "instanceId" = ${instanceId}
          AND "ignoreDelete" = false
        ORDER BY "id" DESC
        LIMIT 1
      `))[0]
    }
    this.logger.debug(`Found QQ source: ${msg ? 'yes' : 'no'} (seq=${msg?.seq})`)
    if (!msg)
      return undefined
    const { realSeq: rawRealSeq, ...rest } = msg
    const normalizedRealSeq = this.normalizeRealSeq(rawRealSeq)
    return {
      ...rest,
      rand: msg.rand === undefined ? undefined : BigInt(msg.rand),
      qqRoomId: msg.qqRoomId === undefined ? undefined : BigInt(msg.qqRoomId),
      qqChatType: msg.qqChatType === 'private' ? 'private' : msg.qqChatType === 'channel' ? 'channel' : 'group',
      qqSenderId: msg.qqSenderId === undefined ? undefined : BigInt(msg.qqSenderId),
      ...(normalizedRealSeq !== null ? { realSeq: normalizedRealSeq } : {}),
      ...(msg.tgMessageText !== undefined ? { tgMessageText: msg.tgMessageText } : {}),
      ...(msg.tgFileId !== undefined && msg.tgFileId !== null ? { tgFileId: BigInt(msg.tgFileId) } : {}),
    }
  }

  async markIgnoreDelete(instanceId: number, tgChatId: bigint, tgMsgId: bigint): Promise<void> {
    if (this.shouldSkipPersistence())
      return
    await db.execute(sql`
      UPDATE "Message"
      SET "ignoreDelete" = true
      WHERE "instanceId" = ${instanceId}
        AND "tgChatId" = ${BigInt(tgChatId)}
        AND "tgMsgId" = ${BigInt(tgMsgId)}
    `)
  }

  async existsQqMessage(instanceId: number, qqChatType: QqChatType, qqRoomId: bigint, seq: number | string): Promise<boolean> {
    if (this.shouldSkipPersistence())
      return false
    if (typeof seq === 'string' && seq.trim() === '')
      return false
    const normalizedSeq = this.toSignedInt32OrNull(seq)
    if (normalizedSeq === null)
      return false
    const rows = await this.executeRows<{ id?: number }>(sql`
      SELECT "id"
      FROM "Message"
      WHERE "instanceId" = ${instanceId}
        AND "qqChatType" = ${qqChatType}
        AND "qqRoomId" = ${BigInt(qqRoomId)}
        AND "seq" = ${normalizedSeq}
      LIMIT 1
    `)
    return rows.length > 0
  }

  async findTgTargetByQqSeq(
    instanceId: number,
    qqRoomId: string | number | bigint,
    seq: number | string,
    qqChatType: QqChatType = 'group',
  ): Promise<{ tgChatId: bigint, tgMsgId: bigint } | undefined> {
    if (this.shouldSkipPersistence())
      return undefined
    if (typeof seq === 'string' && seq.trim() === '')
      return undefined
    const normalizedSeq = this.toSignedInt32OrNull(seq)
    if (normalizedSeq === null)
      return undefined

    let roomIdBigInt: bigint
    try {
      roomIdBigInt = BigInt(qqRoomId)
    }
    catch {
      return undefined
    }

    const row = (await this.executeRows<{ tgChatId?: string | number | bigint, tgMsgId?: string | number | bigint }>(sql`
      SELECT "tgChatId", "tgMsgId"
      FROM "Message"
      WHERE "instanceId" = ${instanceId}
        AND "qqChatType" = ${qqChatType}
        AND "qqRoomId" = ${roomIdBigInt}
        AND "seq" = ${normalizedSeq}
        AND "ignoreDelete" = false
      ORDER BY "id" DESC
      LIMIT 1
    `))[0]

    if (!row || row.tgChatId === undefined || row.tgChatId === null || row.tgMsgId === undefined || row.tgMsgId === null)
      return undefined

    return {
      tgChatId: BigInt(row.tgChatId),
      tgMsgId: BigInt(row.tgMsgId),
    }
  }
}
