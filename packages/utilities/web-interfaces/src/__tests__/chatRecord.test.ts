import { beforeEach, describe, expect, it, mock } from 'bun:test'
import Fastify from 'fastify'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 「合并转发」查看页 + `GET /api/forward/:uuid`。
 *
 * 回归背景：TG 按钮指向 `${WEB_ENDPOINT}/chatRecord?...`，但仓库里没有这个页面，
 * `ui.ts` 的 SPA 兜底把任何路径都吐成管理后台首页；后端也没有按 uuid 取消息的公开接口。
 *
 * 契约：
 *  ① `ForwardMultiple.id` 当不可猜测凭据，不要求管理员权限；
 *  ② 能取到就返回 `{ success, data: { id, resId, messages } }`（needFetch=false）；
 *  ③ QQ 客户端不在 / 取不到内容时返回 `needFetch: true`，页面显示可重试的空态；
 *  ④ `/chatRecord` 和 `/ui/chatRecord` 都必须命中同一个页面。
 */

const state: {
  entry: any
  instance: any
} = {
  entry: null,
  instance: undefined,
}

const getInstanceMock = mock((_id: number) => state.instance)

const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  trace: () => {},
}

const findFirstMock = mock(async () => state.entry)

mock.module('../runtime-context.js', () => ({
  createMessageBridgeContext: () => ({ getInstance: getInstanceMock }),
}))

mock.module('../web-deps.js', () => {
  class ApiResponse {
    static success(data?: unknown, message?: string) {
      return { success: true as const, data, message }
    }

    static error(message: string, error?: unknown) {
      return { success: false as const, message, error }
    }
  }

  return {
    ApiResponse,
    db: { query: { forwardMultiple: { findFirst: findFirstMock } } },
    eq: (left: any, right: any) => ({ left, right }),
    schema: { forwardMultiple: { id: 'ForwardMultiple.id' } },
    getLogger: () => silentLogger,
    env: { DATA_DIR: '/tmp/napgram-chatrecord-test' },
  }
})

const { default: registerChatRecord, normalizeForwardNodes } = await import('../chatRecord.js')
const { default: registerUi } = await import('../ui.js')

async function createApp() {
  const app = Fastify({ logger: false })
  await registerChatRecord(app as any)
  return app
}

beforeEach(() => {
  state.entry = {
    id: 'uuid-1',
    resId: 'res-1',
    fileName: 'record.json',
    fromPair: { instanceId: 7 },
  }
  state.instance = undefined
  getInstanceMock.mockClear()
  findFirstMock.mockClear()
})

describe('normalizeForwardNodes', () => {
  it('把 QQ 节点归一成发送者 / 文本 / 图片 / 毫秒时间', () => {
    const messages = normalizeForwardNodes([
      {
        user_id: 10001,
        nickname: '张三',
        time: 1_700_000_000,
        seq: 11,
        message: [
          { type: 'text', text: '明天几点集合' },
          { type: 'at', text: '@李四' },
          { type: 'image', file: 'a.jpg', url: 'https://gchat.qpic.cn/a.jpg' },
          { type: 'image', file: 'b.jpg' },
        ],
      },
    ])

    expect(messages).toHaveLength(1)
    expect(messages[0].senderId).toBe('10001')
    expect(messages[0].senderName).toBe('张三')
    expect(messages[0].time).toBe(1_700_000_000_000)
    expect(messages[0].text).toBe('明天几点集合@李四[图片]')
    expect(messages[0].images).toEqual(['https://gchat.qpic.cn/a.jpg'])
  })

  it('空节点不炸，非数组返回空列表', () => {
    expect(normalizeForwardNodes(null)).toEqual([])
    expect(normalizeForwardNodes([{ message: [] }])[0].text).toBe('[空消息]')
  })
})

describe('GET /api/forward/:uuid', () => {
  it('按 uuid 查 resId 并返回归一后的消息，不需要管理员权限', async () => {
    const getForwardMsg = mock(async () => [
      {
        user_id: 10001,
        nickname: '张三',
        time: 1_700_000_000,
        seq: 1,
        message: [{ type: 'text', text: '明天几点集合' }],
      },
    ])
    state.instance = { qqClient: { getForwardMsg } }

    const app = await createApp()
    const response = await app.inject({ method: 'GET', url: '/api/forward/uuid-1' })
    await app.close()

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.success).toBe(true)
    expect(body.data.id).toBe('uuid-1')
    expect(body.data.resId).toBe('res-1')
    expect(body.data.needFetch).toBe(false)
    expect(body.data.messages[0]).toMatchObject({ senderName: '张三', text: '明天几点集合' })
    // 实例必须来自 fromPair，而不是写死 0
    expect(getInstanceMock).toHaveBeenCalledWith(7)
    expect(getForwardMsg).toHaveBeenCalledWith('res-1', 'record.json', { timeoutMs: 8000 })
  })

  it('QQ 客户端不在时返回 needFetch=true，页面据此显示可重试空态', async () => {
    // 换个 uuid：上一个用例已经把 uuid-1 的内容写进 60s 缓存
    state.entry = { ...state.entry, id: 'uuid-2', resId: 'res-2' }
    const app = await createApp()
    const response = await app.inject({ method: 'GET', url: '/api/forward/uuid-2' })
    await app.close()

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.success).toBe(true)
    expect(body.data).toMatchObject({ id: 'uuid-2', resId: 'res-2', messages: [], needFetch: true, reason: 'qq-client-unavailable' })
  })

  it('uuid 不存在返回 404', async () => {
    state.entry = null
    const app = await createApp()
    const response = await app.inject({ method: 'GET', url: '/api/forward/missing' })
    await app.close()

    expect(response.statusCode).toBe(404)
    expect(response.json().success).toBe(false)
  })
})

describe('查看页路由', () => {
  it('/chatRecord 与 /ui/chatRecord 都返回同一个页面', async () => {
    const app = await createApp()

    for (const url of ['/chatRecord?tgWebAppStartParam=uuid-1', '/ui/chatRecord?tgWebAppStartParam=uuid-1']) {
      const response = await app.inject({ method: 'GET', url })
      expect(response.statusCode).toBe(200)
      expect(response.headers['content-type']).toContain('text/html')
      expect(response.body).toContain('合并转发')
      expect(response.body).toContain('正在加载消息…')
      expect(response.body).toContain('/api/forward/')
      // 三种 URL 参数都必须能从页面脚本里被读到
      expect(response.body).toContain('tgWebAppStartParam')
      expect(response.body).toContain('startapp')
    }

    await app.close()
  })

  it('注册在 SPA 的 /* 兜底之前时，/chatRecord 不会被吞成管理后台首页', async () => {
    const app = Fastify({ logger: false })
    await registerChatRecord(app as any)
    // 模拟 ui.ts 的 `fastify.get('/*')` 单页应用回退
    app.get('/*', async () => 'ADMIN_SPA')

    const record = await app.inject({ method: 'GET', url: '/chatRecord?uuid=uuid-1' })
    const uiRecord = await app.inject({ method: 'GET', url: '/ui/chatRecord?uuid=uuid-1' })
    const other = await app.inject({ method: 'GET', url: '/dashboard' })

    expect(record.body).toContain('正在加载消息…')
    expect(uiRecord.body).toContain('正在加载消息…')
    expect(other.body).toBe('ADMIN_SPA')
    await app.close()
  })

  it('ui 插件挂载后仍然命中查看页（不会被 web-console 的兜底吞掉）', async () => {
    const app = Fastify({ logger: false })
    await app.register(registerUi as any)

    for (const url of ['/chatRecord?uuid=uuid-9', '/ui/chatRecord?uuid=uuid-9']) {
      const response = await app.inject({ method: 'GET', url })
      expect(response.statusCode).toBe(200)
      expect(response.body).toContain('正在加载消息…')
    }

    await app.close()
  })

  it('UI_PATH 的 SPA 回退存在时，/chatRecord 命中查看页、其它路径仍回管理后台', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'napgram-chatrecord-'))
    writeFileSync(join(dir, 'index.html'), 'ADMIN_SPA_INDEX')
    const { env: mockedEnv } = await import('../web-deps.js') as any
    mockedEnv.UI_PATH = dir

    try {
      const app = Fastify({ logger: false })
      await app.register(registerUi as any)

      const record = await app.inject({ method: 'GET', url: '/chatRecord?tgWebAppStartParam=uuid-10' })
      const uiRecord = await app.inject({ method: 'GET', url: '/ui/chatRecord?uuid=uuid-10' })
      const dashboard = await app.inject({ method: 'GET', url: '/dashboard' })

      expect(record.statusCode).toBe(200)
      expect(record.body).toContain('正在加载消息…')
      expect(uiRecord.statusCode).toBe(200)
      expect(uiRecord.body).toContain('正在加载消息…')
      expect(dashboard.body).toContain('ADMIN_SPA_INDEX')
      await app.close()
    }
    finally {
      mockedEnv.UI_PATH = undefined
    }
  })
})
