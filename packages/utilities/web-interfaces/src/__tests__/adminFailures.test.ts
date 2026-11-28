import { beforeEach, describe, expect, it, mock } from 'bun:test'
import Fastify from 'fastify'

/**
 * `GET /api/admin/failures`：
 *  ① 权限沿用运行日志（logs:read）；
 *  ② 按日期文件倒序读取，合并后按 ts 倒序；
 *  ③ limit / since 生效，坏行跳过；
 *  ④ 还没有任何记录时返回空列表而不是报错。
 */

const DATA_DIR = '/virtual/data'
const DIR = `${DATA_DIR}/failures`

const requirePermissionCalls: string[] = []

mock.module('@napgram/auth-kit', () => ({
  requirePermission: (permission: string) => {
    requirePermissionCalls.push(permission)
    return async () => {}
  },
}))

mock.module('../web-deps.js', () => ({
  env: { DATA_DIR },
}))

const fakeFiles = new Map<string, string>()
let readdirError: Error | null = null
const unreadable = new Set<string>()

mock.module('@napgram/runtime-kit', () => ({
  runtimeFileIO: {
    async readdir(path: string) {
      if (readdirError)
        throw readdirError
      return [...fakeFiles.keys()]
        .filter(file => file.startsWith(`${path}/`))
        .map(file => file.slice(path.length + 1))
    },
    async readText(path: string) {
      if (unreadable.has(path))
        throw new Error(`EACCES: ${path}`)
      const content = fakeFiles.get(path)
      if (content === undefined)
        throw new Error(`ENOENT: ${path}`)
      return content
    },
  },
}))

const registerFailures = (await import('../failures.js')).default

async function request(query = ''): Promise<any> {
  const app = Fastify()
  await registerFailures(app as any)
  const response = await app.inject({ method: 'GET', url: `/api/admin/failures${query}` })
  await app.close()
  return { status: response.statusCode, body: response.json() }
}

function line(overrides: Record<string, unknown> = {}): string {
  return `${JSON.stringify({
    ts: '2026-11-28T10:00:00.000Z',
    instanceId: 0,
    pairId: 1,
    direction: 'tg2qq',
    code: 'CHANNEL_PRIVATE',
    message: 'CHANNEL_PRIVATE: private',
    summary: '图',
    ...overrides,
  })}\n`
}

beforeEach(() => {
  fakeFiles.clear()
  unreadable.clear()
  readdirError = null
  requirePermissionCalls.length = 0
})

describe('GET /api/admin/failures', () => {
  it('registers behind the logs:read permission', async () => {
    fakeFiles.set(`${DIR}/2026-11-28.jsonl`, line())
    await request()
    expect(requirePermissionCalls).toEqual(['logs:read'])
  })

  it('returns records newest first across day files', async () => {
    fakeFiles.set(`${DIR}/2026-11-27.jsonl`, line({ ts: '2026-11-27T09:00:00.000Z', summary: 'older' }))
    fakeFiles.set(`${DIR}/2026-11-28.jsonl`, [
      line({ ts: '2026-11-28T09:00:00.000Z', summary: 'newer-a' }),
      line({ ts: '2026-11-28T11:00:00.000Z', summary: 'newer-b' }),
    ].join(''))

    const { status, body } = await request()
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.total).toBe(3)
    expect(body.data.map((record: any) => record.summary)).toEqual(['newer-b', 'newer-a', 'older'])
    expect(body.data[0]).toMatchObject({
      instanceId: 0,
      pairId: 1,
      direction: 'tg2qq',
      code: 'CHANNEL_PRIVATE',
      message: 'CHANNEL_PRIVATE: private',
    })
  })

  it('honours limit and clamps nonsense values back to the default', async () => {
    fakeFiles.set(`${DIR}/2026-11-28.jsonl`, [
      line({ summary: 'one' }),
      line({ summary: 'two' }),
      line({ summary: 'three' }),
    ].join(''))

    const limited = await request('?limit=2')
    expect(limited.body.data.map((record: any) => record.summary)).toEqual(['three', 'two'])
    expect(limited.body.limit).toBe(2)

    const fallback = await request('?limit=0')
    expect(fallback.body.limit).toBe(50)
    expect(fallback.body.data).toHaveLength(3)

    const garbage = await request('?limit=abc')
    expect(garbage.body.limit).toBe(50)
  })

  it('sorts by day file desc and then by ts desc, the same rule as the writer side', async () => {
    fakeFiles.set(`${DIR}/2026-11-27.jsonl`, line({ ts: '2026-11-27T09:00:00.000Z', summary: 'd1' }))
    fakeFiles.set(`${DIR}/2026-11-28.jsonl`, [
      line({ ts: '2026-11-28T09:00:00.000Z', summary: 'd2-old' }),
      line({ ts: '2026-11-28T11:00:00.000Z', summary: 'd2-new' }),
      line({ ts: '2026-11-28T10:00:00.000Z', summary: 'd2-mid' }),
    ].join(''))

    const { body } = await request()
    expect(body.data.map((record: any) => record.summary)).toEqual(['d2-new', 'd2-mid', 'd2-old', 'd1'])
  })

  it('passes the writer side suppressed counter through', async () => {
    fakeFiles.set(`${DIR}/2026-11-28.jsonl`, line({ suppressed: 4 }))

    const { body } = await request()
    expect(body.data[0].suppressed).toBe(4)
  })

  it('filters by since', async () => {
    fakeFiles.set(`${DIR}/2026-11-28.jsonl`, [
      line({ ts: '2026-11-28T08:00:00.000Z', summary: 'old' }),
      line({ ts: '2026-11-28T12:00:00.000Z', summary: 'new' }),
    ].join(''))

    const { body } = await request('?since=2026-11-28T10:00:00.000Z')
    expect(body.data.map((record: any) => record.summary)).toEqual(['new'])
    expect(body.since).toBe('2026-11-28T10:00:00.000Z')
  })

  it('skips malformed lines and unreadable files', async () => {
    fakeFiles.set(`${DIR}/2026-11-28.jsonl`, `${line({ summary: 'good' })}{ not json }\n\n`)
    fakeFiles.set(`${DIR}/2026-11-27.jsonl`, line({ summary: 'secret' }))
    unreadable.add(`${DIR}/2026-11-27.jsonl`)

    const { body } = await request()
    expect(body.data.map((record: any) => record.summary)).toEqual(['good'])
  })

  it('returns an empty list when no failure has ever been recorded', async () => {
    readdirError = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    const { status, body } = await request()
    expect(status).toBe(200)
    expect(body).toMatchObject({ success: true, data: [], total: 0 })
  })
})
