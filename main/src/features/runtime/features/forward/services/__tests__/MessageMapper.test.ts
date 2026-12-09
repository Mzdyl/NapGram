import type { UnifiedMessage } from '@napgram/message-kit'
import { bunEnv } from '../../../../../../shared/utils/runtime.js'
import { db } from '@napgram/db-kit'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { clearReplyPreviewCache, lookupReplyPreview, renderContent } from '../../utils/render.js'
import { extractTgTextAndFileId, ForwardMapper } from '../MessageMapper.js'

const loggerMocks = { debug: mock(), info: mock(), warn: mock(), error: mock() }

function queryResult(rows: Record<string, unknown>[] = [], rowCount = rows.length) {
  return {
    rows,
    rowCount,
    command: 'SELECT',
    oid: 0,
    fields: [],
  }
}

mock.module('@napgram/db-kit', () => ({
  db: { execute: mock().mockResolvedValue({ rows: [], rowCount: 1, command: 'SELECT', oid: 0, fields: [] }) },
  sql: mock((strings: TemplateStringsArray, ...values: unknown[]) => ({ strings: [...strings], values })),
}))

mock.module('@napgram/logger-kit', () => ({
  getLogger: mock(() => loggerMocks),
}))

const originalNodeEnv = bunEnv.NODE_ENV

function createQqMessage(overrides: Partial<UnifiedMessage> = {}): UnifiedMessage {
  return {
    id: 'qq-1',
    platform: 'qq',
    sender: { id: '10001', name: 'Sender Name' },
    chat: { id: '20002', type: 'group', name: 'Group Name' },
    content: [{ type: 'text', data: { text: 'hello' } }, { type: 'image', data: { url: 'https://example.test/a.jpg' } }],
    timestamp: 1_700_000_500_000,
    metadata: { raw: { message_id: 123, rand: 456, sender: { card: ' Group Card ', nickname: ' Nick ' } } },
    ...overrides,
  } as UnifiedMessage
}

function createTgUnified(overrides: Partial<UnifiedMessage> = {}): UnifiedMessage {
  return {
    id: 'tg-1',
    platform: 'telegram',
    sender: { id: '30003', name: 'TG Sender' },
    chat: { id: '-10040004', type: 'group', name: 'TG Group' },
    content: [{ type: 'text', data: { text: 'from tg' } }, { type: 'file', data: { filename: 'report.txt' } }],
    timestamp: 1_700_000_600_000,
    metadata: {},
    ...overrides,
  } as UnifiedMessage
}

describe('forwardMapper', () => {
  let mapper: ForwardMapper
  let dateSpy: any

  beforeEach(() => {
    mapper = new ForwardMapper()
    bunEnv.NODE_ENV = 'production'
    dateSpy = spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    ;(db.execute as any).mockClear()
    ;(db.execute as any).mockResolvedValue({ rows: [], rowCount: 1, command: 'SELECT', oid: 0, fields: [] })
    loggerMocks.debug.mockClear()
    loggerMocks.info.mockClear()
    loggerMocks.warn.mockClear()
    loggerMocks.error.mockClear()
    clearReplyPreviewCache()
  })

  afterEach(() => {
    bunEnv.NODE_ENV = originalNodeEnv
    if (dateSpy)
      dateSpy.mockRestore()
  })

  it('skips persistence in test runs', async () => {
    bunEnv.NODE_ENV = 'test'
    await mapper.saveTgToQqMapping(createTgUnified(), { id: 88 }, { messageId: 99 }, { instanceId: 7, qqRoomId: BigInt(20002), tgChatId: BigInt(-10040004) })
    await mapper.saveMessage(createQqMessage(), { id: 77 }, 7, BigInt(20002), BigInt(-10040004))
    const source = await mapper.findQqSource(7, BigInt(-10040004), BigInt(77))
    expect(db.execute).not.toHaveBeenCalled()
    expect(source).toBeUndefined()
  })

  it('stores TG to QQ mappings with receipt variants and rendered brief text', async () => {
    await mapper.saveTgToQqMapping(createTgUnified({ sender: { id: '30003' } as any }), { id: 88, text: 'hello tg', media: { id: '9001' }, sender: { id: 30003, username: 'tg-user' } }, { data: { message_id: 99, real_seq: 199 } }, { instanceId: 7, qqRoomId: BigInt(20002), tgChatId: BigInt(-10040004), qqChatType: 'private' })
    expect(db.execute).toHaveBeenCalledTimes(1)
    const query = (db.execute as any).mock.calls[0][0] as any
    expect(query.values).toEqual(['private', BigInt(20002), BigInt(0), 1_700_000_000, 99, '199', BigInt(0), 1, BigInt(-10040004), BigInt(88), BigInt(30003), 'hello tg', BigInt(9001), 7, 'tg-user', 'from tg [文件:report.txt]'])
    expect(loggerMocks.debug).toHaveBeenCalledWith('Saved TG->QQ mapping: seq=99 <-> tgMsgId=88')
  })

  it('stores enriched TG to QQ receipt fields from fetched raw message data', async () => {
    await mapper.saveTgToQqMapping(createTgUnified(), { id: 88, sender: { id: 30003 } }, { messageId: '99', raw: { message_id: 99, fetched: { sender: { user_id: 777 }, time: 1_700_000_777, rand: 123456789, pktnum: 2, real_seq: 456 } } }, { instanceId: 7, qqRoomId: BigInt(20002), tgChatId: BigInt(-10040004), qqChatType: 'group' })
    const query = (db.execute as any).mock.calls[0][0] as any
    expect(query.values[2]).toBe(BigInt(777))
    expect(query.values[3]).toBe(1_700_000_777)
    expect(query.values[4]).toBe(99)
    expect(query.values[5]).toBe('456')
    expect(query.values[6]).toBe(BigInt(123456789))
    expect(query.values[7]).toBe(2)
  })

  it('warns when TG to QQ receipt has no message id', async () => {
    await mapper.saveTgToQqMapping(createTgUnified(), { id: 88 }, {}, { instanceId: 7, qqRoomId: BigInt(20002), tgChatId: BigInt(-10040004) })
    expect(db.execute).not.toHaveBeenCalled()
    expect(loggerMocks.warn).toHaveBeenCalledWith('TG->QQ forwarded but no messageId in receipt, cannot save mapping.')
  })

  it('logs database failures while saving TG to QQ mappings', async () => {
    const error = new Error('insert failed');
    (db.execute as any).mockRejectedValueOnce(error)
    await mapper.saveTgToQqMapping(createTgUnified(), { id: 88, sender: { id: 30003 } }, { id: 99 }, { instanceId: 7, qqRoomId: BigInt(20002), tgChatId: BigInt(-10040004) })
    expect(loggerMocks.warn).toHaveBeenCalledWith(error, 'Failed to save TG->QQ message mapping:')
  })

  it('stores QQ to TG mappings using raw sender fields and message metadata', async () => {
    await mapper.saveMessage(createQqMessage({ metadata: { raw: { message_id: 123, real_seq: 888, rand: 456, sender: { card: ' Group Card ', nickname: ' Nick ' } } } }), { id: 77, text: 'hello', media: { id: '555' }, sender: { id: 90001 } }, 7, BigInt(20002), BigInt(-10040004))
    const query = (db.execute as any).mock.calls[0][0] as any
    expect(query.values).toEqual(['group', BigInt(20002), BigInt(10001), 1_700_000_500, 123, '888', BigInt(456), 0, BigInt(-10040004), BigInt(77), BigInt(90001), 'hello', BigInt(555), 7, 'Group Card', 'hello [图片]'])
  })

  it('falls back to sender name and defaults when saving QQ messages', async () => {
    await mapper.saveMessage(createQqMessage({ sender: { id: '10001', name: ' Sender Fallback ' }, chat: { id: '10001', type: 'private', name: 'Private' }, metadata: { raw: { seq: 321, sender: { card: ' ', nickname: '' } } } }), {}, 7, BigInt(10001), BigInt(-10040004))
    const query = (db.execute as any).mock.calls[0][0] as any
    expect(query.values[0]).toBe('private')
    expect(query.values[4]).toBe(321)
    expect(query.values[5]).toBeNull()
    expect(query.values[6]).toBe(BigInt(0))
    expect(query.values[9]).toBe(BigInt(0))
    expect(query.values[10]).toBe(BigInt(0))
    expect(query.values[14]).toBe('Sender Fallback')
  })

  it('logs database failures while saving QQ to TG mappings', async () => {
    const error = new Error('save failed');
    (db.execute as any).mockRejectedValueOnce(error)
    await mapper.saveMessage(createQqMessage(), { id: 77 }, 7, BigInt(20002), BigInt(-10040004))
    expect(loggerMocks.warn).toHaveBeenCalledWith(error, 'Failed to save message mapping:')
  })

  it('finds TG message ids by QQ sequence before using persistence guards', async () => {
    (db.execute as any).mockResolvedValueOnce(queryResult([{ tgMsgId: '987654321' }]))
    bunEnv.NODE_ENV = 'test'
    const tgMsgId = await mapper.findTgMsgId(7, BigInt(20002), '123')
    expect(tgMsgId).toBe(BigInt(987654321))
    expect(db.execute).toHaveBeenCalledTimes(1)
    expect(loggerMocks.debug).toHaveBeenCalledWith('Found TG Msg ID by seq: 987654321')
  })

  it('returns undefined for missing TG message ids during test persistence skip', async () => {
    (db.execute as any).mockResolvedValueOnce(queryResult())
    bunEnv.NODE_ENV = 'test'
    const tgMsgId = await mapper.findTgMsgId(7, BigInt(20002), '123')
    expect(tgMsgId).toBeUndefined()
    expect(db.execute).toHaveBeenCalledTimes(1)
  })

  it('seq 未命中时不再把 msgId 当 senderId 查，改为取引用预览', async () => {
    // 审计 cmp-message-semantics #1：`BigInt(stripPrefix(qqMsgId))` 当 qqSenderId 是幻觉代码，
    // 永远不命中。第二次查询必须是「被引用消息的 nick/brief」，且绝不出现 qqSenderId。
    ;(db.execute as any)
      .mockResolvedValueOnce(queryResult())
      .mockResolvedValueOnce(queryResult([{ nick: '张三', brief: '你好世界' }]))

    const tgMsgId = await mapper.findTgMsgId(7, BigInt(20002), '123', 'private')

    expect(tgMsgId).toBeUndefined()
    expect(db.execute).toHaveBeenCalledTimes(2)
    const previewQuery = (db.execute as any).mock.calls[1][0] as any
    expect(previewQuery.strings.join(' ')).toContain('"nick"')
    expect(previewQuery.strings.join(' ')).not.toContain('qqSenderId')
    expect(loggerMocks.debug).not.toHaveBeenCalledWith(expect.stringContaining('by sender'))
  })

  it('库里有被引用消息时：正文渲染成 `(回复 昵称：摘要…)`，不含数字 id', async () => {
    ;(db.execute as any)
      .mockResolvedValueOnce(queryResult())
      .mockResolvedValueOnce(queryResult([{ nick: '张三', brief: '你好，在吗' }]))

    await mapper.findTgMsgId(7, BigInt(20002), '728491635')

    expect(lookupReplyPreview('728491635')).toEqual({ name: '张三', text: '你好，在吗' })
    const rendered = renderContent({ type: 'reply', data: { messageId: '728491635' } } as any)
    expect(rendered).toBe('(回复 张三：你好，在吗…)')
    expect(rendered).not.toContain('728491635')
  })

  it('库里没有时走 get_msg 补预览，且同一条被引用消息只取一次', async () => {
    const getMessage = mock(async (_id: string) => ({
      sender: { id: '10001', name: '李四' },
      content: [{ type: 'text', data: { text: '原始内容' } }],
    }))
    ;(mapper as any).resolveQqClient = async () => ({ getMessage })
    ;(db.execute as any).mockResolvedValueOnce(queryResult()).mockResolvedValueOnce(queryResult())

    await mapper.findTgMsgId(7, BigInt(20002), '555')
    expect(getMessage).toHaveBeenCalledWith('555')
    expect(lookupReplyPreview('555')).toEqual({ name: '李四', text: '原始内容' })
    expect(renderContent({ type: 'reply', data: { messageId: '555' } } as any)).toBe('(回复 李四：原始内容…)')

    // 第二次（同一条消息又被回复一次）：缓存命中，不再打 RPC
    await mapper.resolveReplyPreview(7, BigInt(20002), '555')
    expect(getMessage).toHaveBeenCalledTimes(1)
  })

  it('get_msg 抛错时降级成 `(回复了一条消息)`，不把异常抛给转发路径', async () => {
    const getMessage = mock(async () => {
      throw new Error('get_msg failed')
    })
    ;(mapper as any).resolveQqClient = async () => ({ getMessage })
    ;(db.execute as any).mockResolvedValueOnce(queryResult()).mockResolvedValueOnce(queryResult())

    const tgMsgId = await mapper.findTgMsgId(7, BigInt(20002), '666')

    expect(tgMsgId).toBeUndefined()
    expect(lookupReplyPreview('666')).toBeNull()
    expect(renderContent({ type: 'reply', data: { messageId: '666' } } as any)).toBe('(回复了一条消息)')
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('reply preview'))
  })

  it('returns undefined for non-numeric QQ ids without issuing queries', async () => {
    const tgMsgId = await mapper.findTgMsgId(7, BigInt(20002), 'abc')
    expect(tgMsgId).toBeUndefined()
    expect(db.execute).not.toHaveBeenCalled()
    expect(loggerMocks.debug).toHaveBeenCalledWith('TG Msg ID not found for reply')
  })

  it('finds and normalizes QQ source rows by TG message id', async () => {
    (db.execute as any).mockResolvedValueOnce(queryResult([{ seq: 123, rand: '456', pktnum: 2, qqRoomId: '20002', qqChatType: 'private', qqSenderId: '10001', time: 1_700_000_500 }]))
    const source = await mapper.findQqSource(7, BigInt(-10040004), BigInt(77))
    expect(source).toEqual({ seq: 123, rand: BigInt(456), pktnum: 2, qqRoomId: BigInt(20002), qqChatType: 'private', qqSenderId: BigInt(10001), time: 1_700_000_500 })
  })

  it('defaults missing QQ source chat type to group and preserves absent ids', async () => {
    (db.execute as any).mockResolvedValueOnce(queryResult([{ seq: 123, qqChatType: 'unknown' }]))
    const source = await mapper.findQqSource(7, BigInt(-10040004), BigInt(77))
    expect(source as any).toEqual({ seq: 123, qqChatType: 'group', qqRoomId: undefined, qqSenderId: undefined })
  })

  it('returns undefined when QQ source is not found', async () => {
    (db.execute as any).mockResolvedValueOnce(queryResult())
    const source = await mapper.findQqSource(7, BigInt(-10040004), BigInt(77))
    expect(source).toBeUndefined()
    expect(loggerMocks.debug).toHaveBeenCalledWith('Found QQ source: no (seq=undefined)')
  })

  it('queries ignoreDelete=false and ORDER BY id DESC in findQqSource and findTgMsgId', async () => {
    ;(db.execute as any).mockResolvedValueOnce(queryResult([{ seq: 123, realSeq: 999, tgMessageText: 'hi', tgFileId: '555' }]))
    const source = await mapper.findQqSource(7, BigInt(-10040004), BigInt(77))
    expect(source).toMatchObject({ seq: 123, realSeq: '999', tgMessageText: 'hi', tgFileId: BigInt(555) })
    const sourceSql = (db.execute as any).mock.calls[0][0].strings.join(' ')
    expect(sourceSql).toContain('"ignoreDelete" = false')
    expect(sourceSql).toContain('ORDER BY "id" DESC')

    ;(db.execute as any).mockResolvedValueOnce(queryResult([{ tgMsgId: '77' }]))
    await mapper.findTgMsgId(7, BigInt(20002), '123')
    const tgSql = (db.execute as any).mock.calls[1][0].strings.join(' ')
    expect(tgSql).toContain('"ignoreDelete" = false')
    expect(tgSql).toContain('ORDER BY "id" DESC')
  })

  it('supports markIgnoreDelete and existsQqMessage helpers', async () => {
    await mapper.markIgnoreDelete(7, BigInt(-10040004), BigInt(77))
    const updateSql = (db.execute as any).mock.calls[0][0].strings.join(' ')
    expect(updateSql).toContain('UPDATE "Message"')
    expect(updateSql).toContain('"ignoreDelete" = true')

    ;(db.execute as any).mockResolvedValueOnce(queryResult([{ id: 1 }]))
    expect(await mapper.existsQqMessage(7, 'group', BigInt(20002), 123)).toBe(true)

    ;(db.execute as any).mockResolvedValueOnce(queryResult([]))
    expect(await mapper.existsQqMessage(7, 'group', BigInt(20002), 124)).toBe(false)
  })

  it('finds TG target (tgChatId + tgMsgId) by QQ seq without calling get_msg or reply preview', async () => {
    const getMessage = mock()
    ;(mapper as any).resolveQqClient = async () => ({ getMessage })

    ;(db.execute as any).mockResolvedValueOnce(queryResult([{ tgChatId: '-10040004', tgMsgId: '77' }]))
    const found = await mapper.findTgTargetByQqSeq(7, '20002', 123, 'group')
    expect(found).toEqual({ tgChatId: BigInt(-10040004), tgMsgId: BigInt(77) })
    const querySql = (db.execute as any).mock.calls[0][0].strings.join(' ')
    expect(querySql).toContain('"ignoreDelete" = false')
    expect(querySql).toContain('ORDER BY "id" DESC')
    expect(querySql).toContain('LIMIT 1')

    ;(db.execute as any).mockResolvedValueOnce(queryResult([]))
    const missing = await mapper.findTgTargetByQqSeq(7, BigInt(20002), 999, 'group')
    expect(missing).toBeUndefined()
    expect(getMessage).not.toHaveBeenCalled()

    expect(await mapper.findTgTargetByQqSeq(7, 'not-a-number', 123)).toBeUndefined()
    expect(await mapper.findTgTargetByQqSeq(7, '20002', Number.NaN)).toBeUndefined()

    bunEnv.NODE_ENV = 'test'
    ;(db.execute as any).mockClear()
    expect(await mapper.findTgTargetByQqSeq(7, '20002', 123)).toBeUndefined()
    expect(db.execute).not.toHaveBeenCalled()
  })

  it('clamps unsigned 64-bit BigInts safely in saveMessage and extractTgTextAndFileId and clamps out-of-range int32 fields on insert', async () => {
    const extracted = extractTgTextAndFileId({ text: 'hi', media: { id: '18446744073709551615' } })
    expect(extracted.tgFileId).toBe(-1n)

    await mapper.saveMessage(
      createQqMessage({
        sender: { id: 'not-a-number', name: 'BadId' },
        timestamp: 9_999_999_999_999, // > int32 max when /1000
        metadata: {
          raw: {
            message_id: '7000000000000', // > int32 max
            real_seq: '9007199254740993', // > Number.MAX_SAFE_INTEGER
            rand: '18446744073709551615', // uint64 max
            sender: { nickname: 'Nick' },
          },
        },
      }),
      { id: '18446744073709551614', sender: { id: 'bad-tg-sender' }, media: { id: '18446744073709551615' } },
      7,
      BigInt(20002),
      BigInt(-10040004),
    )

    const query = (db.execute as any).mock.calls[0][0] as any
    expect(query.values[2]).toBe(0n) // qqSenderId fallback
    expect(query.values[3]).toBe(1_700_000_000) // time fallback to Date.now()/1000
    expect(query.values[4]).toBe(0) // seq fallback (out of int32)
    expect(query.values[5]).toBe('9007199254740993') // realSeq preserved as exact string
    expect(query.values[6]).toBe(-1n) // rand wrapped to signed int64
    expect(query.values[9]).toBe(-2n) // tgMsgId wrapped to signed int64
    expect(query.values[10]).toBe(0n) // tgSenderId fallback
    expect(query.values[12]).toBe(-1n) // tgFileId wrapped to signed int64
  })

  it('rejects empty strings and out-of-int32 64-bit seqs in findTgMsgId, existsQqMessage, and findTgTargetByQqSeq without querying DB', async () => {
    expect(await mapper.findTgMsgId(7, BigInt(20002), '')).toBeUndefined()
    expect(await mapper.findTgMsgId(7, BigInt(20002), '   ')).toBeUndefined()
    expect(await mapper.findTgMsgId(7, BigInt(20002), '9007199254740993')).toBeUndefined()
    expect(await mapper.existsQqMessage(7, 'group', BigInt(20002), '' as any)).toBe(false)
    expect(await mapper.existsQqMessage(7, 'group', BigInt(20002), 3_000_000_000)).toBe(false)
    expect(await mapper.findTgTargetByQqSeq(7, '20002', '' as any)).toBeUndefined()
    expect(await mapper.findTgTargetByQqSeq(7, '20002', '3000000000')).toBeUndefined()
    expect(db.execute).not.toHaveBeenCalled()
  })

  it('preserves >53-bit realSeq string without precision loss in findQqSource', async () => {
    ;(db.execute as any).mockResolvedValueOnce(queryResult([{ seq: 123, realSeq: '9007199254740993' }]))
    const source = await mapper.findQqSource(7, BigInt(-10040004), BigInt(77))
    expect(source?.realSeq).toBe('9007199254740993')
  })
})
