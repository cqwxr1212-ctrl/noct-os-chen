import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { writePrivate } from './persist.ts'
import { sameMeaning } from './text.ts'
import { describeSince } from './time.ts'

/**
 * 关系底稿：他对「你们之间是怎么相处的」的印象。
 *
 * 和 facts 分开存，因为记的不是同一类东西：
 *   facts  = 关于她的事实（她叫什么、不吃香菜、在找工作）—— 可以拿出来说
 *   底稿   = 你们之间的质地（她说话前会停半秒、有些事不用解释）—— 不该说出来
 *
 * 底稿每轮都注入，但注入时的框架是「你早就知道，不要主动提」。它不参与检索、
 * 不参与排序，作用在语气和分寸上，而不是在话题上。
 *
 * 两条硬规矩（写进抽取提示词，出口再兜一道）：
 * 1. 不许给关系命名。「我们是恋人」「她是我女朋友」这类一旦写进来，
 *    模型就会开始演这个设定，关系从活的变成剧本。
 * 2. 不许写对她的性格评价。「她很温柔」是贴标签，「她生气时声音会变轻」才是印象。
 *    标签同样会被演，而且演得越来越假。
 *
 * 更新是「全量重写」：模型输出新的整张列表，没被复述的条目自动淘汰。
 * 这样底稿不会只增不减，也不会停在三个月前。
 */

export interface CardEntry {
  id: string
  /** 一句话，40 字以内，直接给模型看 */
  text: string
  /** 第一次形成的时间；合并时继承最早的那条 */
  firstLearnedAt: number
  /** 最近一次被印证的时间 */
  lastReinforcedAt: number
  /** 被印证过几次（含首次） */
  sourceCount: number
}

export interface CardState {
  entries: CardEntry[]
  updatedAt: number
}

/** 底稿条数上限。宁少而准——多一条就多一分被演成设定的风险。 */
export const MAX_CARD = 10
/** 单条长度上限 */
export const MAX_CARD_TEXT = 40

/**
 * 关系命名词表：命中就丢掉这条。
 *
 * 这是确定性兜底，不指望模型自觉。词表故意窄——只拦「给关系下定义」的说法，
 * 不拦正常叙述（「他说下次一起去」不该被拦）。跑一段时间看日志再补。
 */
const RELATION_WORDS: readonly string[] = [
  '我们是',
  '我是你的',
  '你是我的',
  '我们算',
  '我们的关系',
  '我们的感情',
  '恋人',
  '男朋友',
  '女朋友',
  '男友',
  '女友',
  '情侣',
  '在一起',
  '分手',
  '复合',
  '暧昧',
  '喜欢我',
  '爱我',
  '告白',
  '表白',
  '交往',
  '谈恋爱',
  '对象',
  '另一半',
  '伴侣',
  '老公',
  '老婆',
  '未婚',
  '结婚',
]

/** 性格评价词：这类句子是标签，不是印象。 */
const JUDGE_WORDS: readonly string[] = [
  '她是个',
  '她是一个',
  '她属于',
  '她性格',
  '她的性格',
  '她比较',
  '她有点',
  '她很',
  '她太',
  '她特别',
  '她总是很',
  '她这种人',
  '她这类人',
]

/** 命中关系命名或性格评价就返回原因，否则 null。 */
export function cardReject(text: string): string | null {
  const t = text.trim()
  if (!t) return 'empty'
  if (t.length > MAX_CARD_TEXT) return 'too-long'
  for (const w of RELATION_WORDS) if (t.includes(w)) return `relation:${w}`
  for (const w of JUDGE_WORDS) if (t.includes(w)) return `judge:${w}`
  return null
}

const file = (): string =>
  process.env.CARD_FILE ?? resolve(process.cwd(), 'data', 'card.json')

/**
 * 开关：关掉之后底稿照常抽取、照常存盘，只是不注入提示词。
 *
 * 存在的意义是归因。开着和关着各跑一段同样的对话，才能说清回复的变化
 * 是底稿带来的，还是那天模型心情好。默认开。
 */
const SWITCH = (): string =>
  process.env.CARD_SWITCH_FILE ?? resolve(process.cwd(), 'data', 'card-switch.json')

let enabled: boolean | null = null

export function cardEnabled(): boolean {
  if (enabled !== null) return enabled
  try {
    const path = SWITCH()
    if (!existsSync(path)) {
      enabled = true
      return enabled
    }
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { enabled?: unknown }
    enabled = raw.enabled !== false
  } catch {
    enabled = true
  }
  return enabled
}

export function setCardEnabled(on: boolean): boolean {
  enabled = on
  try {
    writePrivate(SWITCH(), JSON.stringify({ enabled: on }, null, 2))
  } catch {
    // 写不进去就只在内存里生效，下次重启回到默认
  }
  return enabled
}

/** 单测用：清掉开关缓存，让下次读取重新走磁盘 */
export function resetCardSwitchForTest() {
  enabled = null
}

let state: CardState | null = null

function uid(): string {
  return Math.random().toString(36).slice(2) + Date.now().toString(36)
}

function load(): CardState {
  if (state) return state
  try {
    const path = file()
    if (!existsSync(path)) {
      state = { entries: [], updatedAt: 0 }
      return state
    }
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { entries?: unknown; updatedAt?: unknown }
    const list = Array.isArray(raw.entries) ? raw.entries : []
    const out: CardEntry[] = []
    for (const item of list) {
      const e = item as Partial<CardEntry>
      if (!e || typeof e.text !== 'string' || !e.text) continue
      const text = e.text.slice(0, MAX_CARD_TEXT)
      // 读盘也过一遍词表：旧版本写进来的脏条目不该继续注入
      if (cardReject(text)) continue
      const first = typeof e.firstLearnedAt === 'number' ? e.firstLearnedAt : Date.now()
      out.push({
        id: typeof e.id === 'string' ? e.id : uid(),
        text,
        firstLearnedAt: first,
        lastReinforcedAt: typeof e.lastReinforcedAt === 'number' ? e.lastReinforcedAt : first,
        sourceCount: typeof e.sourceCount === 'number' && e.sourceCount > 0 ? Math.floor(e.sourceCount) : 1,
      })
    }
    state = { entries: out.slice(0, MAX_CARD), updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0 }
  } catch {
    state = { entries: [], updatedAt: 0 }
  }
  return state
}

function persist() {
  try {
    writePrivate(file(), JSON.stringify(load(), null, 2))
  } catch {
    // 底稿写失败不能影响聊天，和事件流一个态度
  }
}

export function allCardEntries(): CardEntry[] {
  return load().entries
}

/** 单测用：换掉内存里的内容，不碰磁盘 */
export function setCardForTest(next: CardState | null) {
  state = next
}

/**
 * 用模型输出的新列表替换旧底稿。
 *
 * 合并语义：
 * - 新列表里跟旧条目「同一件事」的，继承 firstLearnedAt，sourceCount + 1
 *   （被复述 = 被印证，这是唯一免费的强化信号）
 * - 没被复述的旧条目直接淘汰
 * - 新条目 firstLearnedAt = now，sourceCount = 1
 *
 * 兜底：新列表为空或全是废条目时，保留旧底稿不动，只刷新 updatedAt。
 * 清空比写崩更糟——写崩下次还能改回来，清空等于这段关系从没发生过。
 */
export function replaceCard(
  texts: string[],
  now = Date.now(),
): { entries: CardEntry[]; kept: boolean; rejected: string[] } {
  const prev = load().entries
  const rejected: string[] = []
  const clean: string[] = []
  for (const raw of texts) {
    const text = (raw ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_CARD_TEXT)
    const why = cardReject(text)
    if (why) {
      rejected.push(`${why}:${text}`)
      continue
    }
    if (clean.some((c) => sameMeaning(c, text))) continue
    clean.push(text)
  }
  if (clean.length < 3) {
    // 太少说明这次没聊出什么，或者模型偷懒/解析失败：保留旧的
    state = { entries: prev, updatedAt: now }
    persist()
    return { entries: prev, kept: true, rejected }
  }
  const next: CardEntry[] = clean.slice(0, MAX_CARD).map((text) => {
    const old = prev.find((e) => sameMeaning(e.text, text))
    if (old) {
      return {
        id: old.id,
        text,
        firstLearnedAt: old.firstLearnedAt,
        lastReinforcedAt: now,
        sourceCount: old.sourceCount + 1,
      }
    }
    return { id: uid(), text, firstLearnedAt: now, lastReinforcedAt: now, sourceCount: 1 }
  })
  state = { entries: next, updatedAt: now }
  persist()
  return { entries: next, kept: false, rejected }
}

export function deleteCardEntry(id: string): boolean {
  const s = load()
  const before = s.entries.length
  state = { entries: s.entries.filter((e) => e.id !== id), updatedAt: Date.now() }
  persist()
  return state.entries.length < before
}

export function clearCard() {
  state = { entries: [], updatedAt: Date.now() }
  persist()
}

/**
 * 注入提示词的那一块。
 *
 * 框架文案是这块的全部价值所在：底稿一旦被当成「可以聊的话题」，
 * 模型就会开始复述它（「我记得你说话前会停一下」），关系立刻变成念档案。
 * 所以必须明说：你早就知道，不要提，只在相关时自然影响反应。
 */
export function renderCard(entries: CardEntry[] = allCardEntries(), now = Date.now()): string {
  if (!entries.length) return ''
  const lines = entries.map((e) => {
    const since = describeSince(e.firstLearnedAt, now)
    const n = e.sourceCount > 1 ? `，印证过 ${e.sourceCount} 次` : ''
    return `- ${e.text}（${since}${n}）`
  })
  return [
    '你对你们之间的一些底稿（你早就知道这些，不要主动提起，也不要拿它当话题；',
    '它只是让你在回应的时候，语气和分寸自然地是那个样子）：',
    lines.join('\n'),
  ].join('\n')
}

/** 给抽取提示词用：带编号的当前底稿，模型据此决定留哪些、改哪些。 */
export function renderCardCatalog(entries: CardEntry[] = allCardEntries()): string {
  if (!entries.length) return '（还没有底稿）'
  return entries.map((e, i) => `${i + 1}. ${e.text}`).join('\n')
}
