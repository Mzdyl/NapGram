import { beforeEach, describe, expect, it, mock } from 'bun:test'
import Fastify from 'fastify'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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
 *  ② 能取到就返回 `{ success, data: { id, messages } }`（needFetch=false）——
 *     **不返回 `resId`**，`senderId` 是 8 位不可逆分组键而非 QQ 号；
 *  ③ 正文不落库：每次都用 resId 现取；NapCat 超时 / ResID 失效返回
 *     `needFetch: true` + `reason: content-unavailable`，页面显示「内容已过期或无法获取」；
 *  ④ `/chatRecord` 和 `/ui/chatRecord` 都必须命中同一个页面；
 *  ⑤ 接口与页面都 `no-store`，单 IP 60s/30 次后 429，带 `createdAt` 且超 30 天返回 410。
 */

const state: {
  entry: any
  pair: any
  instance: any
} = {
  entry: null,
  pair: null,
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
const pairFindFirstMock = mock(async () => state.pair)
const insertReturningMock = mock(async () => [{ id: 'uuid-inserted' }])
const insertValuesMock = mock((_vals: any) => ({ returning: insertReturningMock }))
const insertMock = mock((_table: any) => ({ values: insertValuesMock }))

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
    db: {
      query: {
        forwardMultiple: { findFirst: findFirstMock },
        forwardPair: { findFirst: pairFindFirstMock },
      },
      insert: insertMock,
    },
    eq: (left: any, right: any) => ({ left, right }),
    schema: {
      forwardMultiple: { id: 'ForwardMultiple.id' },
      forwardPair: { id: 'ForwardPair.id' },
    },
    getLogger: () => silentLogger,
    env: { DATA_DIR: '/tmp/napgram-chatrecord-test' },
  }
})

const { default: registerChatRecord, normalizeForwardNodes, isForwardRecordExpired, createRateLimiter } = await import('../chatRecord.js')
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
  state.pair = null
  state.instance = undefined
  getInstanceMock.mockClear()
  findFirstMock.mockClear()
  pairFindFirstMock.mockClear()
  insertMock.mockClear()
  insertValuesMock.mockClear()
  insertReturningMock.mockClear()
  insertReturningMock.mockImplementation(async () => [{ id: 'uuid-inserted' }])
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
    expect(messages[0].senderId).toMatch(/^[0-9a-f]{8}$/)
    expect(messages[0].senderName).toBe('张三')
    expect(messages[0].time).toBe(1_700_000_000_000)
    expect(messages[0].text).toBe('明天几点集合@李四[图片]')
    expect(messages[0].images).toEqual(['https://gchat.qpic.cn/a.jpg'])
  })

  it('空节点不炸，非数组返回空列表', () => {
    expect(normalizeForwardNodes(null)).toEqual([])
    expect(normalizeForwardNodes([{ message: [] }])[0].text).toBe('[空消息]')
  })

  it('内层合并转发（processNestedForward 改写过的 uuid）输出可点链接', () => {
    const messages = normalizeForwardNodes([
      {
        user_id: 10001,
        nickname: '张三',
        time: 1_700_000_000,
        seq: 1,
        message: [
          { type: 'text', text: '看这个' },
          { type: 'forward', data: JSON.stringify({ type: 'forward', uuid: 'uuid-9f3c' }) },
        ],
      },
    ])

    expect(messages[0].text).toBe('看这个[嵌套转发消息]')
    expect(messages[0].links).toEqual([{ label: '[嵌套转发消息]', url: '/chatRecord?uuid=uuid-9f3c' }])
  })

  it('线上 QQ 的内层 json(resId) 用解析器翻成 uuid，翻不出来才退化成死文本', () => {
    const jsonNode = (resId: string) => [{
      user_id: 10001,
      nickname: '张三',
      time: 1_700_000_000,
      seq: 1,
      message: [{ type: 'json', data: JSON.stringify({ app: 'com.tencent.multimsg', meta: {}, type: 'forward', resId }) }],
    }]

    const resolved = normalizeForwardNodes(jsonNode('res-abc'), {
      resolveForwardUuid: resId => (resId === 'res-abc' ? 'uuid-abc' : undefined),
    })
    expect(resolved[0].text).toBe('[嵌套转发消息]')
    expect(resolved[0].links).toEqual([{ label: '[嵌套转发消息]', url: '/chatRecord?uuid=uuid-abc' }])

    const unresolved = normalizeForwardNodes(jsonNode('res-abc'))
    expect(unresolved[0].text).toBe('[卡片消息]')
    expect(unresolved[0].links).toBeUndefined()
  })

  it('普通 json 卡片（不是 forward）不带链接', () => {
    const messages = normalizeForwardNodes([{
      user_id: 10001,
      nickname: '张三',
      time: 1_700_000_000,
      message: [{ type: 'json', data: JSON.stringify({ app: 'com.tencent.miniapp', uuid: 'not-a-forward' }) }],
    }])

    expect(messages[0].text).toBe('[卡片消息]')
    expect(messages[0].links).toBeUndefined()
  })

  it('识别 com.tencent.multimsg meta.detail.resid、XML m_resid 与内联展开 content', () => {
    const jsonCard = normalizeForwardNodes([{
      user_id: 10001,
      nickname: '张三',
      time: 1_700_000_000,
      message: [{
        type: 'json',
        data: JSON.stringify({ app: 'com.tencent.multimsg', meta: { detail: { resid: 'res-multi' } } }),
      }],
    }], {
      resolveForwardUuid: resId => (resId === 'res-multi' ? 'uuid-multi' : undefined),
    })
    expect(jsonCard[0].links).toEqual([{ label: '[嵌套转发消息]', url: '/chatRecord?uuid=uuid-multi' }])

    const xmlCard = normalizeForwardNodes([{
      user_id: 10001,
      nickname: '张三',
      time: 1_700_000_000,
      message: [{
        type: 'xml',
        data: { data: '<msg action="viewMultiMsg" m_resid="res-xml" m_fileName="f.xml"></msg>' },
      }],
    }], {
      resolveForwardUuid: resId => (resId === 'res-xml' ? 'uuid-xml' : undefined),
    })
    expect(xmlCard[0].links).toEqual([{ label: '[嵌套转发消息]', url: '/chatRecord?uuid=uuid-xml' }])

    const expanded = normalizeForwardNodes([{
      user_id: 10001,
      nickname: '张三',
      time: 1_700_000_000,
      message: [{
        type: 'forward',
        data: {
          content: [{
            user_id: 10002,
            nickname: '李四',
            time: 1_700_000_010,
            message: [{ type: 'text', text: '内联消息' }],
          }],
        },
      }],
    }])
    expect(expanded[0].text).toBe('李四: 内联消息')
  })
})

describe('GET /api/forward/:uuid', () => {
  it('按 uuid 查记录并返回归一后的消息（响应不含 resId），不需要管理员权限', async () => {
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
    // 响应里不能再出现 resId（QQ 内部资源 id）
    expect(body.data).not.toHaveProperty('resId')
    expect(body.data.needFetch).toBe(false)
    expect(body.data.messages[0]).toMatchObject({ senderName: '张三', text: '明天几点集合' })
    // 实例必须来自 fromPair，而不是写死 0
    expect(getInstanceMock).toHaveBeenCalledWith(7)
    expect(getForwardMsg).toHaveBeenCalledWith('res-1', 'record.json', { timeoutMs: 8000 })
  })

  it('QQ 客户端不在时返回 needFetch=true，页面据此显示可重试空态', async () => {
    // 换个 uuid：上一个用例已经把 uuid-1 的内容写进 5 分钟缓存
    state.entry = { ...state.entry, id: 'uuid-2', resId: 'res-2' }
    const app = await createApp()
    const response = await app.inject({ method: 'GET', url: '/api/forward/uuid-2' })
    await app.close()

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.success).toBe(true)
    expect(body.data).toMatchObject({ id: 'uuid-2', messages: [], needFetch: true, reason: 'qq-client-unavailable' })
    expect(body.data).not.toHaveProperty('resId')
  })

  it('uuid 不存在返回 404', async () => {
    state.entry = null
    const app = await createApp()
    const response = await app.inject({ method: 'GET', url: '/api/forward/missing' })
    await app.close()

    expect(response.statusCode).toBe(404)
    expect(response.json().success).toBe(false)
  })

  it('内层合并转发的 resId 翻成 uuid，响应里给出可点链接（不再只有死文本）', async () => {
    state.entry = { ...state.entry, id: 'uuid-nested', resId: 'res-outer' }
    const getForwardMsg = mock(async () => [
      {
        user_id: 10001,
        nickname: '张三',
        time: 1_700_000_000,
        seq: 1,
        message: [{ type: 'json', data: JSON.stringify({ type: 'forward', resId: 'res-inner' }) }],
      },
    ])
    state.instance = { qqClient: { getForwardMsg } }
    // 第一条 findFirst 查记录本身，后面那条查内层转发行
    ;(findFirstMock as any).mockImplementation(async (args: any) =>
      args?.where?.right === 'res-inner' ? { id: 'uuid-inner' } : state.entry,
    )

    const app = await createApp()
    const response = await app.inject({ method: 'GET', url: '/api/forward/uuid-nested' })
    await app.close()

    const message = response.json().data.messages[0]
    expect(message.text).toBe('[嵌套转发消息]')
    expect(message.links).toEqual([{ label: '[嵌套转发消息]', url: '/chatRecord?uuid=uuid-inner' }])
    ;(findFirstMock as any).mockImplementation(async () => state.entry)
  })

  it('内层转发缺失且存在 fromPairId 时自动插入 ForwardMultiple 记录并生成链接', async () => {
    state.entry = { id: 'uuid-insert-outer', resId: 'res-outer-2', fromPairId: 55, fromPair: { instanceId: 7 } }
    const getForwardMsg = mock(async () => [
      {
        user_id: 10001,
        nickname: '张三',
        time: 1_700_000_000,
        seq: 1,
        message: [{
          type: 'json',
          data: JSON.stringify({ app: 'com.tencent.multimsg', meta: { detail: { resid: 'res-new-inner', fileName: 'inner.json' } } }),
        }],
      },
    ])
    state.instance = { qqClient: { getForwardMsg } }
    ;(findFirstMock as any).mockImplementation(async (args: any) =>
      args?.where?.right === 'res-new-inner' ? null : state.entry,
    )

    const app = await createApp()
    const response = await app.inject({ method: 'GET', url: '/api/forward/uuid-insert-outer' })
    await app.close()

    const message = response.json().data.messages[0]
    expect(insertMock).toHaveBeenCalledTimes(1)
    expect(insertValuesMock).toHaveBeenCalledWith({
      resId: 'res-new-inner',
      fileName: 'inner.json',
      fromPairId: 55,
    })
    expect(message.links).toEqual([{ label: '[嵌套转发消息]', url: '/chatRecord?uuid=uuid-inserted' }])
    ;(findFirstMock as any).mockImplementation(async () => state.entry)
  })

  it('NapCat 取不到时真的调用了 getForwardMsg，并返回 reason=content-unavailable', async () => {
    state.entry = { ...state.entry, id: 'uuid-empty', resId: 'res-empty' }
    const getForwardMsg = mock(async () => [])
    state.instance = { qqClient: { getForwardMsg } }

    const app = await createApp()
    const response = await app.inject({ method: 'GET', url: '/api/forward/uuid-empty' })
    await app.close()

    expect(response.statusCode).toBe(200)
    // 接口必须真的拿 resId 去打 NapCat（超时/ResID 失效在适配器里被吞成 []）
    expect(getForwardMsg).toHaveBeenCalledWith('res-empty', 'record.json', { timeoutMs: 8000 })
    expect(response.json().data).toMatchObject({
      messages: [],
      needFetch: true,
      reason: 'content-unavailable',
    })
  })

  it('关系缺失时按 fromPairId 显式查实例，绝不回退 0', async () => {
    state.entry = { id: 'uuid-pair', resId: 'res-pair', fileName: 'record.json', fromPairId: 42 }
    state.pair = { id: 42, instanceId: 9 }
    const getForwardMsg = mock(async () => [
      { user_id: 1, nickname: 'A', time: 1, seq: 1, message: [{ type: 'text', text: 'hi' }] },
    ])
    state.instance = { qqClient: { getForwardMsg } }

    const app = await createApp()
    const response = await app.inject({ method: 'GET', url: '/api/forward/uuid-pair' })
    await app.close()

    expect(pairFindFirstMock).toHaveBeenCalledTimes(1)
    expect(getInstanceMock).toHaveBeenCalledWith(9)
    expect(getInstanceMock).not.toHaveBeenCalledWith(0)
    expect(response.json().data.needFetch).toBe(false)
  })

  it('同一 uuid 的正文缓存 5 分钟，连续打开只打一次 NapCat', async () => {
    state.entry = { ...state.entry, id: 'uuid-cache', resId: 'res-cache' }
    const getForwardMsg = mock(async () => [
      { user_id: 1, nickname: 'A', time: 1, seq: 1, message: [{ type: 'text', text: 'hi' }] },
    ])
    state.instance = { qqClient: { getForwardMsg } }

    const app = await createApp()
    const first = await app.inject({ method: 'GET', url: '/api/forward/uuid-cache' })
    const second = await app.inject({ method: 'GET', url: '/api/forward/uuid-cache' })
    await app.close()

    expect(first.json().data.needFetch).toBe(false)
    expect(second.json().data.messages).toHaveLength(1)
    expect(getForwardMsg).toHaveBeenCalledTimes(1)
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
      // 取不到时的空态文案（不是空白）
      expect(response.body).toContain('内容已过期或无法获取')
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

const XSS_PAYLOAD = '<img src=x onerror=alert(1)>'

describe('senderId 去标识', () => {
  it('是 8 位不可逆哈希：不含 QQ 号，同一人稳定可归组，不同人不同', () => {
    const messages = normalizeForwardNodes([
      { user_id: 10001, nickname: 'A', time: 1_700_000_000, message: [{ type: 'text', text: 'hi' }] },
      { user_id: 10001, nickname: 'A', time: 1_700_000_001, message: [{ type: 'text', text: 'hello' }] },
      { user_id: 20002, nickname: 'B', time: 1_700_000_002, message: [{ type: 'text', text: 'yo' }] },
    ])

    expect(messages[0].senderId).toMatch(/^[0-9a-f]{8}$/)
    expect(messages[0].senderId).not.toContain('10001')
    // 同一个人多条消息仍然归到同一个键（前端按它分组 / 取头像色）
    expect(messages[0].senderId).toBe(messages[1].senderId)
    expect(messages[0].senderId).not.toBe(messages[2].senderId)
  })

  it('没有 user_id 时给空键（前端回落「QQ 用户」）', () => {
    expect(normalizeForwardNodes([{ nickname: 'x', message: [] }])[0].senderId).toBe('')
  })
})

describe('XSS 回归：消息内容只当数据', () => {
  it('nickname / text 里的标签保持为纯数据，服务端不产出 HTML', () => {
    const messages = normalizeForwardNodes([
      { user_id: 10001, nickname: XSS_PAYLOAD, time: 1_700_000_000, message: [{ type: 'text', text: XSS_PAYLOAD }] },
    ])

    expect(messages[0].senderName).toBe(XSS_PAYLOAD)
    expect(messages[0].text).toBe(XSS_PAYLOAD)
    expect(JSON.stringify(messages)).not.toContain('<script')
  })

  it('查看页只用 textContent 写文本，没有 innerHTML 注入点，也不拼 QQ 号', async () => {
    const app = await createApp()
    const page = await app.inject({ method: 'GET', url: `/chatRecord?uuid=${encodeURIComponent(XSS_PAYLOAD)}` })
    await app.close()

    expect(page.statusCode).toBe(200)
    expect(page.headers['cache-control']).toBe('no-store')
    // 查询参数不会被回显进 HTML
    expect(page.body).not.toContain('onerror=alert(1)')
    // 昵称 / 正文一律走 textContent
    expect(page.body).toContain('who.textContent = name')
    expect(page.body).toContain('text.textContent = displayText')
    // 内层转发链接也用 textContent + 白名单 href（只认本站 /chatRecord?uuid=）
    expect(page.body).toContain('anchor.textContent = String(link.label')
    expect(page.body).toContain("link.url.indexOf('/chatRecord?uuid=') !== 0")
    expect(page.body).not.toContain('innerHTML')
    expect(page.body).not.toContain('insertAdjacentHTML')
    expect(page.body).not.toContain('document.write')
    // 昵称缺失时不再拼 QQ 号
    expect(page.body).toContain(`'QQ 用户'`)
    expect(page.body).not.toContain(`'QQ ' +`)
  })

  it('接口按 JSON 返回并带 nosniff，不把消息当 HTML 输出', async () => {
    const getForwardMsg = mock(async () => [
      { user_id: 10001, nickname: XSS_PAYLOAD, time: 1_700_000_000, seq: 1, message: [{ type: 'text', text: XSS_PAYLOAD }] },
    ])
    state.instance = { qqClient: { getForwardMsg } }
    state.entry = { ...state.entry, id: 'uuid-xss', resId: 'res-xss' }

    const app = await createApp()
    const response = await app.inject({ method: 'GET', url: '/api/forward/uuid-xss' })
    await app.close()

    expect(response.headers['content-type']).toContain('application/json')
    expect(response.headers['x-content-type-options']).toBe('nosniff')
    expect(response.headers['cache-control']).toBe('no-store')

    const body = response.json()
    expect(body.data.messages[0].senderName).toBe(XSS_PAYLOAD)
    expect(body.data.messages[0].text).toBe(XSS_PAYLOAD)
    expect(body.data).not.toHaveProperty('resId')
  })
})

describe('纯图片消息不再打出 CQ 码', () => {
  const imageNode = (extra: Record<string, any> = {}) => ({
    user_id: 10001,
    nickname: '张三',
    time: 1_700_000_000,
    seq: 1,
    message: [{ type: 'image', url: 'https://gchat.qpic.cn/p.jpg' }],
    raw_message: '[CQ:image,file=p.jpg,url=https://gchat.qpic.cn/p.jpg]',
    ...extra,
  })

  it('纯图片节点：text 为空，不含 [CQ:', () => {
    const [message] = normalizeForwardNodes([imageNode()])
    expect(message.images).toEqual(['https://gchat.qpic.cn/p.jpg'])
    expect(message.text).toBe('')
    expect(message.text).not.toContain('[CQ:')
  })

  it('纯文本节点：照常显示文本', () => {
    const [message] = normalizeForwardNodes([imageNode({ message: [{ type: 'text', text: '你好' }], raw_message: '你好' })])
    expect(message.text).toBe('你好')
  })

  it('文字 + 图片：只显示文字，不含 CQ 码', () => {
    const [message] = normalizeForwardNodes([imageNode({
      message: [
        { type: 'text', text: '看这个' },
        { type: 'image', url: 'https://gchat.qpic.cn/p.jpg' },
      ],
    })])

    expect(message.text).toBe('看这个')
    expect(message.text).not.toContain('[CQ:')
    expect(message.images).toHaveLength(1)
  })

  it('接口响应里也不出现 CQ 码', async () => {
    const getForwardMsg = mock(async () => [imageNode()])
    state.instance = { qqClient: { getForwardMsg } }
    state.entry = { ...state.entry, id: 'uuid-cq', resId: 'res-cq' }

    const app = await createApp()
    const response = await app.inject({ method: 'GET', url: '/api/forward/uuid-cq' })
    await app.close()

    const body = response.json()
    expect(body.data.messages[0].text).toBe('')
    expect(response.body).not.toContain('[CQ:')
  })
})

describe('图片 URL 白名单', () => {
  const imagesFor = (url: string) => normalizeForwardNodes([
    { user_id: 10001, time: 1_700_000_000, message: [{ type: 'image', url }] },
  ])

  it('放行 https + QQ 图片域名（含协议相对 URL）', () => {
    expect(imagesFor('https://gchat.qpic.cn/a.jpg')[0].images).toEqual(['https://gchat.qpic.cn/a.jpg'])
    expect(imagesFor('//gchat.qpic.cn/b.jpg')[0].images).toEqual(['https://gchat.qpic.cn/b.jpg'])
    expect(imagesFor('https://multimedia.nt.qq.com.cn/download?id=1&m=0')[0].images).toHaveLength(1)
    expect(imagesFor('https://q1.qlogo.cn/g?b=qq&nk=1&s=640')[0].images).toHaveLength(1)
  })

  it('javascript: / data: / http / 第三方域名一律退化成 [图片] 占位', () => {
    for (const url of [
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
      'http://gchat.qpic.cn/a.jpg',
      'https://evil.example.com/a.png',
      'https://qpic.cn.evil.example/a.png',
      'https://evilqpic.cn/a.png',
    ]) {
      const [message] = imagesFor(url)
      expect(message.images).toEqual([])
      expect(message.text).toBe('[图片]')
    }
  })
})

describe('凭据接口加固', () => {
  it('接口与页面都带 cache-control: no-store', async () => {
    const app = await createApp()
    const api = await app.inject({ method: 'GET', url: '/api/forward/uuid-1' })
    const page = await app.inject({ method: 'GET', url: '/chatRecord?uuid=uuid-1' })
    await app.close()

    expect(api.headers['cache-control']).toBe('no-store')
    expect(page.headers['cache-control']).toBe('no-store')
  })

  it('单 IP 60 秒超过 30 次返回 429 + retry-after', async () => {
    state.entry = null
    const app = await createApp()
    const codes: number[] = []
    for (let i = 0; i < 30; i++) {
      const response = await app.inject({ method: 'GET', url: `/api/forward/miss-${i}` })
      codes.push(response.statusCode)
    }
    const limited = await app.inject({ method: 'GET', url: '/api/forward/miss-over' })
    await app.close()

    expect(codes).toEqual(Array.from({ length: 30 }, () => 404))
    expect(limited.statusCode).toBe(429)
    expect(limited.headers['retry-after']).toBe('60')
    expect(limited.json().success).toBe(false)
  })

  it('限流是固定窗口：同 IP 超限后，其它 IP 不受影响，窗口过后复位', () => {
    const limiter = createRateLimiter(2, 60_000)
    expect(limiter.hit('ip-a', 0)).toBe(true)
    expect(limiter.hit('ip-a', 1)).toBe(true)
    expect(limiter.hit('ip-a', 2)).toBe(false)
    expect(limiter.hit('ip-b', 2)).toBe(true)
    expect(limiter.hit('ip-a', 60_001)).toBe(true)
  })

  it('记录没有 createdAt 列时不判过期', () => {
    expect(isForwardRecordExpired({ id: 'x' })).toBe(false)
    const recent = new Date(Date.now() - 29 * 24 * 60 * 60 * 1000)
    expect(isForwardRecordExpired({ id: 'x', createdAt: recent })).toBe(false)
    expect(isForwardRecordExpired({ id: 'x', createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) })).toBe(true)
    expect(isForwardRecordExpired({ id: 'x', createdAt: Math.floor(Date.now() / 1000) - 31 * 24 * 3600 })).toBe(true)
  })

  it('带 31 天前的 createdAt 时返回 410「记录已过期」', async () => {
    state.entry = { ...state.entry, id: 'uuid-old', createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) }
    const app = await createApp()
    const response = await app.inject({ method: 'GET', url: '/api/forward/uuid-old' })
    await app.close()

    expect(response.statusCode).toBe(410)
    expect(response.json().message).toContain('记录已过期')
    expect(response.headers['cache-control']).toBe('no-store')
  })

  it('旧公开接口 /api/messages/merged/:uuid 已删除（无调用方）', () => {
    const source = readFileSync(new URL('../messages.ts', import.meta.url), 'utf8')
    expect(source).not.toContain('/api/messages/merged')
    expect(source).not.toContain('getInstance(0)')
  })
})
