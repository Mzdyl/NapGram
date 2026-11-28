import { describe, expect, it, mock } from 'bun:test'
import { NapCatConverter } from '../NapCatConverter.js'

mock.module('@napgram/infra-kit', () => ({
  env: { DATA_DIR: '/tmp', CACHE_DIR: '/tmp/cache' },
  getLogger: mock(() => ({ debug: mock(), info: mock(), warn: mock() })),
  temp: { TEMP_PATH: '/tmp/napgram', file: mock(), createTempFile: mock() },
  hashing: { md5Hex: mock((s) => 'hashed-' + s) },
  qface: { 14: '/smile' },
}))

mock.module('@napgram/env-kit', () => ({
  env: { DATA_DIR: '/tmp', CACHE_DIR: '/tmp/cache' },
}))

mock.module('@napgram/logger-kit', () => ({
  getLogger: mock(() => ({ debug: mock(), info: mock(), warn: mock() })),
}))

describe('napCatConverter', () => {
  it('converts napcat segments and uses sender card', () => {
    const converter = new NapCatConverter()
    const longJson = 'x'.repeat(510)
    const napCatMsg = {
      message_id: 1,
      message_type: 'group',
      time: 123,
      group_id: 111,
      group_name: 'Group',
      raw_message: 'video,url=https://cdn.example.com/v.mp4&amp;token=1',
      sender: {
        user_id: 2,
        card: ' Card ',
        nickname: 'Nick',
        avatar: 'avatar',
      },
      message: [
        { type: 'text', data: { text: 'hi' } },
        { type: 'share', data: { url: 'https://share.example.com' } },
        { type: 'poke', data: { name: 'Bob' } },
        { type: 'markdown', data: { content: 'md' } },
        { type: 'image', data: { url: 'https://img.example.com', file: 'img', sub_type: '1' } },
        { type: 'video', data: { url: 'thumb', file: 'thumb' } },
        { type: 'record', data: { url: 'https://audio.example.com', file: 'audio' } },
        { type: 'flash', data: { url: 'https://flash.example.com', file: 'flash' } },
        { type: 'file', data: { url: 'https://file.example.com', file: '/tmp/file', file_id: '/fid', file_size: '7' } },
        { type: 'mface', data: { url: 'https://sticker.example.com' } },
        { type: 'at', data: { qq: '123', name: 'User' } },
        { type: 'face', data: { id: 14 } },
        { type: 'location', data: { lat: 1, lng: 2, title: 'T', address: 'A' } },
        { type: 'dice', data: { result: '6' } },
        { type: 'rps', data: { result: '2' } },
        { type: 'reply', data: { id: '99' } },
        { type: 'json', data: { data: longJson } },
        { type: 'forward', data: { id: 'resid' } },
        { type: 'unknown', data: {} },
      ],
    }

    const result = converter.fromNapCat(napCatMsg)

    expect(result.sender.name).toBe('Card')
    expect(result.chat).toEqual({ id: '111', type: 'group', name: 'Group' })
    expect(result.timestamp).toBe(123000)

    const types = result.content.map(item => item.type)
    expect(types).toEqual(expect.arrayContaining([
      'text',
      'image',
      'video',
      'audio',
      'file',
      'sticker',
      'at',
      'face',
      'location',
      'dice',
      'reply',
      'forward',
    ]))

    const video = result.content.find(item => item.type === 'video')
    expect(video?.data.url).toBe('https://cdn.example.com/v.mp4&token=1')

    const forward = result.content.find(item => item.type === 'forward')
    expect(forward).toEqual({
      type: 'forward',
      data: { id: 'resid', messages: [] },
    })

    const longText = result.content.find(item => item.type === 'text' && item.data.text.length === 500)
    expect(longText?.data.text.endsWith('...')).toBe(true)
  })

  it('falls back to sender nickname and private chat id', () => {
    const converter = new NapCatConverter()
    const napCatMsg = {
      message_id: 2,
      message_type: 'private',
      time: 5,
      user_id: 999,
      sender: {
        user_id: 999,
        card: '   ',
        nickname: 'Nick',
      },
      message: [],
    }

    const result = converter.fromNapCat(napCatMsg)

    expect(result.sender.name).toBe('Nick')
    expect(result.chat).toEqual({ id: '999', type: 'private', name: undefined })
  })

  it('handles empty text for truncation', () => {
    const converter = new NapCatConverter()
    // Mock access to private method via any
    const truncated = (converter as any).truncateText(null)
    expect(truncated).toBe('')
  })

  it('handles short text for truncation', () => {
    const converter = new NapCatConverter()
    const text = 'short'
    // length <= maxLength
    const truncated = (converter as any).truncateText(text, 100)
    expect(truncated).toBe('short')
  })

  it('handles JSON segment returning object', () => {
    const converter = new NapCatConverter()
    // Mock jsonCardConverter attached to instance
    const mockJsonConverter = {
      convertJsonCard: () => ({ type: 'json_card', data: {} }),
    };
    (converter as any).jsonCardConverter = mockJsonConverter

    const napCatMsg = {
      message_id: 3,
      time: 123,
      user_id: 1,
      message: [{ type: 'json', data: { data: '{}' } }],
    }
    const result = converter.fromNapCat(napCatMsg)
    // Should return the converted object directly (line 128)
    expect((result.content[0].type as string)).toBe('json_card')
  })

  // R13: 商城表情（mface）在 NapCat 入站里是 image 段 + emoji_package_id，没有 sub_type
  //（Q2TG 判据 'emoji_package_id' in elem）。旧判据只看 sub_type>0，商城表情会被当普通动图。
  describe('market emoji (mface) sticker detection', () => {
    const convert = (data: Record<string, any>) => {
      const converter = new NapCatConverter()
      const result = converter.fromNapCat({
        message_id: 9,
        message_type: 'group',
        time: 1,
        group_id: 1,
        sender: { user_id: 1, nickname: 'N' },
        message: [{ type: 'image', data }],
      } as any)
      return result.content[0].data
    }

    it('marks image with emoji_package_id as sticker (no sub_type)', () => {
      const data = convert({
        url: 'https://multimedia.nt.qq.com.cn/raw300.gif',
        file: 'raw300.gif',
        emoji_package_id: 100001,
        emoji_id: 'abc',
        summary: '[动画表情]',
      })
      expect(data.isSticker).toBe(true)
    })

    it('marks image with emoji_package_id only (no summary) as sticker', () => {
      const data = convert({
        url: 'https://multimedia.nt.qq.com.cn/raw300.gif',
        file: 'raw300.gif',
        emoji_package_id: 100001,
      })
      expect(data.isSticker).toBe(true)
    })

    it('marks image whose summary says 动画表情 as sticker', () => {
      const data = convert({
        url: 'https://gchat.qpic.cn/gchatpic_new/a.gif',
        file: 'a.gif',
        summary: '动画表情',
      })
      expect(data.isSticker).toBe(true)
    })

    it('keeps plain gif as non-sticker', () => {
      const data = convert({
        url: 'https://gchat.qpic.cn/gchatpic_new/plain.gif',
        file: 'plain.gif',
        sub_type: 0,
        summary: '[图片]',
      })
      expect(data.isSticker).toBe(false)
    })

    it('still treats sub_type>0 as sticker', () => {
      const data = convert({ url: 'https://gchat.qpic.cn/gchatpic_new/x.gif', file: 'x.gif', sub_type: '1' })
      expect(data.isSticker).toBe(true)
    })
  })

  it('handles segment converter returning array', () => {
    const converter = new NapCatConverter()
    // Mock textConverter to return array
    const mockTextConverter = {
      convertText: () => [{ type: 'text', data: { text: 'a' } }, { type: 'text', data: { text: 'b' } }],
    };
    (converter as any).textConverter = mockTextConverter

    const napCatMsg = {
      message_id: 4,
      time: 123,
      user_id: 1,
      message: [{ type: 'text', data: { text: 'split' } }],
    }
    const result = converter.fromNapCat(napCatMsg)
    // Should flatten the array (line 30)
    expect(result.content).toHaveLength(2)
    expect(result.content[0].data.text).toBe('a')
    expect(result.content[1].data.text).toBe('b')
  })

  // NapCat 的 at 段 qq='all' 不是真实 UIN（name 永远 undefined），
  // 原样透传会让渲染层输出 `@all`；Q2TG 显示 `@全体成员`。
  describe('at-all (全体成员)', () => {
    const convert = (data: Record<string, any>) => {
      const converter = new NapCatConverter()
      const result = converter.fromNapCat({
        message_id: 10,
        message_type: 'group',
        time: 1,
        group_id: 1,
        sender: { user_id: 1, nickname: 'N' },
        message: [{ type: 'at', data }],
      } as any)
      return result.content[0]
    }

    it('marks qq=all as 全体成员 instead of leaking `all`', () => {
      const content = convert({ qq: 'all', name: undefined })
      expect(content.type).toBe('at')
      expect(content.data).toMatchObject({ userId: 'all', userName: '全体成员', isAll: true })
    })

    it('treats legacy qq=-1 as 全体成员 too', () => {
      expect(convert({ qq: -1 }).data).toMatchObject({ userId: 'all', userName: '全体成员' })
    })

    it('keeps a normal mention untouched', () => {
      expect(convert({ qq: '12345', name: 'Alice' }).data).toMatchObject({ userId: '12345', userName: 'Alice' })
      expect(convert({ qq: '12345' }).data).toMatchObject({ userId: '12345', userName: '' })
    })
  })

  // 未知段以前 return null 静默消失；只有这一段时整条消息变空。
  describe('unsupported segment placeholder', () => {
    const convert = (segments: any[]) => {
      const converter = new NapCatConverter()
      return converter.fromNapCat({
        message_id: 11,
        message_type: 'group',
        time: 1,
        group_id: 1,
        sender: { user_id: 1, nickname: 'N' },
        message: segments,
      } as any).content
    }

    it('keeps a message whose only segment is an xml card', () => {
      const content = convert([{ type: 'xml', data: { data: '<msg><title>群公告</title></msg>' } }])
      expect(content).toHaveLength(1)
      expect(content[0].type).toBe('text')
      expect(content[0].data.text).toBe('[不支持的消息类型: xml] 群公告')
    })

    it('renders a bare placeholder when no title can be parsed', () => {
      for (const type of ['miniapp', 'contact', 'music', 'node', 'something-new']) {
        const content = convert([{ type, data: {} }])
        expect(content).toHaveLength(1)
        expect(content[0].data.text).toBe(`[不支持的消息类型: ${type}]`)
      }
    })

    it('unwraps CDATA and entities in the xml title', () => {
      const content = convert([{
        type: 'xml',
        data: { data: '<msg brief="[卡片]"><item><title><![CDATA[投票 &amp; 报名]]></title></item></msg>' },
      }])
      expect(content[0].data.text).toBe('[不支持的消息类型: xml] 投票 & 报名')
    })

    it('prefers data.title when the card carries one', () => {
      const content = convert([{ type: 'miniapp', data: { title: ' 小程序卡片 ' } }])
      expect(content[0].data.text).toBe('[不支持的消息类型: miniapp] 小程序卡片')
    })

    it('keeps sibling text segments intact and does not mark it as a skipped placeholder', () => {
      const content = convert([
        { type: 'text', data: { text: 'hi' } },
        { type: 'xml', data: { data: '<msg><title>T</title></msg>' } },
      ])
      expect(content).toHaveLength(2)
      expect(content[0].data.text).toBe('hi')
      expect(content[1].data.placeholder).toBeUndefined()
    })
  })
})
