import { afterAll, afterEach, beforeEach, describe, expect, it, mock, setSystemTime } from 'bun:test'

/**
 * 失败落盘：
 *  ① 一条失败 = `data/failures/<YYYY-MM-DD>.jsonl` 里的一行，字段固定；
 *  ② 正文只留前 100 字（summary），不存全文；
 *  ③ 追加写：原有内容必须保留，不再读全量重写（旧实现 O(N²)）；
 *  ④ 节流：同一 (instanceId, pairId, direction, code) 10 分钟内只落一条，
 *     被吞掉的条数写进下一次记录的 `suppressed`；
 *  ⑤ 写盘失败只 warn 并返回 false，不 throw、不影响主流程；
 *  ⑥ 写入时顺手删掉超过 7 天的日期文件；
 *  ⑦ 目录名/文件名规则/排序口径与 web 读取侧一致（漂移校验）。
 *
 * 这里打真实临时目录（不再用虚拟 FS mock）：追加语义只有真文件才验证得了。
 */

const ROOT = (await Bun.$`mktemp -d`).text().trim()
const DATA_DIR = `${ROOT}/data`
const DIR = `${DATA_DIR}/failures`
const NOW_ISO = '2026-11-29T02:00:00.000Z'
const NOW_MS = Date.parse(NOW_ISO)
const MINUTE_MS = 60 * 1000

mock.module('@napgram/env-kit', () => ({
  env: { DATA_DIR },
}))

interface LogCall { level: string, args: unknown[] }
const logCalls: LogCall[] = []

mock.module('@napgram/logger-kit', () => {
  const record = (level: string) => (...args: unknown[]) => {
    logCalls.push({ level, args })
  }
  return {
    getLogger: () => ({
      trace: record('trace'),
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    }),
  }
})

const {
  FAILURE_LOG_DIRNAME,
  FAILURE_LOG_FILE_RE,
  FAILURE_LOG_THROTTLE_WINDOW_MS,
  cleanupFailureLogs,
  compareFailureLogFileNames,
  compareFailureLogRecords,
  failureLogDateKey,
  failureLogDir,
  failureLogFilePath,
  recordFailure,
  resetFailureLogThrottle,
  sortFailureLogFileNames,
  sortFailureLogRecords,
  summarizeFailureText,
  summarizeUnifiedMessage,
} = await import('../failureLog.js')

const dayFile = failureLogFilePath(failureLogDateKey(new Date(NOW_MS)), DATA_DIR)

async function readAll(file: string = dayFile): Promise<any[]> {
  const text = await Bun.file(file).text()
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line))
}

function baseEntry(overrides: Record<string, unknown> = {}) {
  return {
    instanceId: 3,
    pairId: 42,
    direction: 'tg2qq' as const,
    code: 'CHANNEL_PRIVATE',
    message: 'CHANNEL_PRIVATE: channel is private',
    summary: '这是一张图',
    ...overrides,
  }
}

beforeEach(async () => {
  setSystemTime(new Date(NOW_ISO))
  resetFailureLogThrottle()
  logCalls.length = 0
  await Bun.$`rm -rf ${DATA_DIR}`
  await Bun.$`mkdir -p ${DATA_DIR}`
})

afterEach(async () => {
  setSystemTime()
})

afterAll(async () => {
  await Bun.$`rm -rf ${ROOT}`
})

describe('recordFailure', () => {
  it('writes one JSONL line per failure under data/failures/<date>.jsonl', async () => {
    await expect(recordFailure({ ...baseEntry(), srcMsgId: 123456 } as any)).resolves.toBe(true)

    expect(failureLogDir(DATA_DIR)).toBe(DIR)
    expect(dayFile).toMatch(/^.*\/data\/failures\/\d{4}-\d{2}-\d{2}\.jsonl$/)
    expect(dayFile.startsWith(`${DIR}/`)).toBe(true)

    const [record] = await readAll()
    expect(record.instanceId).toBe(3)
    expect(record.pairId).toBe(42)
    expect(record.direction).toBe('tg2qq')
    expect(record.code).toBe('CHANNEL_PRIVATE')
    expect(record.message).toBe('CHANNEL_PRIVATE: channel is private')
    expect(record.summary).toBe('这是一张图')
    expect(record.srcMsgId).toBe('123456')
    expect(Number.isNaN(Date.parse(record.ts))).toBe(false)
  })

  it('appends to the day file and keeps what was already there', async () => {
    const existing = '{"ts":"2026-11-28T23:59:59.000Z","summary":"既有内容"}\n'
    await Bun.$`mkdir -p ${DIR}`
    await Bun.write(dayFile, existing)

    await recordFailure({ ...baseEntry({ code: 'A' }) } as any)
    await recordFailure({ ...baseEntry({ code: 'B' }) } as any)
    await Promise.all([1, 2, 3].map(index => recordFailure({ ...baseEntry({ pairId: 7, code: `burst-${index}` }) } as any)))

    const text = await Bun.file(dayFile).text()
    expect(text.startsWith(existing)).toBe(true)
    expect(text.slice(existing.length).split('\n').filter(Boolean)).toHaveLength(5)
    const records = await readAll()
    expect(records[0].summary).toBe('既有内容')
    expect(records.slice(1).map(record => record.code)).toEqual(['A', 'B', 'burst-1', 'burst-2', 'burst-3'])
  })

  it('throttles the same (instanceId, pairId, direction, code) inside 10 minutes into suppressed', async () => {
    // 5 次同键失败（写下去的行改不了，所以次数随「下一次落盘」带走）。
    for (let index = 0; index < 5; index++)
      await expect(recordFailure(baseEntry() as any)).resolves.toBe(true)

    const first = await readAll()
    expect(first).toHaveLength(1)
    expect('suppressed' in first[0]).toBe(false)
    // 另外 4 次各记一次 debug，计数落在内存里。
    expect(logCalls.filter(call => call.level === 'debug')).toHaveLength(4)
    expect(logCalls.filter(call => call.level === 'debug').at(-1)?.args[0]).toMatchObject({ suppressed: 4 })

    // 窗口一过，下一条真的落盘，并把憋着的 suppressed:4 带上，5 次事件一条不丢。
    setSystemTime(new Date(NOW_MS + FAILURE_LOG_THROTTLE_WINDOW_MS + MINUTE_MS))
    await recordFailure(baseEntry() as any)

    const afterWindow = await readAll()
    expect(afterWindow).toHaveLength(2)
    expect('suppressed' in afterWindow[0]).toBe(false)
    expect(afterWindow[1].suppressed).toBe(4)

    // 新窗口内再重复一次：计数从 0 重新开始。
    await recordFailure(baseEntry() as any)
    setSystemTime(new Date(NOW_MS + 2 * FAILURE_LOG_THROTTLE_WINDOW_MS + 2 * MINUTE_MS))
    await recordFailure(baseEntry() as any)
    const third = await readAll()
    expect(third).toHaveLength(3)
    expect(third[2].suppressed).toBe(1)
  })

  it('keeps different throttle keys apart', async () => {
    await recordFailure(baseEntry({ code: 'CHANNEL_PRIVATE' }) as any)
    await recordFailure(baseEntry({ code: 'USER_BANNED' }) as any)
    await recordFailure(baseEntry({ pairId: 43 }) as any)
    await recordFailure(baseEntry({ direction: 'qq2tg', pairId: 42 }) as any)

    const records = await readAll()
    expect(records).toHaveLength(4)
    expect(records.every(record => !record.suppressed)).toBe(true)
  })

  it('only keeps the first 100 characters of the body', async () => {
    const body = `${'字'.repeat(120)}🐟`
    await recordFailure({ ...baseEntry({ code: 'BODY' }), summary: body } as any)

    const [record] = await readAll()
    expect(Array.from(record.summary as string)).toHaveLength(100)
    expect(record.summary).toBe('字'.repeat(100))
  })

  it('omits srcMsgId when it is unknown and falls back to null fields', async () => {
    await recordFailure({ direction: 'qq2tg' })

    const [record] = await readAll()
    expect('srcMsgId' in record).toBe(false)
    expect('suppressed' in record).toBe(false)
    expect(record.instanceId).toBeNull()
    expect(record.pairId).toBeNull()
    expect(record.code).toBeNull()
    expect(record.summary).toBeNull()
  })

  it('never throws when the write fails, warns and reports false', async () => {
    // `data/failures` 是个普通文件 → mkdir/追加 必然失败。
    await Bun.write(DIR, 'not a directory')

    await expect(recordFailure(baseEntry() as any)).resolves.toBe(false)
    expect(logCalls.some(call => call.level === 'warn')).toBe(true)
    expect(await Bun.file(DIR).text()).toBe('not a directory')
  })

  it('still writes the next record after one failure', async () => {
    await Bun.write(DIR, 'not a directory')
    await expect(recordFailure(baseEntry() as any)).resolves.toBe(false)

    await Bun.$`rm -f ${DIR}`
    await expect(recordFailure(baseEntry({ code: 'recovered' }) as any)).resolves.toBe(true)

    expect((await readAll()).map(record => record.code)).toEqual(['recovered'])
  })
})

describe('cleanupFailureLogs', () => {
  it('removes dated files older than the 7-day window and keeps everything else', async () => {
    await Bun.$`mkdir -p ${DIR}`
    await Bun.write(`${DIR}/2000-01-01.jsonl`, '{"ts":"2000-01-01T00:00:00.000Z"}\n')
    await Bun.write(`${DIR}/2999-12-31.jsonl`, '{"ts":"2999-12-31T00:00:00.000Z"}\n')
    await Bun.write(`${DIR}/notes.txt`, 'keep me')
    await Bun.write(`${DIR}/failures-2020-01-01.jsonl`, 'not a date-partitioned file')

    const removed = await cleanupFailureLogs(new Date())

    expect(removed).toEqual(['2000-01-01.jsonl'])
    expect(await Bun.file(`${DIR}/2000-01-01.jsonl`).exists()).toBe(false)
    expect(await Bun.file(`${DIR}/2999-12-31.jsonl`).exists()).toBe(true)
    expect(await Bun.file(`${DIR}/notes.txt`).exists()).toBe(true)
    expect(await Bun.file(`${DIR}/failures-2020-01-01.jsonl`).exists()).toBe(true)
  })

  it('returns an empty list when nothing has been written yet', async () => {
    await expect(cleanupFailureLogs(new Date())).resolves.toEqual([])
  })

  it('prunes old files as part of a normal write', async () => {
    await Bun.$`mkdir -p ${DIR}`
    await Bun.write(`${DIR}/2000-01-01.jsonl`, '{"ts":"2000-01-01T00:00:00.000Z"}\n')

    await recordFailure(baseEntry() as any)

    expect(await Bun.file(`${DIR}/2000-01-01.jsonl`).exists()).toBe(false)
    expect(await readAll()).toHaveLength(1)
  })
})

describe('ordering spec', () => {
  it('sorts day files newest first', () => {
    const names = ['2026-11-27.jsonl', '2026-11-29.jsonl', '2026-11-28.jsonl']
    expect(sortFailureLogFileNames(names)).toEqual(['2026-11-29.jsonl', '2026-11-28.jsonl', '2026-11-27.jsonl'])
    expect([...names].sort(compareFailureLogFileNames)).toEqual(['2026-11-29.jsonl', '2026-11-28.jsonl', '2026-11-27.jsonl'])
  })

  it('sorts records by ts newest first and keeps not-a-date records last', () => {
    const records = [
      { ts: '2026-11-28T09:00:00.000Z' },
      { ts: '2026-11-28T11:00:00.000Z' },
      { ts: '2026-11-27T09:00:00.000Z' },
      { ts: 'not-a-date' },
    ]
    expect(sortFailureLogRecords(records).map(record => record.ts)).toEqual([
      '2026-11-28T11:00:00.000Z',
      '2026-11-28T09:00:00.000Z',
      '2026-11-27T09:00:00.000Z',
      'not-a-date',
    ])
    expect(compareFailureLogRecords({ ts: '2026-11-28T09:00:00.000Z' }, { ts: '2026-11-28T11:00:00.000Z' })).toBeGreaterThan(0)
  })
})

describe('web reading side drift guard', () => {
  const webFailures = `${import.meta.dir}/../../../../../packages/utilities/web-interfaces/src/failures.ts`

  it('mirrors the canonical dirname and file rule', async () => {
    const file = Bun.file(webFailures)
    expect(await file.exists()).toBe(true)
    const source = await file.text()

    expect(source).toContain(`FAILURE_LOG_DIRNAME = '${FAILURE_LOG_DIRNAME}'`)
    expect(source).toContain(`FAILURE_LOG_FILE_RE = ${FAILURE_LOG_FILE_RE.toString()}`)
    // 读取侧必须是「文件名倒序 + ts 倒序」，与上面 ordering spec 同一口径。
    expect(source).toContain('.sort(compareFileNamesDesc)')
    expect(source).toContain('.sort(compareRecordsDesc)')
  })
})

describe('summarize helpers', () => {
  it('flattens whitespace and truncates by code point', () => {
    expect(summarizeFailureText('  a\n\n b  ')).toBe('a b')
    expect(summarizeFailureText(undefined)).toBeNull()
    expect(summarizeFailureText('   ')).toBeNull()
    expect(summarizeFailureText('😀😀😀', 2)).toBe('😀😀')
  })

  it('pulls the text body out of a unified message', () => {
    const unified: any = {
      content: [
        { type: 'text', data: { text: '看图 ' } },
        { type: 'image', data: { url: 'https://example.com/a.png' } },
        { type: 'text', data: { text: '这张' } },
      ],
    }
    expect(summarizeUnifiedMessage(unified)).toBe('看图 这张')
    expect(summarizeUnifiedMessage({ content: [{ type: 'image', data: {} }] } as any)).toBeNull()
    expect(summarizeUnifiedMessage(undefined)).toBeNull()
  })
})
