import { describe, expect, it, mock } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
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

/**
 * fixture 只在 `src/` 下有一份（真实 NapCat 报文，别复制第二份）。
 * `bun test` / `tsc` 会把测试一并编译到 `dist/`，那里没有 fixtures 目录，
 * 所以向上找到包根再回到 `src/converters/__tests__/fixtures`。
 */
const FIXTURE_DIR = (() => {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 6; depth++) {
    if (existsSync(join(dir, 'package.json'))) {
      return join(dir, 'src', 'converters', '__tests__', 'fixtures')
    }
    dir = dirname(dir)
  }
  return join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
})()

/** 读一份真实 NapCat 报文 */
const loadFixture = (name: string) =>
  JSON.parse(readFileSync(join(FIXTURE_DIR, name), 'utf8'))

/** 报文 → content 段数组 */
const contentOfFixture = (name: string) => {
  const converter = new NapCatConverter()
  return converter.fromNapCat(loadFixture(name)).content
}

/** 报文 → 最后发到 TG 的那行文本（并保证它确实是文本段、确实非空） */
const fixtureTextOf = (name: string) => {
  const content = contentOfFixture(name)
  expect(content.length).toBeGreaterThan(0)
  expect(content[0].type).toBe('text')
  return String(content[0].data.text)
}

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
        { type: 'video', data: { url: 'https://cdn.example.com/v.mp4&token=1', file: 'video_code.mp4', qq_file_code: 'video_code.mp4', qq_local_path: '/app/.config/QQ/v.mp4' } },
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
    expect(video?.data.file).toBe('video_code.mp4')
    expect(video?.data.qq_file_code).toBe('video_code.mp4')
    expect(video?.data.qq_local_path).toBe('/app/.config/QQ/v.mp4')

    const forward = result.content.find(item => item.type === 'forward')
    expect(forward).toEqual({
      type: 'forward',
      data: { id: 'resid', messages: [] },
    })

    const longText = result.content.find(item => item.type === 'text' && item.data.text.endsWith('...'))
    expect(longText?.data.text.startsWith('[卡片消息] ')).toBe(true)
    expect(longText!.data.text.length).toBeGreaterThan(500)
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
      // 小程序卡片才走 `jsonCardConverter`（返回对象/数组的那条分支）
      message: [{ type: 'json', data: { data: '{"app":"com.tencent.miniapp_01","prompt":"[QQ小程序]哔哩哔哩"}' } }],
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
      expect(content[0].data.text).toBe('[卡片消息] 群公告')
    })

    it('renders a bare placeholder when no title can be parsed', () => {
      for (const type of ['contact', 'music', 'node', 'something-new']) {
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
      expect(content[0].data.text).toBe('[卡片消息] 投票 & 报名')
    })

    it('prefers data.title when the card carries one', () => {
      const content = convert([{ type: 'miniapp', data: { title: ' 小程序卡片 ' } }])
      expect(content[0].data.text).toBe('[QQ小程序] 小程序卡片')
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

  // 用户的实测现象：「收到红包消息，会没有提醒发一个空消息」。
  //
  // 红包/转账在 NapCat 里不是文本段，而是 `<msg serviceID="…">` 的 xml 卡片
  // （小程序红包是 `com.tencent.miniapp_01` 的 json 卡片）。这些段常常是整条消息里
  // **唯一**的一段：解析不出标题时若产出空文本，发送侧会当成空正文整条丢掉，
  // 用户那边就只剩一个没有任何内容的气泡。所以这里锁死「永远非空 + 可读」。
  describe('cash cards (红包 / 转账 / 小程序)', () => {
    const textOf = fixtureTextOf

    it('renders a typical group red packet xml as `[红包] …`', () => {
      // 真实报文：brief="[QQ红包]恭喜发财，大吉大利"，<title> 是同一句话
      const text = textOf('redpacket-xml.json')
      expect(text).toBe('[红包] 恭喜发财，大吉大利')
    })

    it('renders a transfer xml as `[转账] …` (before the 红包 keyword)', () => {
      // QQ 钱包的转账卡片 brief 同样以 `[QQ红包]` 开头，不能因此被叫成红包
      const text = textOf('transfer-xml.json')
      expect(text).toBe('[转账] 转账 ￥90')
    })

    it('renders a red packet json card as `[红包] …`', () => {
      const text = textOf('redpacket-json.json')
      expect(text).toBe('[红包] 恭喜发财，大吉大利')
    })

    it('renders a miniapp json card as `[QQ小程序] …` with title / desc / link', () => {
      const text = textOf('miniapp-json.json')
      expect(text.startsWith('[QQ小程序] 哔哩哔哩')).toBe(true)
      expect(text).toContain('看视频，追番剧')
      expect(text).toContain('https://m.q.qq.com/a/s/abcdef')
    })

    it('falls back to the brief when <title> is empty', () => {
      // 结构异常的红包卡：`<title size="30" color="#000000"></title>`（空标题）
      const text = textOf('redpacket-xml-empty-title.json')
      expect(text).toBe('[红包] 恭喜发财')
    })

    it('still yields a readable placeholder for a truncated / empty xml payload', () => {
      for (const name of ['broken-xml.json', 'broken-xml-no-payload.json']) {
        const text = textOf(name)
        expect(text.trim().length).toBeGreaterThan(0)
        expect(text.startsWith('[')).toBe(true)
      }
      // 截断的 xml 里连红包关键词都没有 → 只能落 `[卡片消息]`
      expect(textOf('broken-xml.json').startsWith('[卡片消息]')).toBe(true)
      expect(textOf('broken-xml-no-payload.json')).toBe('[卡片消息]')
    })

    it('never produces an empty text segment for any card shape', () => {
      const shapes = [
        { type: 'xml', data: { data: '' } },
        { type: 'xml', data: {} },
        { type: 'xml' },
        { type: 'json', data: { data: '' } },
        { type: 'json', data: {} },
        { type: 'json' },
        { type: 'json', data: { data: 'not json at all' } },
        { type: 'miniapp', data: {} },
        { type: 'redbag', data: {} },
      ]
      for (const segment of shapes) {
        const converter = new NapCatConverter()
        const content = converter.fromNapCat({
          message_id: 12,
          message_type: 'group',
          time: 1,
          group_id: 1,
          sender: { user_id: 1, nickname: 'N' },
          message: [segment],
        } as any).content
        expect(content.length).toBe(1)
        expect(content[0].type).toBe('text')
        const text = String(content[0].data.text ?? '')
        expect(text.trim().length).toBeGreaterThan(0)
      }
    })

    it('uses the QQ wallet serviceID when title / brief / keywords are all missing', () => {
      // `serviceID=146` 是 QQ 钱包卡片（红包与转账共用），没有标题时也能定到 `[红包]`
      const converter = new NapCatConverter()
      const content = converter.fromNapCat({
        message_id: 14,
        message_type: 'group',
        time: 1,
        group_id: 1,
        sender: { user_id: 1, nickname: 'N' },
        message: [{ type: 'xml', data: { data: '<msg serviceID="146" url="https://h5.qianbao.qq.com/" />' } }],
      } as any).content

      expect(content[0].data.text).toBe('[红包]')
    })

    it('truncates a long card title at 40 characters', () => {
      const longTitle = '恭喜发财'.repeat(20)
      const converter = new NapCatConverter()
      const content = converter.fromNapCat({
        message_id: 13,
        message_type: 'group',
        time: 1,
        group_id: 1,
        sender: { user_id: 1, nickname: 'N' },
        message: [{ type: 'xml', data: { data: `<msg><title>${longTitle}</title></msg>` } }],
      } as any).content
      const text = String(content[0].data.text)
      expect(text.startsWith('[卡片消息] ')).toBe(true)
      // 40 字上限（37 字 + `...`）
      expect(text.slice('[卡片消息] '.length)).toHaveLength(40)
      expect(text.endsWith('...')).toBe(true)
    })
  })

  // 有的桥接 / 老 OneBot 实现把 `message` 直接给成 CQ 码**字符串**。
  // 旧实现 `for (const segment of napCatMsg.message)` 会逐字符迭代：每个字都进
  // default 分支产出一条 `[不支持的消息类型: 未知]` —— 一条消息炸成几十条垃圾。
  describe('CQ-code string message', () => {
    const convert = (message: unknown) => {
      const converter = new NapCatConverter()
      return converter.fromNapCat({
        message_id: 21,
        message_type: 'group',
        time: 1,
        group_id: 1,
        sender: { user_id: 1, nickname: 'N' },
        message,
      } as any).content
    }

    it('renders a CQ string as exactly one readable text segment', () => {
      const content = convert('你好[CQ:image,file=a.jpg,url=https://x/a.jpg]世界[CQ:at,qq=all][CQ:face,id=14]')

      expect(content).toHaveLength(1)
      expect(content[0].type).toBe('text')
      expect(content[0].data.text).toBe('你好[图片]世界@全体成员[表情]')
    })

    it('never iterates the string per character (no placeholder explosion)', () => {
      const content = convert('早上好[CQ:image,file=b.jpg]')

      expect(content).toHaveLength(1)
      expect(content.filter(item => String(item.data?.text ?? '').includes('不支持的消息类型'))).toHaveLength(0)
    })

    it('keeps an unknown CQ segment readable without exploding', () => {
      const content = convert('看这个[CQ:new_thing,id=1]')

      expect(content).toHaveLength(1)
      expect(content[0].data.text).toBe('看这个[不支持的消息类型: new_thing]')
    })

    it('decodes CQ escapes and @mentions inside the string', () => {
      const content = convert('[CQ:at,qq=12345][CQ:face,id=14]a&#44;b')

      expect(content).toHaveLength(1)
      expect(content[0].data.text).toBe('@12345[表情]a,b')
    })

    it('an all-CQ string still yields one non-empty text', () => {
      const content = convert('[CQ:image,file=c.jpg][CQ:file,file=d.zip]')

      expect(content).toHaveLength(1)
      expect(String(content[0].data.text)).toBe('[图片][文件]')
    })

    it('array messages keep the old behaviour (regression guard)', () => {
      const content = convert([
        { type: 'text', data: { text: 'hi' } },
        { type: 'text', data: { text: 'there' } },
      ])

      expect(content).toHaveLength(2)
      expect(content.map(item => item.data.text)).toEqual(['hi', 'there'])
    })

    it('an empty array still yields one visible placeholder (never an empty bubble)', () => {
      // 无 raw 元数据的空数组应给出中性可见占位，既不产空壳也不再把文件回执等灰条误标成 [红包]
      expect(convert([])).toHaveLength(1)
      expect(String(convert([])[0].data.text)).toContain('[消息]')
      expect(String(convert([])[0].data.text)).not.toContain('[红包]')
      // 非数组的畸形输入（空白 CQ 串 / undefined）不在这里瞎猜，交给转发层兜底
      expect(convert('   ')).toHaveLength(0)
      expect(convert(undefined)).toHaveLength(0)
    })
  })

  // 真实报文（2026-11-29 真机，群 1018676581，`message_id` 533998329 / 418192458）：
  // QQ 红包到 NapCat 只剩一行 `[未实现 (ElementType = 9)]`（`ElementType.WALLET`），
  // OneBot 层推给我们的 `message` 是 `[]`、`raw_message` 是 `""`，金额 / 祝福语全丢。
  // `get_msg` 与 `get_group_msg_history` 对同一个 id 回的是完全一样的空结构 ——
  // 桥接侧补不回来，但**绝不能**把空 content 交给发送层（那边会发成一张空卡片）。
  describe('wallet element dropped by NapCat (message: [])', () => {
    it('renders one readable `[红包]` placeholder instead of empty content', () => {
      const text = fixtureTextOf('redpacket-wallet-dropped.json')

      expect(text.startsWith('[红包]')).toBe(true)
      // 金额不可见这件事必须说出来，否则用户会以为桥接把金额吞了
      expect(text).toContain('金额不可见')
    })

    it('keeps sender / chat / timestamp intact so the message is still attributable', () => {
      const converter = new NapCatConverter()
      const result = converter.fromNapCat(loadFixture('redpacket-wallet-dropped.json'))

      expect(result.id).toBe('533998329')
      expect(result.sender).toEqual({ id: '1020864007', name: '若木', avatar: undefined })
      expect(result.chat).toEqual({ id: '1018676581', type: 'group', name: undefined })
      expect(result.timestamp).toBe(1795930243000)
    })

    it('does not invent a red packet for malformed inputs (blank string)', () => {
      // 只有**显式空数组**才等于「有消息、元素被丢掉」；畸形输入留给转发层兜底
      const converter = new NapCatConverter()
      const blank = converter.fromNapCat({
        message_id: 22,
        message_type: 'group',
        time: 1,
        group_id: 1,
        sender: { user_id: 1, nickname: 'N' },
        message: '   ',
      } as any)
      expect(blank.content).toHaveLength(0)
    })
  })

  // 真实事故：一条 B 站内容分享卡片（`《绝区零》挽昼EP | Triple Threat`）被标成 `[红包]`。
  //
  // 根因是 `appid=1109937557` 被硬编码成红包 —— 但真实报文里这个 appid 是**哔哩哔哩**
  // （`meta.detail_1.title = '哔哩哔哩'`，落地页 `qqdocurl = bili2233.cn/…`）。
  // 分类靠强特征（文案 / 落地域名），appid 和 serviceID 只能做弱特征。
  describe('card classification (分享 / 音乐 / 小程序 / 未知卡片)', () => {
    /** 真实报文里的落地页（NapCat 原样给出，我们原样发出去，不做 URL encode） */
    const BILIBILI_SHARE_URL = 'https://bili2233.cn/oeL9HMS?share_medium=android&share_source=qq&bbid=XU84B0984E3183AF24265E24FBDB61027CB0F&ts=1795926188151'

    it('renders the B站 content-share card as `[分享]` + link, never `[红包]`', () => {
      const text = fixtureTextOf('share-bilibili-json.json')

      expect(text).toBe(`[分享] 《绝区零》挽昼EP | Triple Threat\n${BILIBILI_SHARE_URL}`)
      expect(text).not.toContain('红包')
      // 链接单独一行，且原样保留（长查询串也不截断）
      expect(text.split('\n')).toHaveLength(2)
    })

    it('keeps `appid=1109937557` from becoming a red packet on its own', () => {
      // 同一条 appid，去掉 B 站落地域名和分享文案 → 只能当小程序，不能当红包
      const converter = new NapCatConverter()
      const text = String(converter.fromNapCat({
        message_id: 31,
        message_type: 'group',
        time: 1,
        group_id: 1,
        sender: { user_id: 1, nickname: 'N' },
        message: [{
          type: 'json',
          data: { data: JSON.stringify({ app: 'com.tencent.miniapp_01', prompt: '[QQ小程序]某个小程序', meta: { detail_1: { appid: '1109937557', title: '某个小程序' } } }) },
        }],
      } as any).content[0].data.text)

      expect(text.startsWith('[QQ小程序]')).toBe(true)
      expect(text).not.toContain('红包')
    })

    it('renders a QQ音乐 share as `[QQ音乐]` + link', () => {
      const text = fixtureTextOf('music-qqmusic-json.json')

      expect(text).toBe('[QQ音乐] 周杰伦 - 晴天\nhttps://y.qq.com/n/ryqq/songDetail/0039MnYb0qxYhV')
    })

    it('renders an unknown card as `[卡片消息]` + link', () => {
      const text = fixtureTextOf('unknown-card-xml.json')

      expect(text).toBe('[卡片消息] 周末团建去哪\nhttps://docs.qq.com/form/page/DQWxZkdR')
    })

    it('renders a miniapp json card as `[QQ小程序]` (rich render keeps its own link line)', () => {
      const text = fixtureTextOf('miniapp-json.json')

      expect(text.startsWith('[QQ小程序] 哔哩哔哩')).toBe(true)
      expect(text).toContain('https://m.q.qq.com/a/s/abcdef')
      expect(text).not.toContain('红包')
    })

    it('never attaches a link to 红包 / 转账 (mqqapi and wallet pages do not open in TG)', () => {
      for (const name of ['redpacket-xml.json', 'redpacket-xml-empty-title.json', 'redpacket-json.json', 'transfer-xml.json']) {
        const text = fixtureTextOf(name)
        expect(text).not.toContain('http')
        expect(text).not.toContain('\n')
      }
    })

    it('keeps a single line when the card carries no usable url', () => {
      const converter = new NapCatConverter()
      const text = String(converter.fromNapCat({
        message_id: 32,
        message_type: 'group',
        time: 1,
        group_id: 1,
        sender: { user_id: 1, nickname: 'N' },
        message: [{ type: 'xml', data: { data: '<msg><title>群公告</title></msg>' } }],
      } as any).content[0].data.text)

      expect(text).toBe('[卡片消息] 群公告')
    })

    it('drops non-http(s) jump links (mqqapi://)', () => {
      const converter = new NapCatConverter()
      const text = String(converter.fromNapCat({
        message_id: 33,
        message_type: 'group',
        time: 1,
        group_id: 1,
        sender: { user_id: 1, nickname: 'N' },
        message: [{ type: 'xml', data: { data: '<msg url="mqqapi://card/show?card_type=5"><title>名片</title></msg>' } }],
      } as any).content[0].data.text)

      expect(text).toBe('[卡片消息] 名片')
    })

    it('shortens only links longer than 200 chars (keeps scheme://host/path)', () => {
      const longUrl = `https://b23.tv/av123456?${'x'.repeat(240)}`
      const converter = new NapCatConverter()
      const text = String(converter.fromNapCat({
        message_id: 34,
        message_type: 'group',
        time: 1,
        group_id: 1,
        sender: { user_id: 1, nickname: 'N' },
        message: [{
          type: 'json',
          data: { data: JSON.stringify({ app: 'com.tencent.miniapp_01', prompt: '[QQ小程序]某个视频', meta: { detail_1: { title: '某个视频', qqdocurl: longUrl } } }) },
        }],
      } as any).content[0].data.text)

      expect(text).toBe('[分享] 某个视频\nhttps://b23.tv/av123456')
    })
  })

  // 卡片判据的「真值来源」：**结构证据优先于自由文本**。
  //
  // 两处同族硬伤（research/reports/cmp-cards.md §6-1 / §6-2 / §6-3）：
  //   1. 裸「红包」二字算强证据 → 一条腾讯文档卡 `[红包] 春节红包统计` 被标成红包；
  //   2. `com.tencent.structmsg` 被归进 miniapp → 公众号文章 / 视频号 / 资讯卡全变 `[QQ小程序]`。
  describe('card taxonomy: 结构证据优先', () => {
    /** 单段消息 → content 段数组 */
    const convertSegment = (segment: any) => {
      const converter = new NapCatConverter()
      return converter.fromNapCat({
        message_id: 41,
        message_type: 'group',
        time: 1,
        group_id: 1,
        sender: { user_id: 1, nickname: 'N' },
        message: [segment],
      } as any).content
    }
    const textOfSegment = (segment: any) => String(convertSegment(segment)[0].data.text)

    it('红包只认结构证据：标题里带「红包」的腾讯文档卡落回 [卡片消息]', () => {
      // 真实报文：`brief="[文件] 春节红包统计.xlsx"`（腾讯文档表格），与红包毫无关系
      expect(fixtureTextOf('card-doc-share-redpacket-word.json'))
        .toBe('[卡片消息] 春节红包统计\nhttps://docs.qq.com/sheet/ABC')
    })

    it('裸「红包」二字单独出现不算红包（缺钱包结构）', () => {
      const text = textOfSegment({
        type: 'xml',
        data: { data: '<msg serviceID="35" brief="[红包] 某活动" url="https://example.com/a"><title>某活动</title></msg>' },
      })

      expect(text).toBe('[卡片消息] 某活动\nhttps://example.com/a')
    })

    it('红包 json 卡靠 mqqapi://redbag 这条结构证据立住', () => {
      // 整份报文只有 `url:"mqqapi://redbag/open?…"` 一处结构线索，漏了它红包就掉档
      expect(fixtureTextOf('redpacket-json.json')).toBe('[红包] 恭喜发财，大吉大利')
    })

    it('结构证据齐备时「恭喜发财」这类软证据才升档', () => {
      const text = textOfSegment({
        type: 'xml',
        data: { data: '<msg serviceID="146" url="https://h5.qianbao.qq.com/index.html"><title>恭喜发财，大吉大利</title></msg>' },
      })

      expect(text).toBe('[红包] 恭喜发财，大吉大利')
    })

    it('structmsg（公众号文章）归 [分享]，不是 [QQ小程序]', () => {
      expect(fixtureTextOf('card-structmsg-article.json'))
        .toBe('[分享] 一篇文章的标题\nhttps://mp.weixin.qq.com/s/AbCdEf')
    })

    it('structmsg（视频号）同样归 [分享]', () => {
      expect(fixtureTextOf('card-structmsg-channels.json'))
        .toBe('[分享] 一个视频号视频\nhttps://channels.weixin.qq.com/x')
    })

    it('miniapp 只认 com.tencent.miniapp（structmsg 不再混进来）', () => {
      const text = textOfSegment({
        type: 'json',
        data: { data: JSON.stringify({ app: 'com.tencent.structmsg', prompt: '[分享]资讯', meta: { news: { title: '资讯', jumpUrl: 'https://example.com/news/1' } } }) },
      })

      expect(text.startsWith('[分享]')).toBe(true)
      expect(text).not.toContain('小程序')
    })

    it('群公告输出「标题\\n\\n正文」（base64 解码，正文不再被吃掉）', () => {
      // 探针 C：`meta.mannounce.title/text` 是 base64，Q2TG 也是这么解的
      expect(fixtureTextOf('card-mannounce.json')).toBe('群公告\n\n今晚八点发红包，记得来')
    })

    it('合并转发卡出真转发段（resid 就是 get_forward_msg 的 ResID）', () => {
      const content = contentOfFixture('card-multimsg.json')

      expect(content).toHaveLength(1)
      expect(content[0]).toEqual({ type: 'forward', data: { id: 'RESID_ABC==', messages: [] } })
    })

    it('定位卡出 location 段（地址 + 经纬度）', () => {
      const content = contentOfFixture('card-map.json')

      expect(content).toHaveLength(1)
      expect(content[0].type).toBe('location')
      expect(content[0].data).toEqual({
        latitude: 39.983424,
        longitude: 116.322987,
        title: '中关村',
        address: '北京市海淀区中关村大街1号',
      })
    })

    it('没有地址只有坐标的定位卡照样出 location 段', () => {
      const content = convertSegment({
        type: 'json',
        data: { data: JSON.stringify({ app: 'com.tencent.map', meta: { 'Location.Search': { lat: '31.2', lng: '121.4' } } }) },
      })

      expect(content[0].type).toBe('location')
      expect(content[0].data).toMatchObject({ latitude: 31.2, longitude: 121.4 })
    })

    it('包名不进正文：结构解析成功但没标题的卡片只留 [卡片消息]', () => {
      const text = textOfSegment({
        type: 'json',
        data: { data: JSON.stringify({ app: 'com.tencent.some_card', ver: '0.0.0.1', desc: '' }) },
      })

      expect(text).toBe('[卡片消息]')
      expect(text).not.toContain('com.tencent')
    })

    it('合并转发卡缺 resid 时也不把包名当标题', () => {
      const text = textOfSegment({
        type: 'json',
        data: { data: JSON.stringify({ app: 'com.tencent.multimsg', prompt: '[聊天记录]', meta: { detail: {} } }) },
      })

      expect(text).toBe('[转发消息]')
    })
  })
})

/**
 * 群接龙：QQ 把接龙压成「一条 json 卡片 + 一句腾讯占位提示」。
 * 关键行为：**那句提示词绝不出现在输出里**，参与人有就列、没有就只剩 `[接龙] 标题`。
 */
describe('群接龙 (chain message)', () => {
  const CHAIN_HINT = '[该接龙表情不支持查看，请使用QQ最新版本]'

  const buildChainMessage = (segments: any[], extra: Record<string, any> = {}) => ({
    message_id: 9001,
    message_type: 'group',
    time: 1,
    group_id: 887766,
    sender: { user_id: 1, nickname: 'N' },
    message: segments,
    ...extra,
  })

  const textOfMessage = (segments: any[], extra: Record<string, any> = {}) => {
    const content = new NapCatConverter().fromNapCat(buildChainMessage(segments, extra) as any).content
    expect(content.length).toBe(1)
    expect(content[0].type).toBe('text')
    return String(content[0].data.text)
  }

  const chainCard = (payload: Record<string, any>) => ({
    type: 'json',
    data: { data: JSON.stringify(payload) },
  })

  it('腾讯提示词不进正文：只剩一句提示时输出 `[接龙]`', () => {
    const text = textOfMessage([{ type: 'text', data: { text: CHAIN_HINT } }])

    expect(text).toBe('[接龙]')
    expect(text).not.toContain('该接龙表情不支持查看')
    expect(text).not.toContain('QQ最新版本')
  })

  it('从文本里解析 `1. 张三` 编号行，主题取首行', () => {
    const text = textOfMessage([{
      type: 'text',
      data: { text: `#接龙 周五团建报名\n1. 张三\n2. 李四\n3. 王五\n${CHAIN_HINT}` },
    }])

    expect(text).toBe('[接龙] 周五团建报名\n1. 张三\n2. 李四\n3. 王五\n共 3 人')
  })

  it('卡片原文里带参与人数组时走结构化提取（nick/name/uin 都认）', () => {
    const text = textOfMessage([
      chainCard({
        app: 'com.tencent.chained',
        prompt: '[群接龙] 周末羽毛球',
        meta: {
          detail_1: { title: '周末羽毛球', desc: '群接龙' },
          chained: { users: [{ nick: '张三' }, { name: '李四' }, { uin: 10086 }] },
        },
      }),
      { type: 'text', data: { text: CHAIN_HINT } },
    ])

    expect(text).toBe('[接龙] 周末羽毛球\n1. 张三\n2. 李四\n3. 10086\n共 3 人')
  })

  it('接龙 json 没带参与人：至少给 `[接龙] 主题`，别退化成包名或提示词', () => {
    const text = textOfMessage([
      chainCard({
        app: 'com.tencent.multimsg',
        prompt: '[群接龙] 春游',
        meta: { detail_1: { title: '春游' } },
      }),
      { type: 'text', data: { text: CHAIN_HINT } },
    ])

    expect(text).toBe('[接龙] 春游')
    expect(text).not.toContain('com.tencent')
    expect(text).not.toContain('该接龙表情不支持查看')
  })

  it('参与人超过 10 个：列 10 行 + 真实总数', () => {
    const lines = Array.from({ length: 13 }, (_, index) => `${index + 1}. 成员${index + 1}`)
    const text = textOfMessage([{
      type: 'text',
      data: { text: `接龙：爬山\n${lines.join('\n')}\n${CHAIN_HINT}` },
    }])

    const rendered = text.split('\n')
    expect(rendered[0]).toBe('[接龙] 爬山')
    expect(rendered).toHaveLength(12) // 标题 + 10 行 + 共 N 人
    expect(rendered[11]).toBe('共 13 人')
    expect(text).not.toContain('成员11')
  })

  it('同一参与人重复出现只算一次（接龙正文会整段重复贴上来）', () => {
    const text = textOfMessage([{
      type: 'text',
      data: { text: `#接龙 拼车\n1. 张三\n2. 李四\n1. 张三\n${CHAIN_HINT}` },
    }])

    expect(text).toBe('[接龙] 拼车\n1. 张三\n2. 李四\n共 2 人')
  })

  it('raw_message 里的编号行也算（有的实现把接龙正文只放 raw_message）', () => {
    const text = textOfMessage(
      [chainCard({ app: 'com.tencent.chained', prompt: '[群接龙] 订奶茶', meta: { detail_1: { title: '订奶茶' } } }), { type: 'text', data: { text: CHAIN_HINT } }],
      { raw_message: '订奶茶\n1. 赵六' },
    )

    expect(text).toBe('[接龙] 订奶茶\n1. 赵六\n共 1 人')
  })

  it('普通聊天里出现「接龙」二字不改写（缺结构化证据）', () => {
    const text = textOfMessage([{ type: 'text', data: { text: '明天接龙，我先报个名\n1. 我先' } }])

    expect(text).toBe('明天接龙，我先报个名\n1. 我先')
  })
})

describe('NapCatConverter fixes (gray-tip, elements, forward, xml, media fileCode)', () => {
  const baseMsg = (overrides: Record<string, any> = {}) => ({
    message_id: 100,
    message_type: 'group',
    time: 10,
    group_id: 200,
    sender: { user_id: 300, nickname: 'U' },
    message: [],
    ...overrides,
  })

  it('skips red-packet fallback and marks metadata.isGrayTip for gray-tip messages', () => {
    const converter = new NapCatConverter()
    const byMsgType = converter.fromNapCat(baseMsg({ msgType: 5 }))
    expect(byMsgType.content).toEqual([])
    expect(byMsgType.metadata?.isGrayTip).toBe(true)

    const byElements = converter.fromNapCat(baseMsg({
      elements: [{ elementType: 8, grayTipElement: { subElementType: 1 } }],
    }))
    expect(byElements.content).toEqual([])
    expect(byElements.metadata?.isGrayTip).toBe(true)
  })

  it('converts file-receipt gray-tip messages to a readable notice and does not guess [红包] without raw wallet metadata', () => {
    const converter = new NapCatConverter()

    const bySubType = converter.fromNapCat(baseMsg({
      message_type: 'private',
      raw: {
        msgType: 5,
        elements: [{ elementType: 8, grayTipElement: { subElementType: 10 } }],
      },
    }))
    expect(bySubType.content).toEqual([{ type: 'text', data: { text: '📥 对方已成功接收文件' } }])
    expect(bySubType.metadata?.isGrayTip).toBeUndefined()
    expect(bySubType.metadata?.isFileReceipt).toBe(true)

    const withFileName = converter.fromNapCat(baseMsg({
      message_type: 'private',
      raw: {
        msgType: 5,
        elements: [{ elementType: 8, grayTipElement: { subElementType: 10, fileReceiptElement: { fileName: '矩阵论.pdf' } } }],
      },
    }))
    expect(withFileName.content).toEqual([{ type: 'text', data: { text: '📥 对方已成功接收文件「矩阵论.pdf」' } }])

    const byJsonWording = converter.fromNapCat(baseMsg({
      message_type: 'private',
      raw: {
        msgType: 5,
        elements: [{ elementType: 8, grayTipElement: { subElementType: 17, jsonGrayTipElement: { recentAbstract: '对方已成功接收文件' } } }],
      },
    }))
    expect(byJsonWording.content).toEqual([{ type: 'text', data: { text: '📥 对方已成功接收文件' } }])

    const noRaw = converter.fromNapCat(baseMsg({ message_type: 'private' }))
    expect(noRaw.content).toEqual([{ type: 'text', data: { text: '[消息] 暂不支持展示此消息类型' } }])
  })

  it('maps explicit non-wallet elementType and keeps wallet fallback for elementType 9 / msgType 10', () => {
    const converter = new NapCatConverter()

    const wallet = converter.fromNapCat(baseMsg({ msgType: 10, elements: [{ elementType: 9 }] }))
    expect(wallet.content[0].data.text).toContain('[红包]')

    const callRecord = converter.fromNapCat(baseMsg({ elements: [{ elementType: 21, avRecordElement: {} }] }))
    expect(callRecord.content[0].data.text).toBe('[通话记录]')

    const faceBubble = converter.fromNapCat(baseMsg({ elements: [{ elementType: 27, faceBubbleElement: {} }] }))
    expect(faceBubble.content[0].data.text).toBe('[表情]')

    const shareLoc = converter.fromNapCat(baseMsg({ elements: [{ elementType: 28, shareLocationElement: {} }] }))
    expect(shareLoc.content[0].data.text).toBe('[位置共享]')

    const other = converter.fromNapCat(baseMsg({ msgType: 2, elements: [{ elementType: 99 }] }))
    expect(other.content[0].data.text).toBe('[消息] 暂不支持展示此消息类型')
  })

  it('preserves inline content/nodes in forward segments', () => {
    const converter = new NapCatConverter()
    const inlineNodes = [{ user_id: 1, nickname: 'A', message: [{ type: 'text', data: { text: 'hi' } }] }]
    const res = converter.fromNapCat(baseMsg({
      message: [{ type: 'forward', data: { id: 'r1', content: inlineNodes } }],
    }))
    expect(res.content[0]).toEqual({
      type: 'forward',
      data: { id: 'r1', messages: [], content: inlineNodes },
    })

    const resNodes = converter.fromNapCat(baseMsg({
      message: [{ type: 'forward', data: { id: 'r2', nodes: inlineNodes } }],
    }))
    expect(resNodes.content[0]).toEqual({
      type: 'forward',
      data: { id: 'r2', messages: [], content: inlineNodes },
    })
  })

  it('parses XML viewMultiMsg m_resid and <image md5="...">', () => {
    const converter = new NapCatConverter()
    const fwd = converter.fromNapCat(baseMsg({
      message: [{
        type: 'xml',
        data: { data: '<msg serviceID="35" action="viewMultiMsg" m_resid="XML_RESID_1"></msg>' },
      }],
    }))
    expect(fwd.content[0]).toEqual({ type: 'forward', data: { id: 'XML_RESID_1', messages: [] } })

    const md5 = '0123456789abcdef0123456789abcdef'
    const img = converter.fromNapCat(baseMsg({
      message: [{
        type: 'xml',
        data: { data: `<msg><item><image md5="${md5}" /></item></msg>` },
      }],
    }))
    expect(img.content[0].type).toBe('image')
    expect(img.content[0].data.url).toBe(`https://gchat.qpic.cn/gchatpic_new/0/0-0-${md5.toUpperCase()}/0`)
  })

  it('does not leak raw_message url= across segments and preserves file/qq_file_code/qq_local_path', () => {
    const converter = new NapCatConverter()
    const res = converter.fromNapCat(baseMsg({
      raw_message: '[CQ:text,text=url=https://wrong.example.com/a][CQ:image,file=/app/.config/QQ/pic.jpg]',
      message: [
        { type: 'image', data: { file: '/app/.config/QQ/pic.jpg' } },
        { type: 'video', data: { url: 'https://cdn.example.com/v.mp4', file: 'code.mp4', qq_file_code: 'code.mp4', qq_local_path: '/local/v.mp4' } },
        { type: 'record', data: { file: 'voice.amr', qq_file_code: 'voice.amr', qq_local_path: '/local/v.amr' } },
        { type: 'file', data: { url: 'https://cdn.example.com/doc.pdf', file: 'doc_code', qq_file_code: 'doc_code', qq_local_path: '/local/doc.pdf' } },
      ],
    }))

    expect(res.content[0].data.url).toBe('/app/.config/QQ/pic.jpg')
    expect(res.content[1].data).toMatchObject({
      url: 'https://cdn.example.com/v.mp4',
      file: 'code.mp4',
      qq_file_code: 'code.mp4',
      qq_local_path: '/local/v.mp4',
    })
    expect(res.content[2].data).toMatchObject({
      file: 'voice.amr',
      qq_file_code: 'voice.amr',
      qq_local_path: '/local/v.amr',
    })
    expect(res.content[3].data).toMatchObject({
      url: 'https://cdn.example.com/doc.pdf',
      file: 'doc_code',
      qq_file_code: 'doc_code',
      qq_local_path: '/local/doc.pdf',
    })
  })
})
