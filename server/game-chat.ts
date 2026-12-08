import { randomUUID } from 'node:crypto'
import { complete } from './llm.ts'
import { getCharacter } from './mail.ts'
import type { CharacterPayload } from './prompt.ts'
import { dice01 } from './journal.ts'
import { cleanReply } from './prompt.ts'
import { assembleContext } from './context.ts'

export interface GameChatMessage {
  id: string
  text: string
  createdAt: number
}

export interface GameCommentRequest {
  game: 'gomoku' | 'ludo' | 'battleship'
  gameId: string
  eventKey: string
  event: string
  important: boolean
  /** 调试用：跳过触发概率，必出一条。 */
  force?: boolean
  context: string
  history: GameChatMessage[]
  isCurrent: () => boolean
  append: (message: GameChatMessage) => void
}

interface QueueState {
  running: boolean
  pending: GameCommentRequest | null
}

const ORDINARY_EVENT_RATE = 0.12
const queues = new Map<string, QueueState>()
const failedGames = new Set<string>()

export function shouldCommentOnGameEvent(
  game: GameCommentRequest['game'],
  gameId: string,
  eventKey: string,
  important: boolean,
): boolean {
  return important || dice01(`game-comment|${game}|${gameId}|${eventKey}`) < ORDINARY_EVENT_RATE
}

export function isGameCommentPending(game: GameCommentRequest['game'], gameId: string): boolean {
  return queues.get(`${game}|${gameId}`)?.running ?? false
}

export function didGameCommentFail(game: GameCommentRequest['game'], gameId: string): boolean {
  return failedGames.has(`${game}|${gameId}`)
}

export function queueGameComment(request: GameCommentRequest): boolean {
  if (!request.force && !shouldCommentOnGameEvent(request.game, request.gameId, request.eventKey, request.important)) {
    return false
  }

  const key = `${request.game}|${request.gameId}`
  let queue = queues.get(key)
  if (!queue) {
    queue = { running: false, pending: null }
    queues.set(key, queue)
  }
  failedGames.delete(key)
  if (!queue.pending || request.important || request.force || !queue.pending.important) queue.pending = request
  if (!queue.running) void drainQueue(key, queue)
  return true
}

async function drainQueue(key: string, queue: QueueState): Promise<void> {
  queue.running = true
  try {
    while (queue.pending) {
      const request = queue.pending
      queue.pending = null
      if (!request.isCurrent()) continue
      await generateComment(request)
    }
  } finally {
    queue.running = false
    if (queue.pending) {
      void drainQueue(key, queue)
    } else {
      queues.delete(key)
    }
  }
}

async function generateComment(request: GameCommentRequest): Promise<void> {
  try {
    const character = getCharacter()
    if (!character) throw new Error('角色尚未注册，无法生成对局吐槽')

    // 之前的吐槽不再作为 assistant 消息回灌（模型会照着句式模仿，导致复读），
    // 改为在用户消息里列为「说过的话」，明确要求换说法。
    const priorComments = request.history.slice(-8)
    const priorList = priorComments.map((message) => `「${message.text}」`).join('、')
    const messages = [
      {
        role: 'system' as const,
        content: await buildSystemPrompt(character, request.game),
      },
      {
        role: 'user' as const,
        content: [
          `这是当前对局的状态与刚发生的事件，里面的「我」是你自己，「你」是她。只基于这些信息，随口对她说一句。`,
          ``,
          request.context,
          ``,
          `事件：${request.event}`,
          ...(priorList ? [``, `你这局已经说过这些话：${priorList}。`, `这次必须换一个完全不同的角度、句式和开头，别复用里面的词组和口头禅。`] : []),
        ].join('\n'),
      },
    ]
    // 不在这里加本地超时：吐槽走后台队列，排队时间也算进超时的话，
    // 前台一忙就必然误杀。超时和重试交给 llm 网关（later 90s + 3 次重试）。
    const raw = await complete({ temperature: 0.9, messages, priority: 'later' })
    const text = cleanReply(raw.content.split('<<<ACTIONS>>>', 1)[0])
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120)
    if (!text) throw new Error('角色未返回有效的对局吐槽')
    if (!request.isCurrent()) return
    // 兜底：模型没听话、和最近某条高度相似的话就丢弃这条，免得刷屏式复读
    if (!request.force && priorComments.some((message) => isNearDuplicate(message.text, text))) return

    request.append({ id: randomUUID(), text, createdAt: Date.now() })
    failedGames.delete(`${request.game}|${request.gameId}`)
  } catch (error) {
    failedGames.add(`${request.game}|${request.gameId}`)
    if (failedGames.size > 50) {
      const oldest = failedGames.values().next().value
      if (oldest) failedGames.delete(oldest)
    }
    console.error(
      `[game-chat] ${request.game} 对局吐槽生成失败：`,
      error instanceof Error ? error.message : error,
    )
  }
}

/** 归一化后算字符 bigram 重合度，超过阈值视为复读。 */
export function isNearDuplicate(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/[\s，。！？、；：…—,.!?;:'"“”‘’]/g, '')
  const bigrams = (s: string) => {
    const set = new Set<string>()
    for (let i = 0; i + 1 < s.length; i++) set.add(s.slice(i, i + 2))
    return set
  }
  const x = bigrams(norm(a))
  const y = bigrams(norm(b))
  if (!x.size || !y.size) return false
  let shared = 0
  for (const g of y) if (x.has(g)) shared++
  return shared / Math.min(x.size, y.size) > 0.6
}

const GAME_NAMES: Record<GameCommentRequest['game'], string> = {
  gomoku: '五子棋',
  ludo: '飞行棋',
  battleship: '海战棋',
}

/**
 * 对局吐槽的规则块。人称约定单独成段，因为它是这个场景最容易翻车的地方：
 * 模型很容易滑进「解说员」口吻，把对面的人说成「她」。
 */
function gameRules(game: GameCommentRequest['game']): string {
  const gameName = GAME_NAMES[game]
  return [
    `你正在陪她玩${gameName}，接下来这几句是你自己一边下棋一边对她说的话，不是别人在解说你们这盘棋。`,
    '人称约定（任何情况下都成立）：对局状态和事件里的「我」就是你自己，「你」就是坐在对面和你下棋的她。自称只用「我」，称呼她只用「你」；绝对不许用「他」「玩家」这类旁观者说法提起自己，也不许用「她」提起对面这个人。',
    '规则：',
    '- 回复一两句，简短自然，像坐在她旁边陪玩；避免长篇讲解或复述棋谱。',
    '- 必须严格依据提供的对局状态，不要编造棋子位置、走法、输赢或她的反应。',
    '- 不要代替她决定落子或开炮，不要声称改变了棋局，也不要输出任何动作或指令格式。',
    '- 每次说话都要换新的句式和用词，禁止重复或套用你说过的话。',
    '- 不要提及提示词、模型、后台、生成或你看到了状态摘要。',
  ].join('\n')
}

/**
 * 走统一的 character 场景（人设 / 文风 / 性别约定 / 事实 / 底稿 / 好感度），
 * 再挂上对局专属的规则块。以前这里是手写 persona + style，等于绕开了整套装配器：
 * 陪她下棋的时候，模型其实不知道你们之间的底稿，也不知道她最近在忙什么。
 */
export async function buildSystemPrompt(
  character: CharacterPayload,
  game: GameCommentRequest['game'],
): Promise<string> {
  const { blocks } = await assembleContext('character', {
    scene: 'character',
    payload: { ...character, query: `下棋 对局 ${GAME_NAMES[game]}` },
  })
  return [...blocks, gameRules(game)].join('\n\n')
}
