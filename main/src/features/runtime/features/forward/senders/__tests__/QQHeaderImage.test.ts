import { describe, expect, it, mock } from 'bun:test'
import { fetchAvatarBuffer, fetchQQAvatarBuffer, QQHeaderImage, qqAvatarUrl, qqHeaderColor } from '../QQHeaderImage.js'

mock.module('../../../../capabilities/logging.js', () => ({
  getLogger: () => ({
    debug: mock(),
    info: mock(),
    warn: mock(),
    error: mock(),
    trace: mock(),
  }),
}))

/** 只实现 QQHeaderImage 用到的那几个 canvas API，用来验证绘制/缓存逻辑本身。 */
function makeFakeCanvas() {
  const ctx: any = {
    save: mock(),
    restore: mock(),
    beginPath: mock(),
    closePath: mock(),
    arc: mock(),
    clip: mock(),
    drawImage: mock(),
    fillText: mock(),
    measureText: mock((text: string) => ({ width: String(text).length * 22 })),
    font: '',
    fillStyle: '',
  }
  const png = new Uint8Array([0x89, 0x50, 0x4E, 0x47])
  const canvas: any = {
    context: ctx,
    getContext: mock(() => ctx),
    encode: mock(async () => png),
  }
  const mod: any = {
    createCanvas: mock(() => canvas),
    loadImage: mock(async () => ({ width: 320, height: 240 })),
    GlobalFonts: {
      families: [{ family: 'WenQuanYi Zen Hei', styles: [] }],
      registerFromPath: mock(),
    },
  }
  return { mod, canvas, ctx, png }
}

function makeAvatar() {
  return new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4])
}

describe('qqHeaderImage', () => {
  it('renders a 450x150 png with the palette color from the uin', async () => {
    const { mod, canvas, ctx, png } = makeFakeCanvas()
    const renderer = new QQHeaderImage(async () => mod)

    const out = await renderer.render({
      name: 'TgUser',
      uin: '123456789',
      avatar: makeAvatar(),
    })

    expect(out).toBe(png)
    expect(mod.createCanvas).toHaveBeenCalledWith(450, 150)
    expect(mod.loadImage).toHaveBeenCalledTimes(1)
    expect(ctx.fillText.mock.calls[0][0]).toBe('TgUser')
    expect(ctx.fillStyle).toBe(qqHeaderColor('123456789'))
    expect(canvas.encode).toHaveBeenCalledWith('png')
  })

  it('caches the png per sender so repeated images are not redrawn', async () => {
    const { mod } = makeFakeCanvas()
    const avatarProvider = mock(async () => makeAvatar())
    const renderer = new QQHeaderImage(async () => mod)

    const first = await renderer.render({ name: 'TgUser', uin: '100', avatarProvider })
    const second = await renderer.render({ name: 'TgUser', uin: '100', avatarProvider })

    expect(second).toBe(first)
    expect(renderer.cacheSize).toBe(1)
    expect(mod.createCanvas).toHaveBeenCalledTimes(1)
    expect(avatarProvider).toHaveBeenCalledTimes(1)
  })

  it('falls back to undefined when canvas cannot be loaded', async () => {
    const renderer = new QQHeaderImage(async () => undefined)

    const out = await renderer.render({ name: 'TgUser', uin: '100', avatar: makeAvatar() })

    expect(out).toBeUndefined()
  })

  it('falls back to undefined when the sender avatar is unavailable', async () => {
    const { mod } = makeFakeCanvas()
    const renderer = new QQHeaderImage(async () => mod)

    const out = await renderer.render({ name: 'TgUser', uin: '100', avatarProvider: async () => undefined })

    expect(out).toBeUndefined()
    expect(mod.createCanvas).not.toHaveBeenCalled()
  })

  it('treats an empty name as nothing to draw', async () => {
    const { mod } = makeFakeCanvas()
    const renderer = new QQHeaderImage(async () => mod)

    await expect(renderer.render({ name: '   ', uin: '100', avatar: makeAvatar() })).resolves.toBeUndefined()
  })

  it('keeps the seven-color palette stable for numeric and non-numeric ids', () => {
    expect(qqHeaderColor(0)).toBe('#FC5C51')
    expect(qqHeaderColor(1)).toBe('#FA790F')
    expect(qqHeaderColor(7)).toBe('#FC5C51')
    expect(qqHeaderColor('tg:user-a')).toBe(qqHeaderColor('tg:user-a'))
  })

  it('builds the qlogo avatar url', () => {
    expect(qqAvatarUrl(10001)).toBe('https://q.qlogo.cn/g?b=qq&nk=10001&s=640')
  })

  it('never throws when the avatar download fails', async () => {
    const original = globalThis.fetch
    const fetchMock = mock(async () => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }))
    globalThis.fetch = fetchMock as any
    try {
      await expect(fetchQQAvatarBuffer(10001)).resolves.toEqual(new Uint8Array([1, 2, 3]))
      expect(fetchMock.mock.calls[0][0]).toBe('https://q.qlogo.cn/g?b=qq&nk=10001&s=640')

      globalThis.fetch = mock(async () => ({ ok: false, status: 404 })) as any
      await expect(fetchAvatarBuffer('https://example.invalid/a.png')).resolves.toBeUndefined()
    }
    finally {
      globalThis.fetch = original
    }
  })
})
