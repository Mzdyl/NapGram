import type { UnifiedMessage } from '@napgram/message-kit'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { instanceRegistry } from '../../../../instance-registry.js'
import { PAIR_INACTIVE_FLAG } from '../PairLifecycleService.js'
import { UnboundGroupAlertService } from '../UnboundGroupAlertService.js'

function createGroupMsg(overrides: Partial<UnifiedMessage> = {}): UnifiedMessage {
  return {
    id: 'msg-1',
    platform: 'qq',
    sender: { id: '55501', name: 'Alice' },
    chat: { id: '90001', type: 'group', name: 'ChatFallbackName' },
    content: [{ type: 'text', data: { text: 'hello world' } }],
    timestamp: 1_700_000_000_000,
    metadata: { raw: { sender: { card: 'AliceCard', nickname: 'AliceNick' } } },
    ...overrides,
  } as UnifiedMessage
}

describe('UnboundGroupAlertService', () => {
  let tmpDir: string
  let nowValue: number
  let origKeywords: string | undefined
  let origCooldown: string | undefined

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'napgram-unbound-alert-'))
    nowValue = 1_700_000_000_000
    origKeywords = process.env.UNBOUND_GROUP_ALERT_KEYWORDS
    origCooldown = process.env.UNBOUND_GROUP_ALERT_COOLDOWN_MS
    delete process.env.UNBOUND_GROUP_ALERT_KEYWORDS
    delete process.env.UNBOUND_GROUP_ALERT_COOLDOWN_MS
  })

  afterEach(async () => {
    if (origKeywords === undefined)
      delete process.env.UNBOUND_GROUP_ALERT_KEYWORDS
    else
      process.env.UNBOUND_GROUP_ALERT_KEYWORDS = origKeywords

    if (origCooldown === undefined)
      delete process.env.UNBOUND_GROUP_ALERT_COOLDOWN_MS
    else
      process.env.UNBOUND_GROUP_ALERT_COOLDOWN_MS = origCooldown

    await rm(tmpDir, { recursive: true, force: true })
  })

  function buildService(overrides: { selfUin?: string, groupInfo?: any } = {}) {
    const qqClient: any = {
      uin: overrides.selfUin ?? '123456',
      getGroupInfo: mock().mockResolvedValue(overrides.groupInfo ?? { name: 'Dev Group', remark: 'My Dev Group' }),
    }
    const instance: any = { id: 7, qqClient }
    const service = new UnboundGroupAlertService(instance, qqClient, {
      dataDir: tmpDir,
      now: () => nowValue,
    })
    return { service, qqClient, instance }
  }

  it('triggers on @me segment and formats exact alert payload with remark > name', async () => {
    const { service, qqClient } = buildService()
    const msg = createGroupMsg({
      content: [
        { type: 'at', data: { userId: '123456', userName: 'Me' } },
        { type: 'text', data: { text: ' 看下这个' } },
        { type: 'image', data: { url: 'https://example.test/a.png' } },
      ],
    })

    const alert = await service.evaluate(msg)
    expect(alert).not.toBeNull()
    expect(alert?.qqGroupId).toBe('90001')
    expect(alert?.groupName).toBe('My Dev Group')
    expect(alert?.reason).toBe('at-me')
    expect(alert?.text).toBe([
      '🔔 未绑定 QQ 群提醒（有人 @了你）',
      '🤖 账号：实例 #7（123456）',
      '📍 群聊：My Dev Group (90001)',
      '👤 发送者：AliceCard (55501)',
      '💬 内容：@Me 看下这个[图片]',
    ].join('\n'))
    expect(qqClient.getGroupInfo).toHaveBeenCalledTimes(1)
  })

  it('triggers on @me via plain CQ code and data.qq / data.targetId', async () => {
    const { service } = buildService()

    const alert1 = await service.evaluate(createGroupMsg({
      chat: { id: '90001', type: 'group' },
      content: [{ type: 'text', data: { text: 'hey [CQ:at,qq=123456] ping' } }],
    }))
    expect(alert1?.reason).toBe('at-me')

    const alert2 = await service.evaluate(createGroupMsg({
      chat: { id: '90002', type: 'group' },
      content: [{ type: 'at', data: { targetId: 123456 } } as any],
    }))
    expect(alert2?.reason).toBe('at-me')
  })

  it('triggers on @all via isAll, userId=all, qq=-1, and plain @全体成员', async () => {
    const { service } = buildService()

    const a1 = await service.evaluate(createGroupMsg({
      chat: { id: '90011', type: 'group' },
      content: [{ type: 'at', data: { isAll: true, userId: '0' } } as any, { type: 'text', data: { text: ' 公告' } }],
    }))
    expect(a1?.reason).toBe('at-all')
    expect(a1?.text).toContain('（@全体成员）')

    const a2 = await service.evaluate(createGroupMsg({
      chat: { id: '90012', type: 'group' },
      content: [{ type: 'at', data: { userId: 'all' } } as any],
    }))
    expect(a2?.reason).toBe('at-all')

    const a3 = await service.evaluate(createGroupMsg({
      chat: { id: '90013', type: 'group' },
      content: [{ type: 'at', data: { qq: '-1' } } as any],
    }))
    expect(a3?.reason).toBe('at-all')

    const a4 = await service.evaluate(createGroupMsg({
      chat: { id: '90014', type: 'group' },
      content: [{ type: 'text', data: { text: '@全体成员 请查收' } }],
    }))
    expect(a4?.reason).toBe('at-all')
  })

  it('triggers on case-insensitive UNBOUND_GROUP_ALERT_KEYWORDS', async () => {
    process.env.UNBOUND_GROUP_ALERT_KEYWORDS = '紧急, ProdAlert | 线上故障\nP0'
    const { service } = buildService()

    const alert = await service.evaluate(createGroupMsg({
      content: [{ type: 'text', data: { text: 'We got a prodalert on api-1' } }],
    }))
    expect(alert?.reason).toBe('keyword')
    expect(alert?.text).toContain('（命中关键词「ProdAlert」）')
  })

  it('returns null for non-group messages or messages without triggers', async () => {
    const { service } = buildService()

    const priv = await service.evaluate(createGroupMsg({
      chat: { id: '55501', type: 'private' },
      content: [{ type: 'at', data: { userId: '123456' } }],
    }))
    expect(priv).toBeNull()

    const otherAt = await service.evaluate(createGroupMsg({
      content: [{ type: 'at', data: { userId: '999999', userName: 'Other' } }],
    }))
    expect(otherAt).toBeNull()
  })

  it('enforces per-group per-kind cooldowns (60s for at-me, 10m default for at-all/keyword)', async () => {
    const { service } = buildService()
    const atMeMsg = createGroupMsg({
      content: [{ type: 'at', data: { userId: '123456' } }],
    })
    const atAllMsg = createGroupMsg({
      content: [{ type: 'text', data: { text: '@全体成员 通知' } }],
    })

    expect(await service.evaluate(atMeMsg)).not.toBeNull()
    // Within 60s -> blocked
    nowValue += 59_000
    expect(await service.evaluate(atMeMsg)).toBeNull()
    // Different trigger kind in same group -> allowed independently
    expect(await service.evaluate(atAllMsg)).not.toBeNull()
    // After 60s -> at-me allowed again
    nowValue += 2_000
    expect(await service.evaluate(atMeMsg)).not.toBeNull()
    // at-all still blocked within 600s
    nowValue += 500_000
    expect(await service.evaluate(atAllMsg)).toBeNull()
    // After 600s -> at-all allowed again
    nowValue += 100_001
    expect(await service.evaluate(atAllMsg)).not.toBeNull()
  })

  it('persists ignored groups to disk and loads them lazily in a new instance', async () => {
    const { service, qqClient, instance } = buildService()
    const atMeMsg = createGroupMsg({
      content: [{ type: 'at', data: { userId: '123456' } }],
    })

    await service.ignoreGroup('90001')
    expect(service.isIgnored('90001')).toBe(true)
    expect(await service.evaluate(atMeMsg)).toBeNull()

    const filePath = path.join(tmpDir, 'ignored-unbound-groups-7.json')
    const raw = JSON.parse(await readFile(filePath, 'utf8'))
    expect(raw).toEqual(['90001'])

    const fresh = new UnboundGroupAlertService(instance, qqClient, {
      dataDir: tmpDir,
      now: () => nowValue,
    })
    expect(await fresh.evaluate(atMeMsg)).toBeNull()
    expect(fresh.isIgnored('90001')).toBe(true)
  })

  it('tolerates corrupt ignore file gracefully', async () => {
    const filePath = path.join(tmpDir, 'ignored-unbound-groups-7.json')
    await writeFile(filePath, '{corrupt json', 'utf8')
    const { service } = buildService()

    const alert = await service.evaluate(createGroupMsg({
      content: [{ type: 'at', data: { userId: '123456' } }],
    }))
    expect(alert?.reason).toBe('at-me')
  })

  it('buffers latest triggering message and consumes it once with 24h TTL', async () => {
    const { service } = buildService()
    const msg1 = createGroupMsg({
      id: 'm-1',
      content: [{ type: 'at', data: { userId: '123456' } }],
    })
    const msg2 = createGroupMsg({
      id: 'm-2',
      content: [{ type: 'text', data: { text: '@全体成员 2' } }],
    })

    await service.evaluate(msg1)
    await service.evaluate(msg2)
    expect(service.consumeBufferedMessage('90001')?.id).toBe('m-2')
    expect(service.consumeBufferedMessage('90001')).toBeUndefined()

    // Expiry check (> 24h)
    nowValue += 61_000
    await service.evaluate(msg1)
    nowValue += 24 * 60 * 60 * 1000 + 1
    expect(service.consumeBufferedMessage('90001')).toBeUndefined()
  })

  it('caches group display name for 10m and truncates long preview to 150 chars', async () => {
    const { service, qqClient } = buildService({ groupInfo: { name: 'PlainGroup' } })
    const longText = 'A'.repeat(200)
    const alert1 = await service.evaluate(createGroupMsg({
      content: [
        { type: 'at', data: { userId: '123456' } },
        { type: 'text', data: { text: ` ${longText}` } },
      ],
    }))
    expect(alert1?.groupName).toBe('PlainGroup')
    const contentLine = alert1!.text.split('\n').find(l => l.startsWith('💬 内容：'))!
    const previewBody = contentLine.slice('💬 内容：'.length)
    expect(previewBody.length).toBeLessThanOrEqual(150)
    expect(previewBody.endsWith('…')).toBe(true)

    // Trigger again after 65s (< 10m): getGroupInfo should still only be called once
    nowValue += 65_000
    await service.evaluate(createGroupMsg({
      content: [{ type: 'at', data: { userId: '123456' } }],
    }))
    expect(qqClient.getGroupInfo).toHaveBeenCalledTimes(1)

    // After 10m: cache refreshes
    nowValue += 10 * 60 * 1000
    await service.evaluate(createGroupMsg({
      content: [{ type: 'at', data: { userId: '123456' } }],
    }))
    expect(qqClient.getGroupInfo).toHaveBeenCalledTimes(2)
  })

  it('ignores messages sent by a sibling instance QQ UIN', async () => {
    const { service } = buildService()
    const spy = spyOn(instanceRegistry, 'getAll').mockReturnValue([
      { id: 7, qqClient: { uin: '123456' } },
      { id: 8, qqClient: { uin: '55501' } },
    ] as any)
    try {
      const alert = await service.evaluate(createGroupMsg({
        sender: { id: '55501', name: 'SiblingBot' },
        content: [{ type: 'at', data: { userId: '123456' } }],
      }))
      expect(alert).toBeNull()
    }
    finally {
      spy.mockRestore()
    }
  })

  it('suppresses at-all and keyword alerts when a sibling instance has an active pair for the group, but still allows at-me', async () => {
    process.env.UNBOUND_GROUP_ALERT_KEYWORDS = '紧急'
    const { service } = buildService()
    const siblingMap = {
      findByQQ: mock((q: any) => {
        const id = typeof q === 'object' ? String(q.id) : String(q)
        return id === '90001' ? { id: 99, qqRoomId: 90001n, qqChatType: 'group', flags: 0 } : undefined
      }),
    }
    const inactiveSiblingMap = {
      findByQQ: mock((q: any) => {
        const id = typeof q === 'object' ? String(q.id) : String(q)
        return id === '90002' ? { id: 100, qqRoomId: 90002n, qqChatType: 'group', flags: PAIR_INACTIVE_FLAG } : undefined
      }),
    }
    const spy = spyOn(instanceRegistry, 'getAll').mockReturnValue([
      { id: 7, qqClient: { uin: '123456' } },
      { id: 8, qqClient: { uin: '888888' }, forwardPairs: siblingMap },
      { id: 9, qqClient: { uin: '999999' }, forwardPairs: inactiveSiblingMap },
    ] as any)

    try {
      // Group 90001 actively bound by sibling #8 -> at-all and keyword suppressed
      expect(await service.evaluate(createGroupMsg({
        chat: { id: '90001', type: 'group' },
        content: [{ type: 'text', data: { text: '@全体成员 公告' } }],
      }))).toBeNull()

      expect(await service.evaluate(createGroupMsg({
        chat: { id: '90001', type: 'group' },
        content: [{ type: 'text', data: { text: '紧急事件' } }],
      }))).toBeNull()

      // Direct @me for instance #7 still triggers!
      const atMeAlert = await service.evaluate(createGroupMsg({
        chat: { id: '90001', type: 'group' },
        content: [{ type: 'at', data: { userId: '123456' } }],
      }))
      expect(atMeAlert?.reason).toBe('at-me')

      // Group 90002 only has an INACTIVE pair on sibling #9 -> at-all still triggers
      const inactiveGroupAlert = await service.evaluate(createGroupMsg({
        chat: { id: '90002', type: 'group' },
        content: [{ type: 'text', data: { text: '@全体成员 公告' } }],
      }))
      expect(inactiveGroupAlert?.reason).toBe('at-all')
    }
    finally {
      spy.mockRestore()
    }
  })

  it('includes instance nickname and UIN in the alert identity label when available', async () => {
    const { service, qqClient } = buildService({ selfUin: '777888' })
    qqClient.nickname = 'WorkQQ'
    const alert = await service.evaluate(createGroupMsg({
      content: [{ type: 'at', data: { userId: '777888' } }],
    }))
    expect(alert?.text).toContain('🤖 账号：实例 #7（WorkQQ / 777888）')
  })
})
