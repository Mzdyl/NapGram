import { describe, expect, it } from 'bun:test'
import {
  buildOwnerActionButtons,
  buildOwnerActionCallbackData,
  emptyOwnerActionKeyboard,
  formatFriendRequestNotice,
  formatGroupRequestNotice,
  formatNewFriendNotice,
  formatNewGroupNotice,
  FRIEND_REQUEST_ACTIONS,
  NEW_FRIEND_ACTIONS,
  ownerActionResultLine,
  OwnerActionSessionStore,
  parseOwnerActionCallbackData,
  toOwnerActionKeyboard,
} from '../OwnerActionButtons.js'

describe('OwnerActionButtons — callback data', () => {
  it('round-trips action + nonce', () => {
    const data = buildOwnerActionCallbackData('approve', 'abc123')
    expect(data).toBe('qqown:approve:abc123')
    expect(parseOwnerActionCallbackData(data)).toEqual({ action: 'approve', nonce: 'abc123' })
  })

  it('round-trips 4-part qqown:<instanceId>:<action>:<nonce> and rejects non-numeric instanceId', () => {
    const data = buildOwnerActionCallbackData('approve', 'abc123', 7)
    expect(data).toBe('qqown:7:approve:abc123')
    expect(parseOwnerActionCallbackData(data)).toEqual({ instanceId: 7, action: 'approve', nonce: 'abc123' })
    expect(parseOwnerActionCallbackData('qqown:bad:approve:abc123')).toBeNull()
  })

  it('fits the 64-byte Telegram callback budget even with a long nonce', () => {
    const data = buildOwnerActionCallbackData('reject', 'f'.repeat(32))
    expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(64)
  })

  it('rejects foreign / malformed data', () => {
    expect(parseOwnerActionCallbackData('addgrp:g:1234:abcdef')).toBeNull()
    expect(parseOwnerActionCallbackData('qqown:bind')).toBeNull()
    expect(parseOwnerActionCallbackData('qqown:destroy:abc')).toBeNull()
    expect(parseOwnerActionCallbackData('qqown:bind:')).toBeNull()
    expect(parseOwnerActionCallbackData(null)).toBeNull()
  })
})

describe('OwnerActionButtons — keyboard', () => {
  it('renders one button per row, same shape as the /addgroup picker', () => {
    const rows = buildOwnerActionButtons(NEW_FRIEND_ACTIONS, 'n1')
    expect(rows.map(row => row[0].text)).toEqual(['创建关联群', '忽略'])
    expect(rows[0][0].data).toBe('qqown:bind:n1')

    const markup = toOwnerActionKeyboard(FRIEND_REQUEST_ACTIONS, 'n2')
    expect(markup.type).toBe('inline')
    expect((markup as any).buttons.map((row: any[]) => row[0].text)).toEqual(['同意', '拒绝'])
    // callback 按钮的 data 是字节（与选择器同一套编码）
    expect((markup as any).buttons[0][0].data instanceof Uint8Array).toBe(true)
  })

  it('exposes an empty keyboard for "handled" messages', () => {
    expect(emptyOwnerActionKeyboard()).toEqual({ type: 'inline', buttons: [] })
  })
})

describe('OwnerActionButtons — notice copy', () => {
  it('drops the hand-typed command from the new-friend notice', () => {
    const text = formatNewFriendNotice({ qqUserId: '55555', name: '新朋友' })
    expect(text).toContain('发现新 QQ 好友')
    expect(text).toContain('QQ: 55555')
    expect(text).toContain('昵称: 新朋友')
    expect(text).not.toContain('/addfriend')
  })

  it('drops the hand-typed command from the new-group notice', () => {
    const text = formatNewGroupNotice({ qqGroupId: '30003', name: '新群' })
    expect(text).toContain('发现新 QQ 群')
    expect(text).toContain('群号: 30003')
    expect(text).not.toContain('/addgroup')
  })

  it('renders the friend request card', () => {
    const text = formatFriendRequestNotice({ qqUserId: '66666', name: '小王', comment: '我是小王' })
    expect(text.split('\n')).toEqual([
      '👤 收到好友申请',
      '昵称: 小王',
      '账号: 66666',
      '附言: 我是小王',
    ])
  })

  it('falls back to （无） for empty name/comment', () => {
    const text = formatFriendRequestNotice({ qqUserId: '66666', name: '', comment: '' })
    expect(text).toContain('昵称: （无）')
    expect(text).toContain('附言: （无）')
  })

  it('renders invite vs join wording for group requests', () => {
    const invite = formatGroupRequestNotice({
      qqGroupId: '30003',
      qqUserId: '66666',
      name: '小王',
      groupName: '测试群',
      comment: '进群吧',
      subType: 'invite',
    })
    expect(invite).toContain('收到入群邀请')
    expect(invite).toContain('申请人: 小王（66666）')

    const add = formatGroupRequestNotice({ qqGroupId: '30003', qqUserId: '66666', subType: 'add' })
    expect(add).toContain('收到加群申请')
    expect(add).toContain('申请人: 66666')
  })

  it('marks results with ✅ / ❌', () => {
    expect(ownerActionResultLine('approve')).toBe('✅ 已同意')
    expect(ownerActionResultLine('reject')).toBe('❌ 已拒绝')
    expect(ownerActionResultLine('ignore')).toContain('已忽略')
    expect(ownerActionResultLine('bind', '-100999')).toContain('-100999')
  })
})

describe('OwnerActionSessionStore', () => {
  it('keeps the subject + original text and expires after the TTL', () => {
    let now = 1_000
    const store = new OwnerActionSessionStore(1_000, 10, () => now)
    const session = store.create({ kind: 'friendRequest', qqUserId: '1', flag: 'f1' }, 'hello')
    expect(store.get(session.nonce)?.subject).toEqual({ kind: 'friendRequest', qqUserId: '1', flag: 'f1' })
    expect(store.get(session.nonce)?.text).toBe('hello')

    now = 2_000
    expect(store.get(session.nonce)).toBeUndefined()
  })

  it('evicts the oldest session past the cap', () => {
    const store = new OwnerActionSessionStore(60_000, 2)
    const a = store.create({ kind: 'friend', qqUserId: '1' }, 'a', 'n1')
    const b = store.create({ kind: 'friend', qqUserId: '2' }, 'b', 'n2')
    expect(store.size).toBe(2)

    store.create({ kind: 'friend', qqUserId: '3' }, 'c', 'n3')
    expect(store.get(a.nonce)).toBeUndefined()
    expect(store.get(b.nonce)).toBeDefined()
  })
})
