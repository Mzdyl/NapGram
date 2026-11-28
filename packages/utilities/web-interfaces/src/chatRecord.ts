import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { ApiResponse, db, eq, getLogger, schema } from './web-deps.js'
import { registerDualRoute } from './web-http.js'
import { createMessageBridgeContext } from './runtime-context.js'
import { TTLCache } from './web-cache.js'

/**
 * 合并转发查看页 + 公开读取接口。
 *
 * 背景：`ForwardMultiple` 表在发送合并转发时插一行（`id` 是 `gen_random_uuid()`，
 * 不可猜测，充当凭据），TG 侧「📃查看」按钮把 `startapp` / `tgWebAppStartParam`
 * 指到这个 id。仓库里没有 SPA 的 chatRecord 路由（`ui.ts` 的 `/*` 会把任何路径
 * 都回退到管理后台首页），所以这里直接由服务端渲染一个独立页面，并暴露
 * `GET /api/forward/:uuid` 给页面取数。
 *
 * 与已有的 `GET /api/messages/merged/:uuid`（messages.ts）的关系：两者都按
 * `ForwardMultiple.id` 查 `resId` 再走 `qqClient.getForwardMsg`，但后者：
 *   ① 直接返回 QQ 原始节点数组，没有 `{ success, data }` 包装；
 *   ② 拿不到 QQ 客户端时直接 500；
 *   ③ 实例写死 0。
 * 查看页需要稳定的成功/空/待拉取三态，所以不复用那个接口，改为复用同一套
 * 「查表 + getForwardMsg」路径，并把结果归一成发送者 / 文本 / 图片 / 时间。
 */

const logger = getLogger('ChatRecord')
const FETCH_TIMEOUT_MS = 8000
/** resId 对应的内容不会再变，短 TTL 只用来挡住连续刷新 */
const forwardViewCache = new TTLCache<string, ChatRecordMessage[]>(60_000)

export interface ChatRecordMessage {
  id: string
  senderId: string
  senderName: string
  /** 毫秒时间戳（QQ 节点里是秒） */
  time: number
  text: string
  images: string[]
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null
}

function toImageUrl(value: unknown): string {
  const url = typeof value === 'string' ? value.trim() : ''
  if (!url)
    return ''
  if (url.startsWith('//'))
    return `https:${url}`
  if (/^(https?:|data:)/i.test(url))
    return url
  return ''
}

/**
 * 把 `get_forward_msg` 的节点（`ForwardMessage`：`{ user_id, nickname, time, message }`）
 * 归一成查看页能直接渲染的形状。图片只保留可用的 URL —— NapCatAdapter 在
 * `getForwardMsg` 里已经做过一次媒体补全，拿不到 URL 的图片退化成 `[图片]`。
 */
export function normalizeForwardNodes(nodes: unknown): ChatRecordMessage[] {
  if (!Array.isArray(nodes))
    return []

  const out: ChatRecordMessage[] = []
  nodes.forEach((node, index) => {
    if (!isRecord(node))
      return

    const segments = Array.isArray(node.message)
      ? node.message
      : Array.isArray(node.content)
        ? node.content
        : []

    const texts: string[] = []
    const images: string[] = []

    for (const segment of segments) {
      if (typeof segment === 'string') {
        texts.push(segment)
        continue
      }
      if (!isRecord(segment))
        continue

      const type = typeof segment.type === 'string' ? segment.type : ''
      const payload: Record<string, any> = isRecord(segment.data) ? segment.data : segment

      switch (type) {
        case 'text':
          texts.push(String(payload.text ?? ''))
          break
        case 'at': {
          const name = String(payload.userName ?? '').trim()
            || String(payload.text ?? '').replace(/^@/, '').trim()
            || String(payload.qq ?? payload.userId ?? '')
          texts.push(name ? `@${name}` : '@')
          break
        }
        case 'image':
        case 'mface': {
          const url = toImageUrl(payload.url) || toImageUrl(segment.url)
          if (url)
            images.push(url)
          else
            texts.push('[图片]')
          break
        }
        case 'face':
        case 'sface':
          texts.push('[表情]')
          break
        case 'record':
          texts.push('[语音]')
          break
        case 'video':
          texts.push('[视频]')
          break
        case 'file':
          texts.push(`[文件${payload.name ? `: ${payload.name}` : ''}]`)
          break
        case 'forward':
          texts.push('[转发消息]')
          break
        case 'json':
        case 'markdown':
          texts.push('[卡片消息]')
          break
        default:
          if (typeof payload.text === 'string' && payload.text.trim())
            texts.push(payload.text)
          break
      }
    }

    const text = texts.join('').trim()
      || (typeof node.raw_message === 'string' ? node.raw_message.trim() : '')
      || (images.length === 0 ? '[空消息]' : '')

    out.push({
      id: String(node.seq ?? node.message_id ?? node.id ?? `node-${index}`),
      senderId: String(node.user_id ?? node.senderId ?? ''),
      senderName: String(node.nickname ?? node.userName ?? node.sender_name ?? '').trim(),
      time: Number(node.time) > 0 ? Number(node.time) * 1000 : Date.now(),
      text,
      images,
    })
  })

  return out
}

async function loadForwardMessages(entry: any, instance: any): Promise<{ messages: ChatRecordMessage[], reason?: string }> {
  const cached = forwardViewCache.get(entry.id)
  if (cached)
    return { messages: cached }

  const qqClient = instance?.qqClient
  if (!qqClient || typeof qqClient.getForwardMsg !== 'function')
    return { messages: [], reason: 'qq-client-unavailable' }

  try {
    const nodes = await qqClient.getForwardMsg(
      entry.resId,
      entry.fileName || undefined,
      { timeoutMs: FETCH_TIMEOUT_MS },
    )
    const messages = normalizeForwardNodes(nodes)
    if (messages.length > 0)
      forwardViewCache.set(entry.id, messages)
    return { messages }
  }
  catch (error) {
    logger.warn(error, `[ChatRecord] get_forward_msg failed (resId=${entry.resId})`)
    return { messages: [], reason: 'fetch-failed' }
  }
}

function renderPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<title>合并转发</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
:root{
  --fallback-bg:#0e1621;--fallback-bg-2:#17212b;--fallback-text:#f5f5f5;--fallback-hint:#7d8b99;
  --fallback-link:#64b5ef;--fallback-button:#5288c1;--fallback-button-text:#fff;
  --bg:var(--tg-theme-bg-color,var(--fallback-bg));
  --bg-2:var(--tg-theme-secondary-bg-color,var(--fallback-bg-2));
  --text:var(--tg-theme-text-color,var(--fallback-text));
  --hint:var(--tg-theme-hint-color,var(--fallback-hint));
  --link:var(--tg-theme-link-color,var(--fallback-link));
  --button:var(--tg-theme-button-color,var(--fallback-button));
  --button-text:var(--tg-theme-button-text-color,var(--fallback-button-text));
}
@media (prefers-color-scheme: light){
  :root{--fallback-bg:#fff;--fallback-bg-2:#f1f1f1;--fallback-text:#111;--fallback-hint:#707579;--fallback-link:#2481cc;--fallback-button:#3390ec;--fallback-button-text:#fff}
}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{background:var(--bg);color:var(--text);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased;padding:0 12px calc(24px + env(safe-area-inset-bottom))}
.top{padding:16px 4px 10px;position:sticky;top:0;background:var(--bg);z-index:2}
.title{font-size:17px;font-weight:600}
.subtitle{font-size:13px;color:var(--hint);margin-top:2px}
.status{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;min-height:45vh;text-align:center;color:var(--hint);padding:24px 12px}
.status p{margin:0;max-width:32em}
.status .error{color:#ff6b6b}
.spinner{width:26px;height:26px;border-radius:50%;border:3px solid var(--bg-2);border-top-color:var(--link);animation:spin .9s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.retry{margin-top:4px;border:0;border-radius:9px;background:var(--button);color:var(--button-text);font-size:14px;font-weight:600;padding:9px 20px;cursor:pointer}
.list{display:flex;flex-direction:column;gap:8px;padding-bottom:8px}
.msg{background:var(--bg-2);border-radius:12px;padding:10px 12px}
.msg-head{display:flex;align-items:center;gap:8px;min-height:22px}
.avatar{flex:0 0 24px;width:24px;height:24px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-size:12px;font-weight:600;color:#fff;background:#5288c1}
.who{font-size:13px;font-weight:600;color:var(--link);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.time{margin-left:auto;font-size:11px;color:var(--hint);white-space:nowrap}
.text{margin-top:6px;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;font-size:15px}
.text.muted{color:var(--hint)}
.pic{display:block;max-width:100%;max-height:60vh;border-radius:10px;margin-top:8px;background:#0001;cursor:zoom-in}
</style>
</head>
<body>
<header class="top">
  <div class="title">合并转发</div>
  <div class="subtitle" id="subtitle">加载中…</div>
</header>
<main>
  <div class="status" id="status"><div class="spinner"></div><p>正在加载消息…</p></div>
  <div class="list" id="list" hidden></div>
</main>
<script>
(function () {
  var tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  var statusEl = document.getElementById('status');
  var listEl = document.getElementById('list');
  var subtitleEl = document.getElementById('subtitle');
  var requestId = 0;

  function applyTheme(params) {
    var map = {
      bg_color: '--tg-theme-bg-color',
      secondary_bg_color: '--tg-theme-secondary-bg-color',
      text_color: '--tg-theme-text-color',
      hint_color: '--tg-theme-hint-color',
      link_color: '--tg-theme-link-color',
      button_color: '--tg-theme-button-color',
      button_text_color: '--tg-theme-button-text-color'
    };
    var styles = document.documentElement.style;
    Object.keys(map).forEach(function (key) {
      if (params && params[key]) styles.setProperty(map[key], params[key]);
    });
  }

  function initTelegram() {
    if (!tg) return;
    try {
      applyTheme(tg.themeParams || {});
      tg.ready();
      tg.expand();
      if (tg.onEvent) tg.onEvent('themeChanged', function () { applyTheme(tg.themeParams || {}); });
      if (tg.disableVerticalSwipes) tg.disableVerticalSwipes();
    } catch (e) { /* 非 TG 浏览器打开时保持 CSS 兜底主题 */ }
  }

  function clear() {
    statusEl.hidden = false;
    statusEl.textContent = '';
    listEl.hidden = true;
    listEl.textContent = '';
  }

  function addRetry(onRetry) {
    var button = document.createElement('button');
    button.className = 'retry';
    button.type = 'button';
    button.textContent = '重试';
    button.addEventListener('click', onRetry);
    statusEl.appendChild(button);
  }

  function showLoading() {
    clear();
    var spinner = document.createElement('div');
    spinner.className = 'spinner';
    var text = document.createElement('p');
    text.textContent = '正在加载消息…';
    statusEl.appendChild(spinner);
    statusEl.appendChild(text);
    subtitleEl.textContent = '加载中…';
  }

  function showError(message) {
    clear();
    var text = document.createElement('p');
    text.className = 'error';
    text.textContent = message;
    statusEl.appendChild(text);
    addRetry(load);
    subtitleEl.textContent = '加载失败';
  }

  function showEmpty(message, retry) {
    clear();
    var text = document.createElement('p');
    text.textContent = message;
    statusEl.appendChild(text);
    if (retry) addRetry(load);
    subtitleEl.textContent = '暂无内容';
  }

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function formatTime(ms) {
    if (!ms) return '';
    var date = new Date(ms);
    if (isNaN(date.getTime())) return '';
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
      + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  }

  function avatarColor(key) {
    var hash = 0;
    for (var i = 0; i < key.length; i++) hash = ((hash << 5) - hash + key.charCodeAt(i)) | 0;
    var hue = Math.abs(hash) % 360;
    return 'hsl(' + hue + ', 48%, 48%)';
  }

  function openImage(url) {
    try {
      if (tg && tg.openLink) { tg.openLink(url); return; }
    } catch (e) { /* 忽略，走浏览器兜底 */ }
    window.open(url, '_blank', 'noopener');
  }

  function renderImage(url) {
    var img = document.createElement('img');
    img.className = 'pic';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.alt = '图片';
    img.src = url;
    img.addEventListener('click', function () { openImage(url); });
    img.addEventListener('error', function () {
      var fallback = document.createElement('div');
      fallback.className = 'text muted';
      fallback.textContent = '[图片加载失败]';
      if (img.parentNode) img.parentNode.replaceChild(fallback, img);
    });
    return img;
  }

  function renderMessage(message) {
    var card = document.createElement('article');
    card.className = 'msg';

    var head = document.createElement('div');
    head.className = 'msg-head';

    var avatar = document.createElement('span');
    avatar.className = 'avatar';
    var name = message.senderName || ('QQ ' + (message.senderId || ''));
    avatar.textContent = (name || '?').slice(0, 1);
    avatar.style.background = avatarColor(String(message.senderId || name));

    var who = document.createElement('span');
    who.className = 'who';
    who.textContent = name;

    var time = document.createElement('time');
    time.className = 'time';
    time.textContent = formatTime(message.time);

    head.appendChild(avatar);
    head.appendChild(who);
    head.appendChild(time);
    card.appendChild(head);

    if (message.text) {
      var text = document.createElement('div');
      text.className = 'text';
      text.textContent = message.text;
      card.appendChild(text);
    }

    (message.images || []).forEach(function (url) {
      card.appendChild(renderImage(url));
    });

    return card;
  }

  function render(data) {
    var messages = data && Array.isArray(data.messages) ? data.messages : [];
    if (messages.length === 0) {
      if (data && data.needFetch) showEmpty('消息内容还没取到，请稍后重试', true);
      else showEmpty('这段合并转发没有内容', false);
      return;
    }

    clear();
    statusEl.hidden = true;
    listEl.hidden = false;
    subtitleEl.textContent = '共 ' + messages.length + ' 条';
    var fragment = document.createDocumentFragment();
    messages.forEach(function (message) { fragment.appendChild(renderMessage(message)); });
    listEl.appendChild(fragment);
  }

  function load() {
    var current = ++requestId;
    var params = new URLSearchParams(window.location.search);
    var uuid = params.get('tgWebAppStartParam') || params.get('uuid') || params.get('startapp') || '';
    if (!uuid) {
      showError('缺少查看参数（tgWebAppStartParam / uuid / startapp）');
      return;
    }

    showLoading();
    fetch('/api/forward/' + encodeURIComponent(uuid), { headers: { accept: 'application/json' } })
      .then(function (response) {
        return response.json().catch(function () { return null; }).then(function (body) {
          if (!response.ok || !body || body.success === false) {
            var reason = (body && (body.message || body.error)) || ('HTTP ' + response.status);
            throw new Error(reason);
          }
          return body.data;
        });
      })
      .then(function (data) {
        if (current !== requestId) return;
        render(data);
      })
      .catch(function (error) {
        if (current !== requestId) return;
        showError('加载失败：' + (error && error.message ? error.message : String(error)));
      });
  }

  initTelegram();
  load();
})();
</script>
</body>
</html>`
}

export default async function (fastify: FastifyInstance) {
  const messageBridgeContext = createMessageBridgeContext(fastify)

  fastify.get('/api/forward/:uuid', async (request: FastifyRequest, reply: FastifyReply) => {
    const { uuid } = request.params as { uuid?: string }
    const id = String(uuid ?? '').trim()

    if (!id || id.length > 128) {
      return reply.code(400).send(ApiResponse.error('uuid is required'))
    }

    try {
      const entry = await db.query.forwardMultiple.findFirst({
        where: eq(schema.forwardMultiple.id, id),
        with: { fromPair: true },
      })

      if (!entry) {
        return reply.code(404).send(ApiResponse.error('Forward record not found'))
      }

      const instanceId = Number((entry as any).fromPair?.instanceId ?? 0)
      const instance = messageBridgeContext.getInstance(Number.isFinite(instanceId) ? instanceId : 0)
      const { messages, reason } = await loadForwardMessages(entry, instance)

      return ApiResponse.success({
        id: entry.id,
        resId: entry.resId,
        messages,
        needFetch: messages.length === 0,
        ...(reason ? { reason } : {}),
      })
    }
    catch (error) {
      logger.error(error, `[ChatRecord] Failed to load forward record ${id}`)
      return reply.code(500).send(ApiResponse.error('Failed to load forward record'))
    }
  })

  const pageHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('content-type', 'text/html; charset=utf-8')
    reply.header('cache-control', 'no-store')
    return renderPage()
  }

  registerDualRoute(fastify, '/chatRecord', '/ui/chatRecord', pageHandler)
}
