/**
 * 服务端事件流（SSE）的前端入口。
 *
 * 以前每个界面各自 setInterval 去问「变了没」，现在反过来：服务端一变就推一条，
 * 界面收到后只重取自己关心的那一小块。轮询退化成兜底保险丝（见 fallbackPollMs）。
 *
 * 一条连接全应用共用 —— EventSource 自己会重连，别为每个界面各开一条。
 */

const BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/+$/, '')

/** 服务端会推的话题；和 server/notify.ts 的 Topic 保持一致 */
export type Topic =
  | 'mail'
  | 'book'
  | 'journal'
  | 'pulse'
  | 'reply'
  | 'turn'
  | 'sync'
  | 'gomoku'
  | 'ludo'
  | 'battleship'
  | 'quiz'
  | 'roleplay'
  | 'music'

export interface EventPayload {
  /** 轮次类事件带上 turnId，前端好认领自己等的那一轮 */
  turnId?: string
  [key: string]: unknown
}

type Handler = (payload: EventPayload) => void
type ConnectionHandler = () => void

const TOPICS: Topic[] = [
  'mail',
  'book',
  'journal',
  'pulse',
  'reply',
  'turn',
  'sync',
  'gomoku',
  'ludo',
  'battleship',
  'quiz',
  'roleplay',
  'music',
]

const handlers = new Map<Topic, Set<Handler>>()
const connectionHandlers = new Set<ConnectionHandler>()
let source: EventSource | null = null
/** 连接是否活着（open 过且没 error）；兜底刷新和重连后的状态校准会用到 */
let connected = false

function dispatch(topic: Topic, payload: EventPayload) {
  const set = handlers.get(topic)
  if (!set) return
  for (const fn of set) {
    try {
      fn(payload)
    } catch (e) {
      console.error(`[events] ${topic} 处理失败：`, e)
    }
  }
}

function open() {
  if (source || typeof EventSource === 'undefined') return
  const es = new EventSource(`${BASE}/api/events`)
  source = es
  es.onopen = () => {
    connected = true
    for (const fn of connectionHandlers) {
      try {
        fn()
      } catch (e) {
        console.error('[events] 连接恢复处理失败：', e)
      }
    }
  }
  es.onerror = () => {
    // EventSource 会自己重连（readyState = CONNECTING），这里只记状态，
    // 让兜底轮询在断线期间顶上来
    connected = false
  }
  for (const topic of TOPICS) {
    es.addEventListener(topic, (e) => {
      let payload: EventPayload = {}
      try {
        payload = JSON.parse((e as MessageEvent<string>).data) as EventPayload
      } catch {
        /* 空 data 也照常通知 */
      }
      dispatch(topic, payload)
    })
  }
}

/** 订阅一个话题；返回退订函数 */
export function onEvent(topic: Topic, fn: Handler): () => void {
  open()
  let set = handlers.get(topic)
  if (!set) {
    set = new Set()
    handlers.set(topic, set)
  }
  set.add(fn)
  return () => {
    set?.delete(fn)
  }
}

/** SSE 每次成功连接或重连时通知；调用方可据此校准可能漏掉的状态事件 */
export function onConnectionRestored(fn: ConnectionHandler): () => void {
  open()
  connectionHandlers.add(fn)
  return () => {
    connectionHandlers.delete(fn)
  }
}

/** 连接是否正常（断线时兜底轮询会勤快一点） */
export function isConnected(): boolean {
  return connected
}
