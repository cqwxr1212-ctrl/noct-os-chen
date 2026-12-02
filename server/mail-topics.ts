import { sameMeaning } from './text.ts'
import { MAIL_DESCRIBERS, MAIL_KIND, payloadOf, str } from './describers.ts'
import type { DescribeContext } from './describers.ts'

/**
 * 来信的「素材」：从事件流里挑出这封信能写什么。
 *
 * 以前是七个固定主题随机抽一个，等于按主题表按时交稿 —— 信和信像、信和聊天也像，
 * 因为写信那条路根本看不见发生了什么。这里改成事件驱动：下棋、AU、备忘、照片、
 * 纪念日、共读进度才是素材来源；一条都挑不出来就干脆别写（见 mail.ts 的 skip）。
 *
 * 三道过滤，对应三种「重复」：
 *   同义合并 —— 同一局棋的 start/end 各记了一次，只留一条
 *   写过不提 —— 最近几封信正文里出现过的说法，不再当素材
 *   聊过不提 —— 最近聊天里已经说过的，信里不要再讲一遍
 *
 * 纯函数：不读文件、不调模型、时间从参数进来，方便单测。
 */

export interface TopicEvent {
  at: number
  kind: string
  /** 事件流的 payload 是 unknown（老记录什么形状都可能有），取值一律走 payloadOf */
  payload?: unknown
}

export interface TopicInput {
  now: number
  events: TopicEvent[]
  /** 最近几封信的「标题 + 正文」 */
  recentMailText?: string[]
  /** 最近的聊天记录原文 */
  recentChat?: string[]
  /** 事件流里没有、只有服务端知道的事（共读进度、昨晚的梦、快到的纪念日、她多久没来） */
  extras?: string[]
}

export interface TopicCandidate {
  text: string
  at: number
  kind: string
}

export interface TopicPlan {
  candidates: TopicCandidate[]
  /** 被过滤掉的原因，只用于日志 */
  filtered: string[]
}

/** 一封信最多提几件事：提两件是「我们之间的事」，提五件是流水账 */
export const MAX_TOPICS = 3

/** 素材的新鲜期：比默认来信间隔略长，攒得出东西又不会翻旧账 */
export const MATERIAL_DAYS = 6

/** 语气词、代词这类对「提没提过」没有信息量的字（和 text.ts 一个思路，这里要更宽一点） */
const STOP: ReadonlySet<string> = new Set(
  ('的了是在和与就都也要会有个吗呢吧啊把被给让跟对从到过着我你您们之而但还再又很太些儿点' +
    '去来时候一下呀嘛哦嗯啦呗它他她这那二三今天昨天前天刚才现在咱们').split(''),
)

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

function chars(text: string): Set<string> {
  const out = new Set<string>()
  for (const ch of normalize(text)) if (!STOP.has(ch)) out.add(ch)
  return out
}

/**
 * 这段素材是不是已经「说过」。
 * 素材都很短（一句以内），所以看它的字有多少出现在长文里，七成以上就算提过。
 * 阈值必须高：信很长，随便一个「棋」「书」字都命中，阈值低了素材会被清空。
 */
function covered(topic: string, haystack: string): boolean {
  const t = chars(topic)
  if (t.size < 4) return false
  const h = chars(haystack)
  let hit = 0
  for (const ch of t) if (h.has(ch)) hit++
  return hit / t.size >= 0.7
}

/** 去掉「他写了条备忘：」这类前缀，只拿有信息量的部分去比对 */
function core(text: string): string {
  const i = text.search(/[：:]/)
  const tail = i >= 0 ? text.slice(i + 1).trim() : ''
  return tail || text
}

function dayKey(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

function dayDiff(fromKey: string, toKey: string): number {
  const [fy, fm, fd] = fromKey.split('-').map(Number)
  const [ty, tm, td] = toKey.split('-').map(Number)
  const a = new Date(fy, fm - 1, fd).getTime()
  const b = new Date(ty, tm - 1, td).getTime()
  return Math.max(0, Math.round((b - a) / 86_400_000))
}

/** 素材新鲜度：今天 / 昨天 / 前天 / N 天前 */
export function freshnessLabel(at: number, now: number): string {
  const days = dayDiff(dayKey(at), dayKey(now))
  if (days <= 0) return '今天'
  if (days === 1) return '昨天'
  if (days === 2) return '前天'
  return `${days} 天前`
}

export function collectTopics(input: TopicInput): TopicPlan {
  const { now, events } = input
  const since = now - MATERIAL_DAYS * 86_400_000
  const mails = (input.recentMailText ?? []).filter(Boolean)
  const chat = (input.recentChat ?? []).filter(Boolean)
  const extras = (input.extras ?? []).filter(Boolean)

  const candidates: TopicCandidate[] = []
  const filtered: string[] = []
  const accepted: string[] = []

  const push = (raw: string | null, at: number, kind: string) => {
    if (!raw) return
    const text = raw.trim()
    if (!text) return
    for (const prev of accepted) {
      if (sameMeaning(prev, text)) {
        filtered.push(`同义：${text}`)
        return
      }
    }
    const probe = core(text)
    for (const m of mails) {
      if (covered(probe, m)) {
        filtered.push(`写过：${text}`)
        return
      }
    }
    for (const c of chat) {
      if (sameMeaning(probe, c) || covered(probe, c)) {
        filtered.push(`聊过：${text}`)
        return
      }
    }
    accepted.push(text)
    candidates.push({ text, at, kind })
  }

  // 一局棋的 start / end 各记一条，打完的局不再说「正在下」，所以按时间正序扫完再倒着取
  const sorted = events
    .filter((e) => e && typeof e.at === 'number' && e.at >= since && e.at <= now + 86_400_000)
    .sort((a, b) => a.at - b.at)

  const finished = new Set<string>()
  for (const e of sorted) {
    if (e.kind === 'game.end') finished.add(str(payloadOf(e.payload).game))
  }
  const ctx: DescribeContext = { finishedGames: finished }

  // 说什么、归哪类，全在 describers.ts 的注册表里；没登记的事件类型不进素材
  const lines: { text: string | null; at: number; kind: string }[] = []
  for (const e of sorted) {
    const describer = MAIL_DESCRIBERS[e.kind]
    if (!describer) continue
    lines.push({ text: describer(payloadOf(e.payload), ctx), at: e.at, kind: MAIL_KIND[e.kind] ?? e.kind })
  }

  // 最新的素材优先
  for (let i = lines.length - 1; i >= 0 && candidates.length < MAX_TOPICS; i--) {
    push(lines[i].text, lines[i].at, lines[i].kind)
  }

  // 补充素材排在事件之后：它们是背景，不该挤掉真实发生的事
  for (const text of extras) {
    if (candidates.length >= MAX_TOPICS) break
    push(text, now, 'extra')
  }

  return { candidates, filtered }
}

/** 拼成给模型看的素材清单；没有素材返回空串（调用方据此决定别写这封信） */
export function renderTopics(plan: TopicPlan, now: number): string {
  if (!plan.candidates.length) return ''
  const lines = plan.candidates.map((c) => `- ${freshnessLabel(c.at, now)}：${c.text}`)
  return `最近你们之间真实发生的事（只准写这些，别编别的）：\n${lines.join('\n')}`
}

/**
 * 到点了到底写不写。
 * 信之所以像打卡，一半是因为「时间到 = 必须产出」。这里把定时器降级成「到点看一眼」：
 * 白天聊得热乎就别写信（信是聊不到一块儿时才伸过来的手），他在睡觉就别写，
 * 没素材也别硬挤。任何一条不满足都只顺延，不生成。
 */
export interface GateInput {
  now: number
  /** 上一封信的落笔时间；没有信时传 0 */
  lastMailAt: number
  /** 上一条消息（她或他）的时间；没有时传 0 */
  lastChatAt: number
  /** 她上次出现的时间；没有时传 0 */
  lastUserAt: number
  availability: 'sleeping' | 'busy' | 'free'
  /** 忙到什么时候（availability = busy 时用）；不在线时就是忙完的点 */
  busyUntil?: number | null
  /** 距下一封的最短间隔（小时） */
  minHours: number
  /** 最长间隔（小时）：超过它，就算没素材也要写一封，信不能永远不来 */
  maxHours: number
  /** 她多久没出现就值得写一封（小时） */
  lonelyHours?: number
}

export type GateDecision =
  /** overdue = true：已经拖过最长间隔，这封无论如何要写（没素材也写封没由来的） */
  | { write: true; overdue: boolean; reason: string }
  | { write: false; reason: string }

const LONELY_HOURS = 48

export interface ScheduleInput extends GateInput {
  /** 他睡到什么时候醒（agent.busyUntil）；清醒时传 null */
  busyUntil?: number | null
}

/**
 * 下一次「闸门可能放行」的时间：把 decideMail 里的时间条件反解成时间点。
 * 调度器据此排期，而不是每 30 秒醒来发现「还是不行」刷一条日志；
 * UI 上的预计时间也因此是真实时间。只保证时间条件——真到点仍要过 decideMail
 * （睡觉可能延续、她可能又来聊天）。
 */
export function nextMailAt(input: ScheduleInput): number {
  const { now, lastMailAt, lastChatAt, minHours, maxHours } = input
  const H = 3_600_000
  // 一分钟余量：避免边界浮点误差（差几毫秒没满 minHours）导致到点又被挡一下
  const M = 60_000
  const lonely = input.lonelyHours ?? LONELY_HOURS
  // 第一封没有「距上一封」限制，超时兜底也会强制放行，时间上随时可写
  const mailReady = lastMailAt > 0 ? lastMailAt + minHours * H + M : now
  const overdueAt = lastMailAt > 0 ? lastMailAt + maxHours * H + M : now
  // 正常放行要等聊天凉下来（sinceChat >= minHours）；
  // 「她常来，聊天够了」那条要等她真的一阵没来，或者距上次聊天满两倍间隔
  const chatCool = lastChatAt > 0 ? lastChatAt + minHours * H + M : now
  const lonelyOk = Math.min(
    input.lastUserAt > 0 ? input.lastUserAt + lonely * H + M : now,
    lastChatAt > 0 ? lastChatAt + minHours * 2 * H + M : now,
  )
  // 正常路径等不齐就等超时兜底，两者取早的
  let due = Math.min(Math.max(mailReady, chatCool, lonelyOk), Math.max(overdueAt, mailReady))
  // 睡觉时时间条件满足了也写不成（decideMail 里睡觉的判断在超时兜底之前）
  if (input.availability === 'sleeping' || input.availability === 'busy') {
    due = Math.max(due, input.busyUntil ?? now + 2 * H)
  }
  return Math.max(due, now)
}

export function decideMail(input: GateInput): GateDecision {
  const { now, lastMailAt, lastChatAt, minHours, maxHours } = input
  const sinceMail = (now - lastMailAt) / 3_600_000
  const sinceChat = (now - lastChatAt) / 3_600_000
  const sinceUser = (now - input.lastUserAt) / 3_600_000
  const overdue = sinceMail >= maxHours

  if (lastMailAt > 0 && sinceMail < minHours) {
    return { write: false, reason: `距上一封才 ${Math.round(sinceMail)} 小时` }
  }
  if (input.availability === 'sleeping') return { write: false, reason: '他在睡觉' }
  // 忙的时候没在看手机：信写了也发不出去，等他忙完
  if (input.availability === 'busy') return { write: false, reason: '他在忙，没空写信' }
  if (overdue) return { write: true, overdue: true, reason: `距上一封 ${Math.round(sinceMail)} 小时，该写了` }
  // 聊得正热的时候写信是插话：信是聊不到一块儿、或者她很久没来时才伸过来的手
  if (sinceChat < minHours) return { write: false, reason: `${Math.round(sinceChat)} 小时前刚聊过` }
  if (sinceUser < (input.lonelyHours ?? LONELY_HOURS) && sinceChat < minHours * 2) {
    return { write: false, reason: '她常来，聊天够了' }
  }
  return { write: true, overdue: false, reason: '安静了一阵，写封信' }
}
