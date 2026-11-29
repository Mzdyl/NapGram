import z from 'zod'

const bunRuntime = (globalThis as typeof globalThis & {
  Bun: {
    cwd: string
    env: Record<string, string | undefined>
    file(path: string): { exists(): Promise<boolean> }
    fileURLToPath(input: URL): string
    pathToFileURL(input: string): URL
    spawnSync(command: string[]): { exitCode: number }
  }
}).Bun

const resolvePath = (input: string) => bunRuntime.fileURLToPath(new URL(input, bunRuntime.pathToFileURL(`${bunRuntime.cwd}/`)))
const joinPath = (...parts: string[]) => parts.filter(Boolean).join('/').replaceAll(/\/+/g, '/')
const detectDefaultUiPath = () => {
  const devPath = resolvePath('../web/dist')
  const result = bunRuntime.spawnSync(['test', '-f', joinPath(devPath, 'index.html')])
  return result.exitCode === 0 ? devPath : undefined
}

const processUiPath = (value: unknown) => {
  const val = value === '' ? undefined : value
  return val ?? detectDefaultUiPath()
}

const emptyStringToUndefined = (value: unknown) => (value === '' ? undefined : value)

if (bunRuntime.env.NODE_ENV === 'test') {
  bunRuntime.env.TG_API_ID ??= '1'
  bunRuntime.env.TG_API_HASH ??= 'dummy-hash'
  bunRuntime.env.TG_BOT_TOKEN ??= 'dummy-token'
}

const configParsed = z.object({
  DATA_DIR: z.string().default(resolvePath('./data')),
  DATABASE_URL: z.string().default('postgresql://postgres:password@localhost:5432/napgram'),
  CACHE_DIR: z.string().default(joinPath(bunRuntime.env.DATA_DIR || resolvePath('./data'), 'cache')),

  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'mark', 'off']).default('info'),
  LOG_FILE_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'mark', 'off']).default('debug'),
  LOG_FILE: z.string().default(joinPath(bunRuntime.env.DATA_DIR || resolvePath('./data'), 'logs', 'app.log')),
  LOG_RETENTION_DAYS: z.string().regex(/^\d+$/).default('30').transform(Number),
  OICQ_LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'mark', 'off']).default('warn'),
  TG_LOG_LEVEL: z.enum(['none', 'error', 'warn', 'info', 'debug']).default('warn'),

  FFMPEG_PATH: z.preprocess(emptyStringToUndefined, z.string().optional()).optional(),
  FFPROBE_PATH: z.preprocess(emptyStringToUndefined, z.string().optional()).optional(),

  NAPCAT_WS_URL: z.preprocess(emptyStringToUndefined, z.string().url().optional()).optional(),
  NAPCAT_WS_TOKEN: z.preprocess(emptyStringToUndefined, z.string().optional()).optional(),

  QQ_OFFICIAL_APP_ID: z.preprocess(emptyStringToUndefined, z.string().min(1).optional()).optional(),
  QQ_OFFICIAL_APP_SECRET: z.preprocess(emptyStringToUndefined, z.string().min(1).optional()).optional(),
  QQ_OFFICIAL_SANDBOX: z.string().default('false').transform(v => ['true', '1', 'yes'].includes(v.toLowerCase())),
  QQ_OFFICIAL_ENABLE_GUILD_DM: z.string().default('true').transform(v => ['true', '1', 'yes'].includes(v.toLowerCase())),
  QQ_OFFICIAL_ENABLE_C2C: z.string().default('true').transform(v => ['true', '1', 'yes'].includes(v.toLowerCase())),

  SIGN_API: z.preprocess(emptyStringToUndefined, z.string().url().optional()).optional(),
  SIGN_VER: z.preprocess(emptyStringToUndefined, z.string().optional()).optional(),

  TG_API_ID: z.string().regex(/^\d+$/).transform(Number),
  TG_API_HASH: z.string(),
  TG_BOT_TOKEN: z.string(),
  TG_CONNECTION: z.enum(['websocket', 'tcp']).default('tcp'),
  TG_INITIAL_DCID: z.preprocess(emptyStringToUndefined, z.string().regex(/^\d+$/).transform(Number).optional()).optional(),
  TG_INITIAL_SERVER: z.preprocess(emptyStringToUndefined, z.string().optional()).optional(),
  TG_USE_TEST_DC: z.string().default('false').transform(v => ['true', '1', 'yes'].includes(v.toLowerCase())),
  TG_MEDIA_TTL_SECONDS: z.string().regex(/^\d+$/).transform(Number).optional(),
  IPV6: z.string().default('false').transform(v => ['true', '1', 'yes'].includes(v.toLowerCase())),
  ADMIN_QQ: z.preprocess(emptyStringToUndefined, z.string().regex(/^\d+$/).transform(Number).optional()).optional(),
  ADMIN_TG: z.preprocess(emptyStringToUndefined, z.string().regex(/^-?\d+$/).transform(Number).optional()).optional(),
  ADMIN_ALERT_TG: z.preprocess(emptyStringToUndefined, z.string().regex(/^-?\d+$/).transform(Number).optional()).optional(),

  PROXY_IP: z.preprocess(emptyStringToUndefined, z.string().optional()).optional(),
  PROXY_PORT: z.preprocess(emptyStringToUndefined, z.string().regex(/^\d+$/).transform(Number).optional()).optional(),
  PROXY_USERNAME: z.preprocess(emptyStringToUndefined, z.string().optional()).optional(),
  PROXY_PASSWORD: z.preprocess(emptyStringToUndefined, z.string().optional()).optional(),

  TGS_TO_GIF: z.string().default('tgs_to_gif'),

  DISABLE_FILE_UPLOAD_TIP: z.string().default('false').transform(v => ['true', '1', 'yes'].includes(v.toLowerCase())),
  IMAGE_SUMMARY: z.preprocess(emptyStringToUndefined, z.string().optional()).optional(),
  ENABLE_FEATURE_MANAGER: z.string().default('false').transform(v => ['true', '1', 'yes'].includes(v.toLowerCase())),

  LISTEN_PORT: z.string().regex(/^\d+$/).default('8080').transform(Number),

  ADMIN_TOKEN: z.preprocess(emptyStringToUndefined, z.string().optional()).optional(),
  UI_PATH: z.preprocess(processUiPath, z.string().optional()).optional(),
  UI_PROXY: z.preprocess(emptyStringToUndefined, z.string().url().optional()).optional(),
  WEB_ENDPOINT: z.preprocess(emptyStringToUndefined, z.string().url().optional()).optional(),
  // Telegram 小程序（Mini App）深链根地址，形如 `https://t.me/<bot>/<app>`
  // （对应 Q2TG 的 CRV_VIEWER_APP）。配了「📃查看」按钮就指到这里并追加 `?startapp=<id>`，
  // 没配则回退 `${WEB_ENDPOINT}/chatRecord?tgWebAppStartParam=<id>`。
  TG_MINIAPP_URL: z.preprocess(emptyStringToUndefined, z.string().url().optional()).optional(),
  RICH_HEADER_VERSION: z.preprocess(emptyStringToUndefined, z.string().optional()).optional(),
  INTERNAL_WEB_ENDPOINT: z.preprocess(emptyStringToUndefined, z.string().url().optional()).optional(),

  ERROR_REPORTING: z.string().default('1').transform(v => ['true', '1', 'yes'].includes(v.toLowerCase())),

  // 昵称头默认值（两位是**位索引**：`[0]` = QQ→TG，`[1]` = TG→QQ）：
  // `[0]='1'` QQ→TG 的 rich header **默认开**——QQ 群里很多人，转发进 TG 后全显示成 bot，
  //           必须标出原发言人（TelegramSender.ts:271 读 `nicknameMode[0]`）。
  // `[1]='0'` TG→QQ 的 `名字：` 文字头 / 头像卡 **默认关**——用自己 QQ 号做 userbot 时，
  //           消息从本人账号发出，QQ 原生就显示本人头像昵称，再加头是重复信息
  //           （TelegramMessageHandler.ts:641 / MediaGroupHandler.ts:345 读 `nicknameMode[1]`）。
  // 想开 TG→QQ 文字头：SHOW_NICKNAME_MODE=11（或按 pair 用 /mode nickname 11）。
  SHOW_NICKNAME_MODE: z.string().regex(/^[01]{2}$/).default('10'),
  FORWARD_MODE: z.string().regex(/^[01]{2}$/).default('11'),
  COMMAND_REPLY_BOTH_SIDES: z.string().default('false').transform(v => ['true', '1', 'yes'].includes(v.toLowerCase())),
  // QQ/TG 群命令触发策略（slash: / 命令即生效；mention: 仅 @本机器人 时生效；off: 禁用斜线命令）
  COMMAND_POLICY: z.enum(['slash', 'mention', 'off']).default('slash'),
  ENABLE_AUTO_RECALL: z.string().default('true').transform(v => ['true', '1', 'yes'].includes(v.toLowerCase())),
  // 系统消息（如工作模式提示）自动撤回延迟（秒），0 = 禁用自动撤回
  SYSTEM_MESSAGE_RECALL_SECONDS: z.string().regex(/^\d+$/).default('60').transform(Number),
  ENABLE_OFFLINE_NOTIFICATION: z.string().default('true').transform(v => ['true', '1', 'yes'].includes(v.toLowerCase())),
  OFFLINE_NOTIFICATION_COOLDOWN: z.string().regex(/^\d+$/).default('3600000').transform(Number),

  REPO: z.string().default('Local Build'),
  REF: z.string().default('Local Build'),
  COMMIT: z.string().default('Local Build'),
}).safeParse(bunRuntime.env)

if (!configParsed.success) {
  console.error('环境变量解析错误:', (configParsed as any).error)
  throw new Error('Invalid environment configuration')
}

export default configParsed.data
