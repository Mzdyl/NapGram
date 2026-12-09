import type { UnifiedMessage } from '@napgram/message-kit'
import type { CommandContext } from '../handlers/CommandContext.js'
import { Buffer } from 'node:buffer'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it, mock } from 'bun:test'
import { FilesCommandHandler, formatBytes, parseFileCallbackData } from '../handlers/FilesCommandHandler.js'

function makeMsg(overrides: Partial<UnifiedMessage> = {}): UnifiedMessage {
  return {
    id: '200',
    platform: 'telegram',
    chat: { id: '-100555666', type: 'group' },
    sender: { id: '42', name: 'Alice' },
    content: [{ type: 'text', data: { text: '/files' } }],
    timestamp: Date.now(),
    ...overrides,
  } as UnifiedMessage
}

function makeTempFactory() {
  return async (opts?: { prefix?: string, postfix?: string }) => {
    const filePath = path.join(os.tmpdir(), `${opts?.prefix ?? 'qfile-test-'}${crypto.randomUUID()}${opts?.postfix ?? '.bin'}`)
    return {
      path: filePath,
      cleanup: async () => {
        await fs.promises.rm(filePath, { force: true }).catch(() => {})
      },
    }
  }
}

function makeContext(overrides: Partial<any> = {}): CommandContext {
  const defaultPair = {
    id: 1,
    qqChatType: 'group',
    qqRoomId: 888888n,
    qqDisplayName: 'Test_Group_[1]',
    tgChatId: -100555666n,
    tgThreadId: null,
  }
  return {
    instance: {
      id: 3,
      forwardPairs: {
        findByTG: mock().mockReturnValue(defaultPair),
      },
      ...overrides.instance,
    },
    tgBot: {
      sendText: mock().mockResolvedValue({ id: 700 }),
      client: {
        editMessage: mock().mockResolvedValue(undefined),
        sendMedia: mock().mockResolvedValue({ id: 701 }),
      },
      ...overrides.tgBot,
    },
    qqClient: {
      callApiWithOptions: mock(),
      ...overrides.qqClient,
    },
    extractThreadId: mock().mockReturnValue(undefined),
    replyTG: mock().mockResolvedValue(700),
  } as unknown as CommandContext
}

function decodeButtons(replyMarkup: any): Array<{ text: string, data: string }> {
  return replyMarkup.buttons.flat().map((b: any) => ({
    text: b.text,
    data: new TextDecoder().decode(b.data),
  }))
}

describe('FilesCommandHandler', () => {
  it('formats byte sizes cleanly', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB')
  })

  it('rejects unbound or non-group chats', async () => {
    const ctx = makeContext({
      instance: {
        id: 3,
        forwardPairs: {
          findByTG: mock().mockReturnValue({ qqChatType: 'private', qqRoomId: 12345n, tgChatId: -100555666n }),
        },
      },
    })
    const handler = new FilesCommandHandler(ctx)
    await handler.execute(makeMsg(), [])

    expect(ctx.tgBot.sendText).toHaveBeenCalledTimes(1)
    expect((ctx.tgBot.sendText as any).mock.calls[0][1]).toBe('❌ /files 仅支持在已绑定 QQ 群的会话中使用')
  })

  it('lists root folders & files sorted, paginates, enters folder and navigates back up', async () => {
    const ctx = makeContext()
    ;(ctx.qqClient.callApiWithOptions as any).mockImplementation(async (method: string) => {
      if (method === 'get_group_root_files') {
        return {
          data: {
            folders: [
              { folder_id: '/b', folder_name: 'B_Docs' },
              { folder_id: '/a', folder_name: 'A_Alpha_[*]' },
            ],
            files: Array.from({ length: 8 }, (_, idx) => ({
              file_id: `/f${idx}`,
              file_name: `report_${idx}_*bold*.pdf`,
              file_size: (idx + 1) * 1024,
              busid: 102,
              modify_time: 1000 + idx,
            })),
          },
        }
      }
      if (method === 'get_group_file_system_info') {
        return { data: { file_count: 8, limit_count: 100, used_space: 10240, total_space: 1024 * 1024 } }
      }
      if (method === 'get_group_files_by_folder') {
        return {
          data: {
            folders: [],
            files: [{ file_id: '/sub1', file_name: 'nested.txt', file_size: 42, busid: 102 }],
          },
        }
      }
      return {}
    })

    const handler = new FilesCommandHandler(ctx)
    await handler.execute(makeMsg(), [])

    expect(ctx.tgBot.sendText).toHaveBeenCalledTimes(1)
    const [chatId, text, params] = (ctx.tgBot.sendText as any).mock.calls[0]
    expect(chatId).toBe(-100555666)
    expect(typeof text).toBe('string')
    expect(text).toContain('Test_Group_[1]')
    expect(text).toContain('第 1/2 页')

    const btns = decodeButtons(params.replyMarkup)
    // Folders sorted alphabetically first
    expect(btns[0]!.text).toContain('A_Alpha_[*]')
    expect(btns[1]!.text).toContain('B_Docs')
    // Files sorted by modify_time DESC -> report_7 first
    expect(btns[2]!.text).toContain('report_7_*bold*.pdf')
    const nextBtn = btns.find(b => b.text === '➡️ 下一页')!
    expect(nextBtn).toBeDefined()

    // Paginate to page 1
    const answer = mock().mockResolvedValue(undefined)
    await handler.handleCallback({
      dataStr: nextBtn.data,
      chatId: -100555666,
      messageId: 700,
      userId: '42',
      answer,
    })
    expect(ctx.tgBot.client.editMessage).toHaveBeenCalledTimes(1)
    expect((ctx.tgBot.client.editMessage as any).mock.calls[0][0].text).toContain('第 2/2 页')

    // Enter folder 0
    await handler.handleCallback({
      dataStr: btns[0]!.data,
      chatId: -100555666,
      messageId: 700,
      userId: '42',
      answer,
    })
    const folderEdit = (ctx.tgBot.client.editMessage as any).mock.calls[1][0]
    expect(folderEdit.text).toContain('根目录 / A_Alpha_[*]')
    const folderBtns = decodeButtons(folderEdit.replyMarkup)
    const upBtn = folderBtns.find(b => b.text === '⬆️ 返回上级')!
    expect(upBtn).toBeDefined()

    // Navigate back up
    await handler.handleCallback({
      dataStr: upBtn.data,
      chatId: -100555666,
      messageId: 700,
      userId: '42',
      answer,
    })
    const rootEdit = (ctx.tgBot.client.editMessage as any).mock.calls[2][0]
    expect(rootEdit.text).toContain('📍 路径：根目录')
  })

  it('streams HTTP file (Path 1) to temp file and uploads with file: prefix', async () => {
    const ctx = makeContext()
    let uploadedLocalPath = ''
    let uploadedBytes = Buffer.alloc(0)
    ;(ctx.tgBot.client.sendMedia as any).mockImplementation(async (_chatId: any, media: any) => {
      expect(media.file.startsWith('file:')).toBe(true)
      uploadedLocalPath = media.file.slice('file:'.length)
      uploadedBytes = await fs.promises.readFile(uploadedLocalPath)
      return { id: 801 }
    })

    ;(ctx.qqClient.callApiWithOptions as any).mockImplementation(async (method: string) => {
      if (method === 'get_group_root_files') {
        return { data: { folders: [], files: [{ file_id: '/doc1', file_name: 'hello.txt', file_size: 11, busid: 102 }] } }
      }
      if (method === 'get_group_file_url') {
        return { data: { url: 'https://cdn.example.com/hello.txt' } }
      }
      return {}
    })

    const fetchMock = mock(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('hello '))
          controller.enqueue(new TextEncoder().encode('world'))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-length': '11' } })
    })

    const handler = new FilesCommandHandler(ctx, {
      fetchImpl: fetchMock as unknown as typeof fetch,
      createTempFile: makeTempFactory(),
    })
    await handler.execute(makeMsg(), [])
    const btns = decodeButtons((ctx.tgBot.sendText as any).mock.calls[0][2].replyMarkup)
    const fileBtn = btns.find(b => b.data.startsWith('qfile:f:'))!

    const answer = mock().mockResolvedValue(undefined)
    await handler.handleCallback({
      dataStr: fileBtn.data,
      chatId: -100555666,
      messageId: 700,
      userId: '42',
      answer,
    })

    expect(answer).toHaveBeenCalledWith({ text: '⏳ 正在拉取文件，请稍候…' })
    expect(uploadedBytes.toString('utf8')).toBe('hello world')
    // Temp file cleaned up in finally
    expect(fs.existsSync(uploadedLocalPath)).toBe(false)
  })

  it('falls back to Path 2 download_file_stream chunk-by-chunk and uploads with file: prefix', async () => {
    const ctx = makeContext()
    let uploadedBytes = Buffer.alloc(0)
    ;(ctx.tgBot.client.sendMedia as any).mockImplementation(async (_chatId: any, media: any) => {
      expect(media.file.startsWith('file:')).toBe(true)
      uploadedBytes = await fs.promises.readFile(media.file.slice('file:'.length))
      return { id: 802 }
    })

    ;(ctx.qqClient.callApiWithOptions as any).mockImplementation(async (method: string) => {
      if (method === 'get_group_root_files') {
        return { data: { folders: [], files: [{ file_id: '/stream1', file_name: 'data.bin', file_size: 10, busid: 102 }] } }
      }
      if (method === 'get_group_file_url') {
        return { data: { url: '' } }
      }
      if (method === 'get_file') {
        return { data: { file: '/nonexistent/napcat/path/data.bin' } }
      }
      return {}
    })
    ;(ctx.qqClient as any).client = {
      callStream: mock(() => ({
        packets: (async function* () {
          yield { data_type: 'file_info', file_size: 10 }
          yield { data_type: 'file_chunk', data: Buffer.from('chunk1-').toString('base64') }
          yield { data_type: 'file_chunk', data: Buffer.from('ok!').toString('base64') }
          yield { data_type: 'file_complete' }
        })(),
      })),
    }

    const handler = new FilesCommandHandler(ctx, {
      createTempFile: makeTempFactory(),
      findReadableNapCatPath: mock().mockResolvedValue(undefined),
    })
    await handler.execute(makeMsg(), [])
    const btns = decodeButtons((ctx.tgBot.sendText as any).mock.calls[0][2].replyMarkup)
    const fileBtn = btns.find(b => b.data.startsWith('qfile:f:'))!

    await handler.handleCallback({
      dataStr: fileBtn.data,
      chatId: -100555666,
      messageId: 700,
      userId: '42',
      answer: mock().mockResolvedValue(undefined),
    })

    expect((ctx.qqClient as any).client.callStream).toHaveBeenCalledWith(
      'download_file_stream',
      { file: '/stream1', chunk_size: 65536 },
      { timeout: 120_000 },
    )
    expect(uploadedBytes.toString('utf8')).toBe('chunk1-ok!')
  })

  it('rejects files over 1.5GB and ignores callbacks for other instances', async () => {
    const ctx = makeContext()
    ;(ctx.qqClient.callApiWithOptions as any).mockResolvedValue({
      data: {
        folders: [],
        files: [{ file_id: '/huge', file_name: 'huge.iso', file_size: 2 * 1024 * 1024 * 1024, busid: 102 }],
      },
    })

    const handler = new FilesCommandHandler(ctx)
    await handler.execute(makeMsg(), [])
    const btns = decodeButtons((ctx.tgBot.sendText as any).mock.calls[0][2].replyMarkup)
    const fileBtn = btns.find(b => b.data.startsWith('qfile:f:'))!
    expect(parseFileCallbackData(fileBtn.data)?.action).toBe('f')

    // Other instance -> returns false
    expect(await handler.handleCallback({
      dataStr: 'qfile:f:0:99_abcdef123456',
      chatId: -100555666,
      messageId: 700,
      userId: '42',
      answer: mock().mockResolvedValue(undefined),
    })).toBe(false)

    // Oversized file -> friendly alert toast, no download
    const answerHuge = mock().mockResolvedValue(undefined)
    await handler.handleCallback({
      dataStr: fileBtn.data,
      chatId: -100555666,
      messageId: 700,
      userId: '42',
      answer: answerHuge,
    })
    expect(answerHuge).toHaveBeenCalledWith({ text: '❌ 文件超过 1.5GB 上限，无法通过 Bot 发送', alert: true })
    expect(ctx.tgBot.client.sendMedia).not.toHaveBeenCalled()
  })

  it('releases activeDownloads when createTempFile throws, skips get_file for >32MB without local mount, handles stream error packets and preserves stack on failed up navigation', async () => {
    const ctx = makeContext()
    let failNextFolderFetch = false
    ;(ctx.qqClient.callApiWithOptions as any).mockImplementation(async (method: string) => {
      if (method === 'get_group_root_files') {
        if (failNextFolderFetch)
          throw new Error('temporary network error')
        return {
          data: {
            folders: [{ folder_id: '/sub', folder_name: 'Sub' }],
            files: [{ file_id: '/big40m', file_name: 'big.bin', file_size: 40 * 1024 * 1024, busid: 102 }],
          },
        }
      }
      if (method === 'get_group_files_by_folder') {
        return { data: { folders: [], files: [] } }
      }
      if (method === 'get_group_file_url') {
        return { data: { url: '' } }
      }
      return {}
    })

    let closeCalled = false
    let resultRejectedCaught = false
    ;(ctx.qqClient as any).client = {
      callStream: mock(() => {
        const resultPromise = Promise.reject(new Error('stream aborted'))
        // verify catch is attached synchronously (no unhandled rejection)
        const originalCatch = resultPromise.catch.bind(resultPromise)
        ;(resultPromise as any).catch = (fn: any) => {
          resultRejectedCaught = true
          return originalCatch(fn)
        }
        const iterable: any = {
          close: () => { closeCalled = true },
          async* [Symbol.asyncIterator]() {
            yield { data_type: 'error', message: 'napcat stream failed' }
          },
        }
        return { packets: iterable, result: resultPromise }
      }),
    }

    let failCreateTemp = true
    const tempFactory = makeTempFactory()
    const handler = new FilesCommandHandler(ctx, {
      createTempFile: async (opts) => {
        if (failCreateTemp) {
          failCreateTemp = false
          throw new Error('disk full')
        }
        return tempFactory(opts)
      },
      hasLocalNapCatMount: async () => false,
    })

    await handler.execute(makeMsg(), [])
    const btns = decodeButtons((ctx.tgBot.sendText as any).mock.calls[0][2].replyMarkup)
    const folderBtn = btns.find(b => b.data.startsWith('qfile:d:'))!
    const fileBtn = btns.find(b => b.data.startsWith('qfile:f:'))!

    // 1) createTempFile throws -> activeDownloads must return to 0 so next download is NOT deadlocked
    await handler.handleCallback({ dataStr: fileBtn.data, chatId: -100555666, messageId: 700, userId: '42', answer: mock().mockResolvedValue(undefined) })
    expect((handler as any).activeDownloads).toBe(0)

    // 2) Second attempt runs (>32MB & no local mount -> skips get_file, goes directly to callStream), stream error packet throws & closes packets
    await handler.handleCallback({ dataStr: fileBtn.data, chatId: -100555666, messageId: 700, userId: '42', answer: mock().mockResolvedValue(undefined) })
    const getFileCalls = (ctx.qqClient.callApiWithOptions as any).mock.calls.filter((c: any[]) => c[0] === 'get_file')
    expect(getFileCalls).toHaveLength(0)
    expect(resultRejectedCaught).toBe(true)
    expect(closeCalled).toBe(true)
    expect((handler as any).activeDownloads).toBe(0)

    // 3) Enter folder, then fail navigating up -> stack must remain intact (not popped)
    await handler.handleCallback({ dataStr: folderBtn.data, chatId: -100555666, messageId: 700, userId: '42', answer: mock().mockResolvedValue(undefined) })
    const subEdit = (ctx.tgBot.client.editMessage as any).mock.calls[0][0]
    const upBtn = decodeButtons(subEdit.replyMarkup).find(b => b.data.startsWith('qfile:u:'))!
    failNextFolderFetch = true
    const upFailAnswer = mock().mockResolvedValue(undefined)
    await handler.handleCallback({ dataStr: upBtn.data, chatId: -100555666, messageId: 700, userId: '42', answer: upFailAnswer })
    expect(upFailAnswer).toHaveBeenCalledWith({ text: '❌ 返回上级失败，请重试', alert: true })

    // Retry up navigation after network recovers -> succeeds because stack was preserved
    failNextFolderFetch = false
    await handler.handleCallback({ dataStr: upBtn.data, chatId: -100555666, messageId: 700, userId: '42', answer: mock().mockResolvedValue(undefined) })
    expect((ctx.tgBot.client.editMessage as any).mock.calls[1][0].text).toContain('📍 路径：根目录')
  })
})
