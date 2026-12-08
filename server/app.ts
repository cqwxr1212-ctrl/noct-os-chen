import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { extname, join as joinPath, normalize, resolve, sep } from 'node:path'
import { config, readApiFormat } from './config.ts'
import { broadcast, subscribeEvents } from './notify.ts'
import type { EventPayload } from './notify.ts'
import { testConnection, LlmError, llmDebugLog, llmQueueStats } from './llm.ts'
import { publicConfig, saveRuntime, currentConfig } from './settings.ts'
import {
  listMails,
  markRead,
  deleteMail,
  generateMail,
  saveCharacter,
  publicCharacter,
  updateMailSettings,
  recentLettersText,
} from './mail.ts'
import {
  listBooks,
  activateBook,
  deleteBook,
  getBookState,
  setUserPos,
  addUserNote,
  deleteNote,
  markNotesRead,
  tick,
  buildMailContext,
} from './reading.ts'
import { peekInbox, scanInbox } from './book-inbox.ts'
import { getTodayMemo } from './memo.ts'
import {
  musicStatus,
  pickForToday,
  play as playMusic,
  stop as stopMusic,
  ensureRecommendation,
  markRecommendationSeen,
  setPrefs,
  suggestCharPrefs,
  nowPlayingEnabled,
  setNowPlayingEnabled,
  nowPlayingSource,
  setNowPlayingSource,
} from './music.ts'
import { readNowPlaying, availableSources } from './nowplaying.ts'
import { setLettersProvider, setSharedProvider } from './prompt.ts'
import type { ChatPayload } from './prompt.ts'
import { sharedContextPick } from './shared-memory.ts'
import { traceOf } from './actions.ts'
import type { ActionKind } from './actions.ts'
import { readEvents } from './events.ts'
import { runExtraction } from './extract.ts'
import { listJournal, markJournalRead, generateDiary, generateDream } from './journal.ts'
import { gameSummaries } from './games.ts'
import { gomokuDevForceComment, gomokuDevForceMove, gomokuMove, gomokuResign, gomokuStart, gomokuStatus } from './gomoku.ts'
import { ludoDevForceMove, ludoGiveup, ludoMove, ludoRoll, ludoStart, ludoStatus } from './ludo.ts'
import {
  battleshipDevForceMove,
  battleshipFire,
  battleshipGiveup,
  battleshipReshuffle,
  battleshipStart,
  battleshipStatus,
} from './battleship.ts'
import { quizAnswer, quizDevForceComment, quizGiveup, quizStart, quizStatus } from './quiz.ts'
import { deleteRoleplayHistory, listRoleplayHistory } from './roleplay-history.ts'
import { roleplayCardCatalog, roleplayChoose, roleplayEnd, roleplayStart, roleplayStatus } from './roleplay.ts'
import { allFacts, CATEGORY_LABEL, clearAllFacts, deleteFact, renderFacts } from './facts.ts'
import { allCardEntries, cardEnabled, clearCard, deleteCardEntry, setCardEnabled } from './plates.ts'
import {
  activeLoops,
  ackPulses,
  ackReply,
  agentSnapshot,
  availability,
  busyUntil,
  dayPlanText,
  getTurn,
  observeIncoming,
  openTurn,
  pendingPulses,
  pendingReplies,
  forgetLoop,
  presence,
  recentChat,
  replyByMessageId,
  syncTimeline,
  takePending,
  timeline,
  touchUser,
  wipeMemory,
} from './agent.ts'
import { kickTurns } from './turn.ts'
import { poke, pulseStatus, setPulseSettings } from './pulse.ts'
import { subscribe, unsubscribe, vapidPublicKey } from './push.ts'
import { generateMailReply, replyToMail, setMailContextProvider, setMailGateProvider } from './mail.ts'
import {
  getCard,
  importCardFromBase64,
  saveCard,
  type CharacterCard,
} from './card.ts'
import {
  addEntries,
  deleteEntry,
  listEntries,
  updateEntry,
  type WorldEntryInput,
} from './worldbook.ts'
import { timeContext } from './time.ts'
import { clearSyncDoc, getSyncDoc, mergeSyncDoc, replaceSyncDoc } from './sync.ts'

const MAX_BODY = 1_000_000

/** 启动器认领进程用：/api/healthz 回这个值才算「是 noctOS」 */
export const APP_ID = 'noct-os'
/** 同步接口要带上相册（base64 图片），单独放宽 */
const MAX_SYNC_BODY = 32_000_000

function cors(res: ServerResponse) {
  res.setHeader('Access-Control-Allow-Origin', config.corsOrigin)
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
}

function json(res: ServerResponse, status: number, body: unknown) {
  cors(res)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function readBody(req: IncomingMessage, maxBytes = MAX_BODY): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(new LlmError('请求体过大', 413))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function parse<T>(raw: string): T {
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new LlmError('请求体不是合法 JSON', 400)
  }
}

/** 请求体可选的路由用：空 body 当作没传 */
function parseOpt<T>(raw: string): T | undefined {
  return raw.trim() ? parse<T>(raw) : undefined
}

function validateChat(payload: ChatPayload) {
  if (!payload?.character?.persona) throw new LlmError('缺少 character.persona', 400)
  if (!Array.isArray(payload.messages)) throw new LlmError('缺少 messages', 400)
}

/**
 * 收到消息后压多久再开口。
 *
 * 她连发几条时，第一条不该立刻换来一句回复 —— 那等于逼她「发一句等一句」。
 * 每条新消息都把 dueAt 往后推，最后一条之后安静这么久才生成，
 * 于是几条话会被当成一段说完的话来答。上限在 openTurn 里（MERGE_WINDOW）。
 */
const REPLY_DEBOUNCE_MS = 8_000

/**
 * 睡着的抖动：醒来那一刻不该精确到秒，否则「他每次都刚好在 7:30 回」。
 * 0–90s 均匀分布，落在醒来之后。
 */
const WAKE_JITTER_MS = 90_000

/**
 * 这条消息该压到什么时候才生成。
 *
 * 醒着：安静 REPLY_DEBOUNCE_MS 就开口（阶段②的合并窗口）。
 * 睡着：压到醒来之后 —— 手机在枕头边响，人不会回；回也是第二天早上那句
 * 「刚看到」。所以 dueAt 直接推到 busyUntil()（= wakeAt）再加一点抖动，
 * 她半夜发的一串话，到早上会自然合成一轮来答。
 */
function replyDueAt(now = Date.now()): { dueAt: number; wokeAt?: number } {
  const p = presence(new Date(now))
  // 不在线：消息先搁着，等他忙完（或睡醒）再一起看，跟睡着是同一套处理
  if (!p.online) {
    const back = p.until ?? busyUntil(new Date(now)) ?? now + REPLY_DEBOUNCE_MS
    const dueAt = Math.max(back, now + REPLY_DEBOUNCE_MS) + Math.round(Math.random() * WAKE_JITTER_MS)
    return { dueAt, wokeAt: back }
  }
  if (availability(new Date(now)) !== 'sleeping') return { dueAt: now + REPLY_DEBOUNCE_MS }
  const wake = busyUntil(new Date(now)) ?? now + REPLY_DEBOUNCE_MS
  const dueAt = Math.max(wake, now + REPLY_DEBOUNCE_MS) + Math.round(Math.random() * WAKE_JITTER_MS)
  // 睡着时收到的消息：把醒来时刻一并带下去，生成时提示词才知道「这是刚醒看到的」
  return { dueAt, wokeAt: wake }
}

/**
 * 收到消息：登记一个待生成的轮次，立刻回 202。
 * 正文由 turn.ts 在后台生成、进补发队列，前端在轮次事件后读取 /api/turn/:id。
 * 从此「他什么时候回」是服务端的事，不再被这条请求的往返绑死。
 */
async function handleChat(req: IncomingMessage, res: ServerResponse) {
  const payload = parse<ChatPayload>(await readBody(req))
  validateChat(payload)
  const lastUser = [...payload.messages].reverse().find((m) => m.role === 'user')
  // 收到即记账：活跃时间、情绪。生成可能还要等一会儿，
  // 但「她来过」这件事不能等到那时候才算数。
  // 抽取计数不在这里加 —— 一轮要等回复真的生成出来才算（见 turn.ts 的 noteExchange）
  if (lastUser) observeIncoming(lastUser.content, lastUser.createdAt ?? Date.now())
  const { dueAt, wokeAt } = replyDueAt()
  const turn = openTurn(payload, dueAt, wokeAt)
  kickTurns()
  json(res, 202, { turnId: turn.id, affection: agentSnapshot().affection })
}

/**
 * 一个轮次的状态。前端只在首次、轮次事件、SSE 重连或回到前台时读取：
 * pending → 未读；generating → 已读（他在输入了）；done → 把正文交回去；
 * error → 显示重试。done 的正文从补发队列里取，ack 之后就查不到了，
 * 那种情况前端本来也已经从 /api/chat/replies 拿到过内容。
 */
function handleTurnStatus(res: ServerResponse, id: string) {
  const turn = getTurn(id)
  if (!turn) throw new LlmError('没有这个轮次', 404)
  const base = {
    turnId: turn.id,
    status: turn.status,
    startedAt: turn.startedAt,
    deliverAt: turn.deliverAt,
  }
  if (turn.status === 'error') {
    json(res, 200, { ...base, error: turn.error })
    return
  }
  if (turn.status !== 'done' || !turn.messageId) {
    json(res, 200, base)
    return
  }
  const reply = replyByMessageId(turn.messageId)
  json(res, 200, {
    ...base,
    content: reply?.content ?? '',
    messageId: turn.messageId,
    actions: reply?.actions ?? [],
    ...(reply?.thinking ? { thinking: reply.thinking } : {}),
    affection: agentSnapshot().affection,
  })
}

/** 前端把回复渲染出来了就回执：从待恢复队列里销账，免得下次打开又冒出来 */
async function handleChatAck(req: IncomingMessage, res: ServerResponse) {
  const payload = parse<{ messageIds?: string[] }>(await readBody(req))
  const ids = Array.isArray(payload?.messageIds)
    ? payload.messageIds.filter((x): x is string => typeof x === 'string' && !!x.trim())
    : []
  if (!ids.length) throw new LlmError('缺少 messageIds', 400)
  json(res, 200, { ok: true, acked: ids.reduce((n, id) => n + (ackReply(id) ? 1 : 0), 0) })
}

/** 前端把主动消息写入聊天后回执：从待投递队列销账。 */
async function handlePulseAck(req: IncomingMessage, res: ServerResponse) {
  const payload = parse<{ messageIds?: string[] }>(await readBody(req))
  const ids = Array.isArray(payload?.messageIds)
    ? [...new Set(payload.messageIds.filter((x): x is string => typeof x === 'string' && !!x.trim()))]
    : []
  if (!ids.length) throw new LlmError('缺少 messageIds', 400)
  json(res, 200, { ok: true, acked: ackPulses(ids) })
}

/**
 * 那些「他说了但前端没渲染出来」的回复。
 * 只读不删 —— 前端落地成气泡后再调 /api/chat/ack，中途再挂一次也还能再取。
 * 两种场景共用它：① 请求成功但组件已卸载（前端知道 messageId）；② 页面整个没了
 * （前端连 messageId 都不知道，只能整份捞一遍，靠气泡 id 去重）。
 */
function handleChatReplies(res: ServerResponse) {
  const replies = pendingReplies().map((m) => ({
    content: m.content,
    messageId: m.messageId ?? m.id,
    createdAt: m.createdAt,
    actions: m.actions ?? [],
    ...(m.thinking ? { thinking: m.thinking } : {}),
  }))
  json(res, 200, { replies })
}

interface SummarizePayload {
  previous?: string
  messages: { role: 'user' | 'assistant'; content: string }[]
  model?: string
}

/** 兼容旧客户端：同步跑一次事实抽取，把渲染后的事实库当「记忆」返回。 */
async function handleSummarize(req: IncomingMessage, res: ServerResponse) {
  const payload = parse<SummarizePayload>(await readBody(req))
  if (!Array.isArray(payload.messages)) throw new LlmError('缺少 messages', 400)

  await runExtraction(payload.messages)
  const memory = renderFacts(allFacts())
  json(res, 200, { memory, loops: 0 })
}

interface ConfigPayload {
  baseUrl?: string
  apiKey?: string
  model?: string
  apiFormat?: string
}

async function handleSaveConfig(req: IncomingMessage, res: ServerResponse) {
  const payload = parse<ConfigPayload>(await readBody(req))
  saveRuntime({
    ...payload,
    apiFormat: payload.apiFormat ? readApiFormat(payload.apiFormat) : undefined,
  })
  json(res, 200, publicConfig())
}

async function handleTestConfig(req: IncomingMessage, res: ServerResponse) {
  const payload = parse<ConfigPayload>(await readBody(req))
  const current = currentConfig()
  const requestedBaseUrl = payload.baseUrl?.trim() || current.baseUrl
  const apiKey = payload.apiKey?.trim()
  if (!apiKey) {
    let sameOrigin = false
    try {
      sameOrigin = new URL(requestedBaseUrl).origin === new URL(current.baseUrl).origin
    } catch {
      sameOrigin = false
    }
    if (!sameOrigin) {
      throw new LlmError('测试新的服务地址时必须同时提供该服务的 API key', 400)
    }
  }
  const reply = await testConnection({
    baseUrl: requestedBaseUrl,
    apiKey: apiKey || current.apiKey,
    model: payload.model?.trim() || current.model,
    apiFormat: payload.apiFormat ? readApiFormat(payload.apiFormat) : current.apiFormat,
  })
  json(res, 200, { ok: true, reply })
}

/** 心跳间隔：比任何代理的空闲超时都短，免得连接被中间层悄悄掐掉 */
const SSE_PING_MS = 25_000

/**
 * SSE：一条长连接，服务端状态一变就推一条 `event: <topic>`。
 * 前端收到后只重取对应的那一小块，不再定时轮询。
 *
 * 连上就算「她出现了」（touchUser），所以前端不用再单独发心跳。
 */
function handleEvents(req: IncomingMessage, res: ServerResponse) {
  cors(res)
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // 关掉 nginx 一类反代的缓冲，否则事件会攒着不发
    'X-Accel-Buffering': 'no',
  })
  res.flushHeaders?.()
  // 先写一段注释把响应头冲出去，EventSource 才会立刻进入 open 状态
  res.write(': connected\n\n')

  touchUser()

  const send = (topic: string, payload: EventPayload) => {
    res.write(`event: ${topic}\ndata: ${JSON.stringify(payload)}\n\n`)
  }
  const unsubscribe = subscribeEvents(send)
  const ping = setInterval(() => res.write(': ping\n\n'), SSE_PING_MS)

  const cleanup = () => {
    clearInterval(ping)
    unsubscribe()
  }
  req.on('close', cleanup)
  res.on('close', cleanup)
  res.on('error', cleanup)
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  // 手机装本地 CA 用：iOS 只认 application/x-x509-ca-cert，别的类型不弹安装
  '.cer': 'application/x-x509-ca-cert',
  '.crt': 'application/x-x509-ca-cert',
  '.pem': 'application/x-x509-ca-cert',
}

/** 带 hash 的构建产物可以长缓存，其余（index.html / sw.js / manifest）每次都要回源 */
function isHashedAsset(pathname: string) {
  // Vite 产物形如 /assets/index-CQSNPesI.js：名字-哈希.扩展名
  return pathname.startsWith('/assets/') && /-[0-9a-zA-Z_-]{8,}\.[a-z0-9]+$/i.test(pathname)
}

function sendFile(req: IncomingMessage, res: ServerResponse, file: string, pathname: string) {
  const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream'
  res.writeHead(200, {
    'Content-Type': type,
    'Cache-Control': isHashedAsset(pathname)
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  createReadStream(file).pipe(res)
}

/**
 * 托管 dist/ 里的前端。返回 true 表示这个请求已经处理掉了。
 *
 * 关掉（SERVE_STATIC=0）或 dist/ 不存在时返回 false，请求继续走 API 路由，
 * 最后落到 404 —— 这样开发期（Vite 自己 serve 前端）和前后端分开部署都不受影响。
 */
function serveStatic(req: IncomingMessage, res: ServerResponse, url: string): boolean {
  if (!config.serveStatic) return false
  if (req.method !== 'GET' && req.method !== 'HEAD') return false

  const root = config.staticDir
  const indexFile = joinPath(root, 'index.html')
  if (!existsSync(indexFile)) return false

  const pathname = decodeURIComponent(url.split('?')[0].split('#')[0])
  // 先去掉开头的斜杠再 normalize：normalize('/../x') 会保留前导 '..'，
  // 而 normalize('../x') 会把它吃掉，顺序反了就能穿越出 dist/
  const rel = normalize(pathname.replace(/^[/\\]+/, ''))
  const file = joinPath(root, rel)
  // 目录穿越防护：拼出来的路径必须还在 dist/ 里
  if (file !== root && !file.startsWith(root + sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Forbidden')
    return true
  }

  if (rel && existsSync(file) && statSync(file).isFile()) {
    sendFile(req, res, file, pathname)
    return true
  }

  // 没有扩展名的路径当作前端路由，回 index.html（PWA 刷新子页面不 404）
  if (!extname(rel)) {
    sendFile(req, res, indexFile, '/index.html')
    return true
  }

  return false
}

/**
 * 手机装本地 CA 用：把 public/ 里的根证书按固定路径发出去。
 *
 * 为什么不让 serveStatic 顺手托管：手机第一次访问时还没信任这张证书，
 * 浏览器会先弹「连接不安全」，用户得先点「继续访问」才能下载——而 serveStatic
 * 只认 dist/，public/ 里的东西要等构建才进去。这里直接读 public/，
 * 开发期（Vite 跑前端、后端只跑 API）也能下载。
 *
 * 只发这一个文件，路径写死，不接受任何参数，所以没有穿越风险。
 */
const CA_ROUTE = '/noct-os-rootCA.cer'
const CA_FILE = resolve(process.cwd(), 'public', 'noct-os-rootCA.cer')

function serveRootCa(req: IncomingMessage, res: ServerResponse, url: string): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false
  if (url.split('?')[0] !== CA_ROUTE) return false
  if (!existsSync(CA_FILE)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('没有找到根证书：先按 docs/手机访问与HTTPS.md 生成 public/noct-os-rootCA.cer')
    return true
  }
  res.writeHead(200, {
    'Content-Type': 'application/x-x509-ca-cert',
    'Content-Disposition': 'attachment; filename="noct-os-rootCA.cer"',
    'Cache-Control': 'no-cache',
  })
  if (req.method === 'HEAD') {
    res.end()
    return true
  }
  createReadStream(CA_FILE).pipe(res)
  return true
}

export function createApiServer() {
  return createServer(handleRequest)
}

async function handleRequest(req: IncomingMessage, res: ServerResponse) {
  const url = req.url ?? '/'

  // 根证书下载：手机装 CA 用，开发期和生产期都要有
  if (serveRootCa(req, res, url)) return

  // 非 /api 的请求交给前端静态文件（生产模式一个进程跑完整应用）
  if (!url.startsWith('/api/') && url !== '/api') {
    if (serveStatic(req, res, url)) return
  }

  if (req.method === 'OPTIONS') {
    cors(res)
    res.writeHead(204)
    res.end()
    return
  }

  if (req.method === 'GET' && url === '/api/health') {
    json(res, 200, {
      ok: true,
      configured: Boolean(currentConfig().apiKey),
      model: currentConfig().model,
    })
    return
  }

  // 启动器（scripts/start.mjs）靠它确认「这个端口上跑的是不是 noctOS」，
  // 免得把别人的服务当成自己的、或者把已经在跑的自己又拉一遍。
  if (req.method === 'GET' && url === '/api/healthz') {
    json(res, 200, { app: APP_ID, pid: process.pid, port: config.port })
    return
  }

  if (req.method === 'GET' && url === '/api/config') {
    json(res, 200, publicConfig())
    return
  }

    try {
      if (req.method === 'POST' && url === '/api/chat') {
        await handleChat(req, res)
        return
      }
      if (req.method === 'POST' && url === '/api/chat/ack') {
        await handleChatAck(req, res)
        return
      }
      if (req.method === 'POST' && url === '/api/pulse/ack') {
        await handlePulseAck(req, res)
        return
      }
      if (req.method === 'GET' && url.startsWith('/api/chat/replies')) {
        handleChatReplies(res)
        return
      }
      if (req.method === 'GET' && url.startsWith('/api/turn/')) {
        handleTurnStatus(res, decodeURIComponent(url.slice('/api/turn/'.length).split('?')[0]))
        return
      }
      if (req.method === 'POST' && url === '/api/summarize') {
        await handleSummarize(req, res)
        return
      }
      if (req.method === 'POST' && url === '/api/config') {
        await handleSaveConfig(req, res)
        return
      }
      if (req.method === 'POST' && url === '/api/config/test') {
        await handleTestConfig(req, res)
        return
      }

      // ---- 来信 ----
      if (req.method === 'GET' && url === '/api/mail') {
        json(res, 200, listMails())
        return
      }
      if (req.method === 'GET' && url === '/api/mail/character') {
        json(res, 200, { character: publicCharacter() })
        return
      }
      if (req.method === 'POST' && url === '/api/mail/character') {
        const payload = parse<{ character?: ChatPayload['character'] }>(await readBody(req))
        if (!payload?.character?.persona) throw new LlmError('缺少 character', 400)
        saveCharacter(payload.character)
        json(res, 200, { ok: true })
        return
      }
      // —— 角色卡 ——
      if (req.method === 'GET' && url === '/api/character') {
        json(res, 200, { card: getCard() })
        return
      }
      if (req.method === 'POST' && url === '/api/character') {
        const payload = parse<Partial<CharacterCard>>(await readBody(req))
        if (!payload) throw new LlmError('缺少角色卡', 400)
        json(res, 200, { card: saveCard(payload) })
        return
      }
      if (req.method === 'POST' && url === '/api/character/import') {
        // PNG 角色卡转 base64 后可能比较大，这条路由放宽到 16MB
        const payload = parse<{ filename?: string; base64?: string }>(await readBody(req, 16_000_000))
        if (!payload?.base64) throw new LlmError('缺少文件内容', 400)
        const result = importCardFromBase64(payload.filename ?? 'card.json', payload.base64)
        json(res, 200, result)
        return
      }
      // —— 客户端数据镜像与多端聊天同步 ——
      if (req.method === 'GET' && url === '/api/sync') {
        json(res, 200, { state: getSyncDoc() })
        return
      }
      if (req.method === 'POST' && url === '/api/sync') {
        // 相册是 base64，整包可能远超默认 1MB 上限
        const payload = parse<Record<string, unknown>>(await readBody(req, MAX_SYNC_BODY))
        if (!payload || typeof payload !== 'object') throw new LlmError('缺少同步数据', 400)
        const previousChat = JSON.stringify(getSyncDoc().chat)
        const state = mergeSyncDoc(payload)
        if (payload.chat !== undefined && JSON.stringify(state.chat) !== previousChat) {
          broadcast('sync', { sections: ['chat'] })
        }
        json(res, 200, { state })
        return
      }
      if (req.method === 'POST' && url === '/api/sync/clear') {
        json(res, 200, { state: clearSyncDoc() })
        return
      }
      if (req.method === 'POST' && url === '/api/sync/replace') {
        // 导入备份：整包覆盖，不走 mergeChat（否则旧消息会混进来）
        const payload = parse<Record<string, unknown>>(await readBody(req, MAX_SYNC_BODY))
        if (!payload || typeof payload !== 'object') throw new LlmError('缺少同步数据', 400)
        const state = replaceSyncDoc(payload)
        broadcast('sync', { sections: ['chat'] })
        json(res, 200, { state })
        return
      }
      // —— 世界书 ——
      if (req.method === 'GET' && url === '/api/worldbook') {
        json(res, 200, { entries: listEntries() })
        return
      }
      if (req.method === 'POST' && url === '/api/worldbook/entry') {
        const payload = parse<{ id?: string } & WorldEntryInput>(await readBody(req))
        if (!payload) throw new LlmError('缺少条目', 400)
        if (payload.id) {
          const updated = updateEntry(payload.id, payload)
          if (!updated) throw new LlmError('条目不存在', 404)
          json(res, 200, { entry: updated })
        } else {
          if (!payload.content?.trim()) throw new LlmError('条目内容为空', 400)
          const added = addEntries([payload])
          if (!added) throw new LlmError('内容重复，未添加', 409)
          json(res, 200, { entries: listEntries() })
        }
        return
      }
      if (req.method === 'POST' && url === '/api/worldbook/delete') {
        const payload = parse<{ id?: string }>(await readBody(req))
        if (!payload?.id) throw new LlmError('缺少 id', 400)
        json(res, 200, { ok: deleteEntry(payload.id) })
        return
      }
      if (req.method === 'POST' && url === '/api/mail/read') {
        const payload = parse<{ ids?: string[] }>(await readBody(req))
        json(res, 200, { mails: markRead(Array.isArray(payload.ids) ? payload.ids : []) })
        return
      }
      if (req.method === 'POST' && url === '/api/mail/delete') {
        const payload = parse<{ id?: string }>(await readBody(req))
        if (!payload?.id) throw new LlmError('缺少 id', 400)
        json(res, 200, { mails: deleteMail(payload.id) })
        return
      }
      if (req.method === 'POST' && url === '/api/mail/settings') {
        const payload = parse<{ enabled?: boolean; minHours?: number; maxHours?: number }>(
          await readBody(req),
        )
        json(res, 200, { settings: updateMailSettings(payload) })
        return
      }
      if (req.method === 'POST' && url === '/api/mail/generate') {
        const mail = await generateMail()
        json(res, 200, { mail, ...listMails() })
        return
      }
      if (req.method === 'POST' && url === '/api/mail/reply') {
        const payload = parse<{ id?: string; text?: string }>(await readBody(req))
        if (!payload?.id || !payload?.text) throw new LlmError('缺少 id 或 text', 400)
        json(res, 200, { mail: replyToMail(payload.id, payload.text) })
        return
      }
      if (req.method === 'POST' && url === '/api/mail/reply/generate') {
        const payload = parse<{ id?: string }>(await readBody(req))
        if (!payload?.id) throw new LlmError('缺少 id', 400)
        json(res, 200, { mail: await generateMailReply(payload.id) })
        return
      }

      // ---- 实时事件流（SSE）：状态一变就推一条，前端不用再轮询 ----
      if (req.method === 'GET' && url === '/api/events') {
        handleEvents(req, res)
        return
      }

      // ---- 调试日志：闸门最近在干什么 ----
      // 只读、只给本机看。请求正文里有她的人设和你的聊天记录，所以这里
      // 只回「谁、什么时候、成没成、为什么」，不回内容。
      if (req.method === 'GET' && url === '/api/debug/llm') {
        json(res, 200, {
          at: Date.now(),
          queue: llmQueueStats(),
          entries: llmDebugLog(),
        })
        return
      }

      // ---- 他的状态：时间感知、好感度、待投递的主动消息 ----
      if (req.method === 'GET' && url === '/api/agent') {
        json(res, 200, agentSnapshot())
        return
      }
      if (req.method === 'POST' && url === '/api/agent/heartbeat') {
        touchUser()
        json(res, 200, { ok: true })
        return
      }
      if (req.method === 'POST' && url === '/api/agent/timeline') {
        const payload = parse<{
          anniversaries?: { id: string; title: string; date: number; yearly: boolean; kind?: 'anniversary' | 'event' }[]
          togetherSince?: number
        }>(await readBody(req))
        syncTimeline(payload ?? {})
        json(res, 200, { ok: true })
        return
      }

      // ---- 记忆管理：查看 / 删除长期事实与心结 ----
      if (req.method === 'GET' && url === '/api/memory') {
        json(res, 200, {
          facts: allFacts().map((f) => ({
            id: f.id,
            text: f.text,
            category: f.category,
            categoryLabel: CATEGORY_LABEL[f.category],
            updatedAt: f.updatedAt,
          })),
          loops: activeLoops().map((l) => ({
            id: l.id,
            text: l.text,
            dueAt: l.dueAt,
            expiresAt: l.expiresAt,
            nudge: l.nudge,
          })),
          card: allCardEntries().map((e) => ({
            id: e.id,
            text: e.text,
            firstLearnedAt: e.firstLearnedAt,
            sourceCount: e.sourceCount,
          })),
          cardEnabled: cardEnabled(),
        })
        return
      }
      if (req.method === 'POST' && url === '/api/memory/card/enabled') {
        const payload = parse<{ enabled?: boolean }>(await readBody(req))
        if (typeof payload?.enabled !== 'boolean') throw new LlmError('缺少 enabled', 400)
        json(res, 200, { enabled: setCardEnabled(payload.enabled) })
        return
      }
      if (req.method === 'POST' && url === '/api/memory/card/delete') {
        const payload = parse<{ id?: string }>(await readBody(req))
        if (!payload?.id) throw new LlmError('缺少 id', 400)
        json(res, 200, { ok: deleteCardEntry(payload.id) })
        return
      }
      if (req.method === 'POST' && url === '/api/memory/facts/delete') {
        const payload = parse<{ id?: string }>(await readBody(req))
        if (!payload?.id) throw new LlmError('缺少 id', 400)
        json(res, 200, { ok: deleteFact(payload.id) })
        return
      }
      if (req.method === 'POST' && url === '/api/memory/loops/delete') {
        const payload = parse<{ id?: string }>(await readBody(req))
        if (!payload?.id) throw new LlmError('缺少 id', 400)
        forgetLoop(payload.id, { silent: true })
        json(res, 200, { ok: true })
        return
      }
      if (req.method === 'POST' && url === '/api/memory/wipe') {
        clearAllFacts()
        clearCard()
        wipeMemory()
        json(res, 200, { ok: true })
        return
      }
      if (req.method === 'GET' && url === '/api/pulse') {
        json(res, 200, pulseStatus())
        return
      }
      if (req.method === 'POST' && url === '/api/pulse/settings') {
        const payload = parse<Record<string, unknown>>(await readBody(req))
        json(res, 200, { settings: setPulseSettings(payload as never) })
        return
      }
      if (req.method === 'POST' && url === '/api/pulse/poke') {
        json(res, 200, await poke())
        return
      }
      // ---- 一起听歌（拟真层）：进度按真实时间现算，前端不轮询 ----
      if (req.method === 'GET' && url === '/api/music') {
        // 今日推荐懒生成：只有打开音乐 App 才会走到这里，不跑定时器、不推送
        await ensureRecommendation()
        json(res, 200, musicStatus())
        return
      }
      if (req.method === 'POST' && url === '/api/music/seen') {
        markRecommendationSeen()
        json(res, 200, musicStatus())
        return
      }
      if (req.method === 'POST' && url === '/api/music/prefs') {
        const payload = parse<{ user?: unknown; char?: unknown }>(await readBody(req))
        setPrefs({ user: payload?.user, char: payload?.char })
        json(res, 200, musicStatus())
        return
      }
      if (req.method === 'POST' && url === '/api/music/prefs/suggest') {
        // 按人设生成一份初始偏好；不落盘，等用户确认后再 POST /api/music/prefs
        json(res, 200, { char: await suggestCharPrefs() })
        return
      }
      if (req.method === 'POST' && url === '/api/music/play') {
        const payload = parse<{ title?: string; artist?: string; durationMs?: number; note?: string; by?: 'char' | 'user' }>(
          await readBody(req),
        )
        try {
          playMusic(
            { title: payload?.title ?? '', artist: payload?.artist ?? '', durationMs: payload?.durationMs, note: payload?.note },
            payload?.by === 'user' ? 'user' : 'char',
          )
        } catch (e) {
          throw new LlmError(e instanceof Error ? e.message : '点歌失败', 400)
        }
        json(res, 200, musicStatus())
        return
      }
      if (req.method === 'POST' && url === '/api/music/stop') {
        stopMusic()
        json(res, 200, musicStatus())
        return
      }
      if (req.method === 'POST' && url === '/api/music/pick') {
        pickForToday()
        json(res, 200, musicStatus())
        return
      }
      // ---- 桌面播放器：只在打开首页时查一次，不轮询 ----
      if (req.method === 'GET' && url === '/api/music/nowplaying') {
        // 开关关着就完全不 fork 进程，直接告诉前端「没有」
        if (!nowPlayingEnabled()) {
          json(res, 200, { enabled: false, source: nowPlayingSource(), sources: availableSources(), nowPlaying: null })
          return
        }
        const source = nowPlayingSource()
        json(res, 200, {
          enabled: true,
          source,
          sources: availableSources(),
          nowPlaying: await readNowPlaying(source),
        })
        return
      }
      if (req.method === 'POST' && url === '/api/music/nowplaying') {
        const payload = parse<{ enabled?: boolean; source?: unknown }>(await readBody(req))
        if (payload?.source !== undefined) {
          json(res, 200, { source: setNowPlayingSource(payload.source), sources: availableSources() })
          return
        }
        if (typeof payload?.enabled !== 'boolean') throw new LlmError('缺少 enabled', 400)
        json(res, 200, { enabled: setNowPlayingEnabled(payload.enabled) })
        return
      }
      if (req.method === 'GET' && url === '/api/pulse/pending') {
        touchUser()
        json(res, 200, { messages: takePending() })
        return
      }
      if (req.method === 'GET' && url === '/api/pulse/queue') {
        touchUser()
        json(res, 200, { messages: pendingPulses() })
        return
      }

      // ---- 他的日记（夜间任务）：只读，解锁时间由服务端把关 ----
      if (req.method === 'GET' && url === '/api/journal') {
        json(res, 200, listJournal())
        return
      }
      if (req.method === 'POST' && url === '/api/journal/read') {
        const payload = parse<{ ids?: string[] }>(await readBody(req))
        markJournalRead(payload?.ids ?? [])
        json(res, 200, listJournal())
        return
      }
      // 开发/调试用：立刻生成一篇（跳过频率闸门，解锁规则照常）
      if (req.method === 'POST' && url === '/api/journal/dev-generate') {
        const payload = parse<{ kind?: string }>(await readBody(req))
        const entry =
          payload?.kind === 'dream' ? await generateDream() : await generateDiary()
        json(res, 200, { entry, ...listJournal() })
        return
      }

      // 游戏文件夹：每款游戏的战绩/在局状态，全部从事件流汇总，服务端不存棋盘
      if (req.method === 'GET' && url === '/api/games') {
        json(res, 200, { games: gameSummaries() })
        return
      }

      // ---- 五子棋：棋盘在服务端，客户端只是显示器 ----
      if (req.method === 'GET' && url === '/api/gomoku') {
        json(res, 200, gomokuStatus())
        return
      }
      if (req.method === 'POST' && url === '/api/gomoku/start') {
        const payload = parse<{ first?: unknown }>(await readBody(req))
        const raw = payload?.first ?? 'me'
        if (raw !== 'me' && raw !== 'him') {
          json(res, 400, { error: '先手选择只能是 me 或 him' })
          return
        }
        const r = gomokuStart(raw)
        json(res, r.ok ? 200 : 409, r.ok ? r.view : { error: r.error })
        return
      }
      if (req.method === 'POST' && url === '/api/gomoku/move') {
        const payload = parse<{ x?: number; y?: number }>(await readBody(req))
        const x = payload?.x
        const y = payload?.y
        if (typeof x !== 'number' || typeof y !== 'number' || !Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= 15 || y < 0 || y >= 15) {
          json(res, 400, { error: '坐标不合法' })
          return
        }
        const r = gomokuMove(x, y)
        json(res, r.ok ? 200 : 409, r.ok ? r.view : { error: r.error })
        return
      }
      if (req.method === 'POST' && url === '/api/gomoku/resign') {
        const r = gomokuResign()
        json(res, r.ok ? 200 : 409, r.ok ? r.view : { error: r.error })
        return
      }
      // 开发/调试用：不等他的「思考时间」，立刻让他落一手
      if (req.method === 'POST' && url === '/api/gomoku/dev-force-move') {
        const moved = await gomokuDevForceMove()
        json(res, 200, { moved, ...gomokuStatus() })
        return
      }
      // 开发/调试用：跳过触发概率，立刻让他吐槽一句
      if (req.method === 'POST' && url === '/api/gomoku/dev-force-comment') {
        const queued = gomokuDevForceComment()
        json(res, 200, { queued, ...gomokuStatus() })
        return
      }

      // 了解度问答：他出题（从事实库），她答题，服务端判分，他赛后评论
      if (req.method === 'GET' && url === '/api/quiz') {
        json(res, 200, quizStatus())
        return
      }
      if (req.method === 'POST' && url === '/api/quiz/start') {
        const r = await quizStart()
        json(res, r.ok ? 200 : 409, r.ok ? r.view : { error: r.error })
        return
      }
      if (req.method === 'POST' && url === '/api/quiz/answer') {
        const payload = parse<{ qIndex?: number; choice?: number }>(await readBody(req))
        const qIndex = payload?.qIndex
        const choice = payload?.choice
        if (typeof qIndex !== 'number' || typeof choice !== 'number' || !Number.isInteger(qIndex) || !Number.isInteger(choice)) {
          json(res, 400, { error: '参数不合法' })
          return
        }
        const r = quizAnswer(qIndex, choice)
        json(res, r.ok ? 200 : 409, r.ok ? r.view : { error: r.error })
        return
      }
      if (req.method === 'POST' && url === '/api/quiz/giveup') {
        const r = quizGiveup()
        json(res, r.ok ? 200 : 409, r.ok ? r.view : { error: r.error })
        return
      }
      // 开发/调试用：不等他的「酝酿时间」，立刻让他写赛后评论
      if (req.method === 'POST' && url === '/api/quiz/dev-force-comment') {
        const delivered = await quizDevForceComment()
        json(res, 200, { delivered, ...quizStatus() })
        return
      }

      // 飞行棋：服务端骰子（可回放、不能赖账），异步对局，一局可以摆好几天
      if (req.method === 'GET' && url === '/api/ludo') {
        json(res, 200, ludoStatus())
        return
      }
      if (req.method === 'POST' && url === '/api/ludo/start') {
        const r = ludoStart()
        json(res, r.ok ? 200 : 409, r.ok ? r.view : { error: r.error })
        return
      }
      if (req.method === 'POST' && url === '/api/ludo/roll') {
        const r = ludoRoll()
        json(res, r.ok ? 200 : 409, r.ok ? r.view : { error: r.error })
        return
      }
      if (req.method === 'POST' && url === '/api/ludo/move') {
        const payload = parse<{ piece?: number }>(await readBody(req))
        const piece = payload?.piece
        if (typeof piece !== 'number' || !Number.isInteger(piece)) {
          json(res, 400, { error: '参数不合法' })
          return
        }
        const r = ludoMove(piece)
        json(res, r.ok ? 200 : 409, r.ok ? r.view : { error: r.error })
        return
      }
      if (req.method === 'POST' && url === '/api/ludo/giveup') {
        const r = ludoGiveup()
        json(res, r.ok ? 200 : 409, r.ok ? r.view : { error: r.error })
        return
      }
      // 开发/调试用：不等他的「思考时间」，立刻让他走一回合
      if (req.method === 'POST' && url === '/api/ludo/dev-force-move') {
        const moved = await ludoDevForceMove()
        json(res, 200, { moved, ...ludoStatus() })
        return
      }

      // 海战棋（齐射规则）：双方每轮同时各打 SALVO 发，他的船位只留在服务端
      if (req.method === 'GET' && url === '/api/battleship') {
        json(res, 200, battleshipStatus())
        return
      }
      if (req.method === 'POST' && url === '/api/battleship/start') {
        const r = battleshipStart()
        json(res, r.ok ? 200 : 409, r.ok ? r.view : { error: r.error })
        return
      }
      if (req.method === 'POST' && url === '/api/battleship/fire') {
        const payload = parse<{ shots?: unknown }>(await readBody(req))
        const shots = payload?.shots
        if (!Array.isArray(shots) || shots.some((c) => typeof c !== 'number' || !Number.isInteger(c))) {
          json(res, 400, { error: '参数不合法' })
          return
        }
        const r = battleshipFire(shots as number[])
        json(res, r.ok ? 200 : 409, r.ok ? r.view : { error: r.error })
        return
      }
      if (req.method === 'POST' && url === '/api/battleship/reshuffle') {
        const r = battleshipReshuffle()
        json(res, r.ok ? 200 : 409, r.ok ? r.view : { error: r.error })
        return
      }
      if (req.method === 'POST' && url === '/api/battleship/giveup') {
        const r = battleshipGiveup()
        json(res, r.ok ? 200 : 409, r.ok ? r.view : { error: r.error })
        return
      }
      // 开发/调试用：不等他的「思考时间」，立刻让他回一轮炮
      if (req.method === 'POST' && url === '/api/battleship/dev-force-move') {
        const moved = await battleshipDevForceMove()
        json(res, 200, { moved, ...battleshipStatus() })
        return
      }

      // AU 短篇角色扮演：卡牌与选项由服务端校验，char 的暗选不进入公开视图
      if (req.method === 'GET' && url === '/api/roleplay/cards') {
        json(res, 200, roleplayCardCatalog())
        return
      }
      if (req.method === 'GET' && url === '/api/roleplay') {
        json(res, 200, roleplayStatus())
        return
      }
      if (req.method === 'POST' && url === '/api/roleplay/start') {
        const payload = parse<{ cards?: unknown }>(await readBody(req))
        const result = await roleplayStart(payload?.cards)
        json(res, result.ok ? 200 : 409, result.ok ? result.view : { error: result.error })
        return
      }
      if (req.method === 'POST' && url === '/api/roleplay/choose') {
        const payload = parse<{ choice?: unknown; round?: unknown }>(await readBody(req))
        const result = await roleplayChoose(payload?.choice, payload?.round)
        json(res, result.ok ? 200 : 409, result.ok ? result.view : { error: result.error })
        return
      }
      if (req.method === 'POST' && url === '/api/roleplay/end') {
        const result = await roleplayEnd()
        json(res, result.ok ? 200 : 409, result.ok ? result.view : { error: result.error })
        return
      }
      if (req.method === 'GET' && url === '/api/roleplay/history') {
        json(res, 200, { games: listRoleplayHistory() })
        return
      }
      if (req.method === 'POST' && url === '/api/roleplay/history/delete') {
        const payload = parse<{ id?: unknown }>(await readBody(req))
        if (typeof payload?.id !== 'string' || !deleteRoleplayHistory(payload.id)) {
          json(res, 409, { error: '这条记录不存在，可能已被删除' })
          return
        }
        json(res, 200, { games: listRoleplayHistory() })
        return
      }

      // 设置页的「动作记录」：直接订阅事件流里 action.* 那一段，
      //  newest-first。gated / dropped 也一并给出 —— 他「想做但没做」的
      // 也是事实，日志只说实话，不粉饰。
      if (req.method === 'GET' && url === '/api/actions/log') {
        // 事件流里的 action.* 有两种粒度：动作本身（action.memo_write）
        // 和它的结果（action.applied / action.dropped / action.gated）。
        // 结果类事件没有 SPEC 条目，单独给文案。
        const RESULT_TRACES: Record<string, string> = {
          applied: '✅ 真的改了',
          dropped: '⚪ 没改成',
          gated: '🎲 这次没动手',
        }
        const events = readEvents({ kinds: ['action'], limit: 80 })
        const entries = events
          .slice()
          .reverse()
          .map((e) => {
            const kind = e.kind.slice('action.'.length)
            const p = (e.payload ?? {}) as Record<string, unknown>
            return {
              at: e.at,
              kind,
              trace: RESULT_TRACES[kind] ?? traceOf(kind as ActionKind),
              detail:
                typeof p.body === 'string'
                  ? p.body
                  : typeof p.title === 'string'
                    ? p.title
                    : typeof p.text === 'string'
                      ? p.text
                      : typeof p.match === 'string'
                        ? p.match
                        : Array.isArray(p.kinds)
                          ? (p.kinds as string[]).join('、')
                          : '',
              ...(typeof p.applied === 'boolean' ? { applied: p.applied } : {}),
            }
          })
        json(res, 200, { entries })
        return
      }

      // ---- Web Push ----
      if (req.method === 'GET' && url === '/api/push/publickey') {
        json(res, 200, { key: vapidPublicKey() })
        return
      }
      if (req.method === 'POST' && url === '/api/push/subscribe') {
        const payload = parse<{ endpoint?: string; keys?: { p256dh?: string; auth?: string } }>(
          await readBody(req),
        )
        if (!payload?.endpoint) throw new LlmError('缺少 endpoint', 400)
        json(res, 200, { count: subscribe({ endpoint: payload.endpoint, keys: payload.keys as never }) })
        return
      }
      if (req.method === 'POST' && url === '/api/push/unsubscribe') {
        const payload = parse<{ endpoint?: string }>(await readBody(req))
        json(res, 200, { count: unsubscribe(payload?.endpoint ?? '') })
        return
      }

      // ---- 今日留言（首页备忘录小组件） ----
      if (req.method === 'GET' && url === '/api/memo') {
        json(res, 200, await getTodayMemo())
        return
      }

      // ---- 共读 ----
      if (req.method === 'GET' && url === '/api/book') {
        json(res, 200, getBookState())
        return
      }
      if (req.method === 'GET' && url === '/api/book/shelf') {
        json(res, 200, { books: listBooks(), inbox: await peekInbox() })
        return
      }
      if (req.method === 'POST' && url === '/api/book/scan') {
        const result = await scanInbox()
        if (result.outcomes.some((o) => o.ok)) void tick()
        json(res, 200, { ...result, books: listBooks() })
        return
      }
      if (req.method === 'POST' && url === '/api/book/activate') {
        const payload = parse<{ bookId?: string }>(await readBody(req))
        if (!payload?.bookId) throw new LlmError('缺少 bookId', 400)
        activateBook(payload.bookId)
        void tick()
        json(res, 200, { books: listBooks(), state: getBookState(payload.bookId) })
        return
      }
      if (req.method === 'POST' && url === '/api/book/progress') {
        const payload = parse<{ pos?: number; bookId?: string }>(await readBody(req))
        if (typeof payload?.pos !== 'number') throw new LlmError('缺少 pos', 400)
        const st = setUserPos(payload.pos, payload.bookId)
        void tick()
        json(res, 200, st)
        return
      }
      if (req.method === 'POST' && url === '/api/book/note') {
        const payload = parse<{
          chapterIndex?: number
          paraIndex?: number
          text?: string
          parentId?: string
          bookId?: string
        }>(await readBody(req))
        if (
          typeof payload?.chapterIndex !== 'number' ||
          typeof payload?.paraIndex !== 'number'
        ) {
          throw new LlmError('缺少位置信息', 400)
        }
        json(
          res,
          200,
          addUserNote(
            payload.chapterIndex,
            payload.paraIndex,
            payload.text ?? '',
            payload.parentId,
            payload.bookId,
          ),
        )
        return
      }
      if (req.method === 'POST' && url === '/api/book/read') {
        const payload = parseOpt<{ bookId?: string }>(await readBody(req))
        json(res, 200, markNotesRead(payload?.bookId))
        return
      }
      if (req.method === 'POST' && url === '/api/book/note/delete') {
        const payload = parse<{ id?: string; bookId?: string }>(await readBody(req))
        if (!payload?.id) throw new LlmError('缺少 id', 400)
        json(res, 200, deleteNote(payload.id, payload.bookId))
        return
      }
      if (req.method === 'POST' && url === '/api/book/tick') {
        await tick()
        json(res, 200, getBookState())
        return
      }
      if (req.method === 'POST' && url === '/api/book/delete') {
        const payload = parseOpt<{ bookId?: string }>(await readBody(req))
        deleteBook(payload?.bookId)
        json(res, 200, { books: listBooks(), state: getBookState() })
        return
      }
      json(res, 404, { error: 'Not Found' })
    } catch (e) {
      const status = e instanceof LlmError ? e.status : 500
      const message = e instanceof Error ? e.message : '未知错误'
      console.error('[server]', message)
      json(res, status, { error: message })
    }
}

// 邮件与聊天共用同一套时间/生活上下文（外加共读进度，否则里程碑信写不出书的内容）
setMailContextProvider(() =>
  [timeContext(), dayPlanText(), buildMailContext()].filter(Boolean).join('\n'),
)

/**
 * 只有服务端知道、又不在事件流里的事：快到的纪念日（日期派生的相对量，不是发生过的事，
 * 所以现算而不 appendEvent）。日记和梦已经进事件流了，共读进度在 mailContext 里。
 */
function mailExtras(now: number): string[] {
  const out: string[] = []
  try {
    const { anniversaries } = timeline()
    for (const a of anniversaries) {
      if (a.kind === 'event') continue
      const days = daysUntil(a.date, a.yearly, now)
      if (days !== null && days >= 0 && days <= 3) {
        out.push(`再过 ${days} 天是${a.title}`)
      }
    }
  } catch {
    /* 纪念日还没同步过来 */
  }
  return out
}

/** 距离下一次还有几天（每年重复的按今年/明年算）；不相关返回 null */
function daysUntil(date: number, yearly: boolean, now: number): number | null {
  if (!Number.isFinite(date)) return null
  const day = 86_400_000
  if (!yearly) return Math.floor((date - now) / day)
  const nowD = new Date(now)
  const d = new Date(date)
  let next = new Date(nowD.getFullYear(), d.getMonth(), d.getDate())
  if (next.getTime() < now - day) next = new Date(nowD.getFullYear() + 1, d.getMonth(), d.getDate())
  return Math.floor((next.getTime() - now) / day)
}

// 把他写过的信回灌给聊天提示词：否则信写完就只躺在信箱里，聊天里永远不会被提起
setLettersProvider(recentLettersText)

// 写信的闸门：到点了还要看「现在写合不合适」，以及有什么真事可写
setMailGateProvider(() => {
  const snap = agentSnapshot()
  const here = presence()
  return {
    availability: here.online ? snap.availability : 'busy',
    busyUntil: here.online ? (snap.busyUntil ?? null) : here.until,
    lastChatAt: Math.max(snap.lastUserAt ?? 0, snap.lastCharAt ?? 0),
    lastUserAt: snap.lastUserAt ?? 0,
    recentChat: recentChat().slice(-14).map((m) => `${m.role === 'user' ? '她' : '我'}：${m.content}`),
    extras: mailExtras(Date.now()),
  }
})

// 共同记忆回灌聊天提示词：按她这句话检索，命中才带上（检索与冷却在 shared-memory.ts）。
// 返回 {text, commit}：冷却只在装配层确认这段真的进了 prompt 之后才记。
setSharedProvider((query) => sharedContextPick(query))
