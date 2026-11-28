import { beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * 失败落盘：
 *  ① 一条失败 = `data/failures/<YYYY-MM-DD>.jsonl` 里的一行，字段固定；
 *  ② 正文只留前 100 字（summary），不存全文；
 *  ③ 写入失败只 warn，不 throw、不影响主流程；
 *  ④ 写入时顺手删掉超过 7 天的日期文件。
 */

interface FakeState {
  files: Map<string, string>
  dirs: Set<string>
  failWrite: Error | null
}

const DATA_DIR = '/virtual/data'
const DIR = `${DATA_DIR}/failures`

function state(): FakeState {
  return (globalThis as any).__failureLogState as FakeState
}

function warnings(): unknown[][] {
  return ((globalThis as any).__failureLogWarnings ??= []) as unknown[][]
}

mock.module('@napgram/env-kit', () => ({
  env: { DATA_DIR },
}))

mock.module('@napgram/logger-kit', () => {
  const warn = (...args: unknown[]) => {
    warnings().push(args)
  }
  return {
    getLogger: () => ({
      trace: () => {},
      debug: () => {},
      info: () => {},
      warn,
      error: () => {},
    }),
  }
})

mock.module('@napgram/runtime-kit', () => {
  const fake: FakeState = {
    files: new Map<string, string>(),
    dirs: new Set<string>(),
    failWrite: null,
  }
  ;(globalThis as any).__failureLogState = fake

  return {
    runtimeFileIO: {
      async exists(path: string) {
        return fake.files.has(path) || fake.dirs.has(path)
      },
      async readText(path: string) {
        const content = fake.files.get(path)
        if (content === undefined)
          throw new Error(`ENOENT: ${path}`)
        return content
      },
      async write(path: string, data: string) {
        if (fake.failWrite)
          throw fake.failWrite
        fake.files.set(path, String(data))
        return String(data).length
      },
      async mkdir(path: string) {
        fake.dirs.add(path)
      },
      async readdir(path: string) {
        if (!fake.dirs.has(path)) {
          const error: any = new Error(`ENOENT: ${path}`)
          error.code = 'ENOENT'
          throw error
        }
        return [...fake.files.keys()]
          .filter(file => file.startsWith(`${path}/`))
          .map(file => file.slice(path.length + 1))
      },
      async unlink(path: string) {
        if (!fake.files.delete(path))
          throw new Error(`ENOENT: ${path}`)
      },
    },
  }
})

const { cleanupFailureLogs, recordFailure, summarizeFailureText, summarizeUnifiedMessage } = await import('../failureLog.js')

function todayFile(): string {
  const keys = [...state().files.keys()]
  expect(keys).toHaveLength(1)
  return keys[0]
}

function linesOf(file: string): any[] {
  return state().files.get(file)!.split('\n').filter(Boolean).map(line => JSON.parse(line))
}

beforeEach(() => {
  const fake = state()
  fake.files.clear()
  fake.dirs.clear()
  fake.failWrite = null
  ;(globalThis as any).__failureLogWarnings = []
})

describe('recordFailure', () => {
  it('writes one JSONL line per failure under data/failures/<date>.jsonl', async () => {
    await recordFailure({
      instanceId: 3,
      pairId: 42,
      direction: 'tg2qq',
      code: 'CHANNEL_PRIVATE',
      message: 'CHANNEL_PRIVATE: channel is private',
      summary: '这是一张图',
      srcMsgId: 123456,
    })

    const file = todayFile()
    expect(file).toMatch(/^\/virtual\/data\/failures\/\d{4}-\d{2}-\d{2}\.jsonl$/)
    expect(state().dirs.has(DIR)).toBe(true)

    const [record] = linesOf(file)
    expect(record.instanceId).toBe(3)
    expect(record.pairId).toBe(42)
    expect(record.direction).toBe('tg2qq')
    expect(record.code).toBe('CHANNEL_PRIVATE')
    expect(record.message).toBe('CHANNEL_PRIVATE: channel is private')
    expect(record.summary).toBe('这是一张图')
    expect(record.srcMsgId).toBe('123456')
    expect(Number.isNaN(Date.parse(record.ts))).toBe(false)
  })

  it('appends instead of truncating and keeps concurrent writes whole', async () => {
    await recordFailure({ pairId: 1, direction: 'qq2tg', message: 'first' })
    await recordFailure({ pairId: 1, direction: 'qq2tg', message: 'second' })
    await Promise.all([1, 2, 3].map(index => recordFailure({ pairId: 2, direction: 'tg2qq', message: `burst-${index}` })))

    const records = linesOf(todayFile())
    expect(records).toHaveLength(5)
    expect(records.map(record => record.message)).toEqual(['first', 'second', 'burst-1', 'burst-2', 'burst-3'])
  })

  it('only keeps the first 100 characters of the body', async () => {
    const body = `${'字'.repeat(120)}🐟`
    await recordFailure({ pairId: 7, direction: 'tg2qq', summary: body })

    const [record] = linesOf(todayFile())
    expect(Array.from(record.summary as string)).toHaveLength(100)
    expect(record.summary).toBe('字'.repeat(100))
  })

  it('omits srcMsgId when it is unknown and falls back to null fields', async () => {
    await recordFailure({ direction: 'qq2tg' })

    const [record] = linesOf(todayFile())
    expect('srcMsgId' in record).toBe(false)
    expect(record.instanceId).toBeNull()
    expect(record.pairId).toBeNull()
    expect(record.code).toBeNull()
    expect(record.summary).toBeNull()
  })

  it('never throws when the write fails, only warns', async () => {
    state().failWrite = new Error('disk full')

    await expect(recordFailure({ pairId: 9, direction: 'qq2tg', message: 'boom' })).resolves.toBeUndefined()
    expect(warnings().length).toBeGreaterThan(0)
    expect(state().files.size).toBe(0)
  })

  it('still writes the next record after one failure', async () => {
    state().failWrite = new Error('disk full')
    await recordFailure({ pairId: 9, direction: 'qq2tg', message: 'boom' })
    state().failWrite = null
    await recordFailure({ pairId: 9, direction: 'qq2tg', message: 'recovered' })

    expect(linesOf(todayFile()).map(record => record.message)).toEqual(['recovered'])
  })
})

describe('cleanupFailureLogs', () => {
  it('removes dated files older than the 7-day window and keeps everything else', async () => {
    state().dirs.add(DIR)
    state().files.set(`${DIR}/2000-01-01.jsonl`, '{"ts":"2000-01-01T00:00:00.000Z"}\n')
    state().files.set(`${DIR}/2999-12-31.jsonl`, '{"ts":"2999-12-31T00:00:00.000Z"}\n')
    state().files.set(`${DIR}/notes.txt`, 'keep me')
    state().files.set(`${DIR}/failures-2020-01-01.jsonl`, 'not a date-partitioned file')

    const removed = await cleanupFailureLogs(new Date())

    expect(removed).toEqual(['2000-01-01.jsonl'])
    expect(state().files.has(`${DIR}/2000-01-01.jsonl`)).toBe(false)
    expect(state().files.has(`${DIR}/2999-12-31.jsonl`)).toBe(true)
    expect(state().files.has(`${DIR}/notes.txt`)).toBe(true)
  })

  it('returns an empty list when nothing has been written yet', async () => {
    await expect(cleanupFailureLogs(new Date())).resolves.toEqual([])
  })

  it('prunes old files as part of a normal write', async () => {
    state().dirs.add(DIR)
    state().files.set(`${DIR}/2000-01-01.jsonl`, '{"ts":"2000-01-01T00:00:00.000Z"}\n')

    await recordFailure({ pairId: 1, direction: 'tg2qq', message: 'new one' })

    expect(state().files.has(`${DIR}/2000-01-01.jsonl`)).toBe(false)
    expect(linesOf(todayFile())).toHaveLength(1)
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
