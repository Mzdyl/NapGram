import { describe, expect, it, mock } from 'bun:test'

// 名称表只剩 0 号，模拟「NapCat 上报了一个我们名称表里没有的 id」。
// 以前这里直接 `return '[QQ表情349]'`，链接一起没了；现在名字可以缺席，链接不能丢。
mock.module('../../../../../../domain/constants/qface.js', () => ({
  default: { 0: '/惊讶' },
}))

const { renderContent } = await import('../render.js')

describe('renderQQFace 名字缺失时的降级', () => {
  it('名字查不到但频道有贴纸帖时，保留链接', () => {
    expect(renderContent({ type: 'face', data: { id: 349 } } as any))
      .toBe('[QQ表情349] https://t.me/qq_face/266')
  })

  it('既没名字也没映射时只留方括号占位', () => {
    expect(renderContent({ type: 'face', data: { id: 5000 } } as any)).toBe('[QQ表情5000]')
    expect(renderContent({ type: 'face', data: {} } as any)).toBe('[表情]')
  })
})
