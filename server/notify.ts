/**
 * 进程内事件广播：状态一变就 broadcast(topic)，所有挂着的 SSE 连接立刻收到。
 * 前端靠它替代轮询（见 src/lib/events.ts）。
 *
 * 注意别和 events.ts 混了 —— 那个是 append-only 的 jsonl 历史账本（成就、回忆用），
 * 这个是「此刻谁该刷新一下」的实时信号，不落盘、不重放。
 */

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

type Listener = (topic: Topic, payload: EventPayload) => void

const listeners = new Set<Listener>()

/** 订阅；返回退订函数（SSE 连接断开时调） */
export function subscribeEvents(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 广播。没有连接时就是空转，别在热路径里做额外判断 */
export function broadcast(topic: Topic, payload: EventPayload = {}): void {
  for (const listener of listeners) {
    try {
      listener(topic, payload)
    } catch (e) {
      console.error('[notify] 投递失败：', e instanceof Error ? e.message : e)
    }
  }
}

/** 当前挂着的连接数（调试 / 健康检查用） */
export function subscriberCount(): number {
  return listeners.size
}
