import { existsSync, readFileSync } from 'node:fs'
import { writePrivate } from './persist.ts'
import { resolve } from 'node:path'
import { complete } from './llm.ts'
import { currentConfig } from './settings.ts'
import { getCharacter } from './mail.ts'
import { characterContext } from './prompt.ts'
import { moodForScore } from './mood.ts'
import { sameMeaning } from './text.ts'
import {
  clockToHours,
  dayStartMs,
  hoursToClock,
  hoursToTs,
  todayKey,
  tsToHours,
  WEEKDAYS,
} from './time.ts'
import { getCard, cardPersona } from './card.ts'
import { worldbookContext } from './worldbook.ts'
import { broadcast } from './notify.ts'
import type { CharAction } from './actions.ts'
import { allFacts } from './facts.ts'

/**
 * 「他」的持续状态：聊天之外他也得活着。
 * 记忆分三层，这里管中间层和短期层：
 *   长期 = memory（前端压缩的摘要，存在 ChatState）
 *   中期 = openLoops（带过期时间的约定/事件，过期即从上下文消失）
 *   短期 = 最近几条聊天原文（带时间戳，见 prompt.ts）
 */

/** 一件还没过去的事：约定、承诺、她说过要发生的东西 */
export interface OpenLoop {
  id: string
  /** 一句话描述，直接给模型看 */
  text: string
  /** 事件真正指向的时间（可空，例如「改天一起去」） */
  dueAt: number | null
  createdAt: number
  /** 过点后就不再提起 */
  expiresAt: number
  /** 已经主动追问过几次，超过 1 次就不再催 */
  nudged: number
  /** 值不值得主动催一次（摘要时由模型判断） */
  nudge: boolean
}

/** 一天里的一段时间段：start/end 是绝对毫秒时间戳（可能落在次日凌晨） */
export interface ScheduleSlot {
  start: number
  end: number
  /** ≤15 字，例如「下午在店里帮忙」 */
  title: string
  /** 忙 = 这段时间回消息可以慢、可以短 */
  busy: boolean
}

/** 他自己的一天：几点醒、几点睡、每段时间在干嘛，聊天/主动消息/来信引用同一份 */
export interface DayPlan {
  day: string
  createdAt: number
  /**
   * 基准日（day 那天）的本地零点。昼伏夜出的人设会睡到第二天凌晨，
   * wakeAt/sleepAt/slot 都是相对这一天的绝对时间戳（可以超过 24 小时），
   * 渲染成「次日03:30」要靠它做减法。
   */
  dayStart: number
  /** 今天几点醒、几点睡（绝对毫秒时间戳，睡点可能在次日），随日程一起生成 */
  wakeAt: number
  sleepAt: number
  /** 今日基调，一句话，影响全天语气 */
  mood: string
  slots: ScheduleSlot[]
  /** 兜底日程（模型没生成出来）；标记出来方便当天晚些时候再试一次 */
  fallback?: boolean
}

export type Availability = 'sleeping' | 'busy' | 'free'

export interface Affection {
  score: number
  mood: string
  /** 上次按天衰减的日期 */
  tunedAt: string
}

export interface PushSubscriptionJson {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

export interface PulseSettings {
  enabled: boolean
  /** 最短间隔（分钟） */
  minGapMinutes: number
  /** 每天最多主动发几条 */
  maxPerDay: number
  /** 静默时段（小时，可跨零点） */
  quietStartHour: number
  quietEndHour: number
  /** 她刚活跃多久之内不插话（分钟） */
  idleAfterMinutes: number
  /** 是否推送通知 */
  pushEnabled: boolean
}

export interface PendingMessage {
  id: string
  content: string
  createdAt: number
  /** 最早投递时间：凌晨写的东西压到早上再送 */
  deliverAt: number
  /** 生成它的理由，方便调试与「补发」时解释 */
  reason: string
  /** 是否已经推送过 */
  pushed: boolean
  /**
   * 主动消息 = 'pulse'；她问了、他没来得及当面答的那条 = 'reply'。
   * 回复走的是「找回」而不是「投递」：前端一渲染出来就 ack 掉，
   * 没 ack 的才会被心跳补推一次。老数据没这个字段，按 pulse 处理。
   */
  kind?: 'pulse' | 'reply'
  /** 回复专用：就是 /api/chat 返回给前端的那个 messageId，两边靠它对上号 */
  messageId?: string
  /**
   * 他想顺手落进她手机的动作。服务端侧的（fact_write/loop_close）入队前就落完
   * 并带上 applied；客户端侧的（memo_write/calendar_add）等她收到消息时由前端落。
   */
  actions?: CharAction[]
  /**
   * 模型的思考过程（DeepSeek 的 reasoning_content / Anthropic 的 thinking 块）。
   * 只给前端折叠展示用，绝不进通知正文、不进记忆抽取 —— 那是「想」不是「说」。
   */
  thinking?: string
}

/**
 * 一轮待生成的回复。
 *
 * 聊天不再秒回：/api/chat 收到消息只登记一个 turn 就返回 202，真正生成由
 * turn.ts 的调度器在 dueAt 到点后于后台执行，生成完塞进 pending 队列
 * （deliverAt 决定她什么时候「发出去」）。进程重启不能把话说一半，所以落盘。
 *
 * 阶段①一条消息一个 turn（行为和不延迟时一致，只是时间推后）；
 * 阶段②的合并窗口只是在 openTurn 里改成「并进还没开始生成的那个 turn」。
 */
export interface TurnState {
  id: string
  /** 生成用的完整请求；生成成功后立刻清空，agent.json 平时不带这份重量 */
  payload: unknown | null
  /** 到点生成 */
  dueAt: number
  status: 'pending' | 'generating' | 'done' | 'error'
  /**
   * 开始生成的时刻。前端拿它决定回执显示「未读」还是「已读」——
   * 还没开始生成 = 她还没看到。这跟 lastRead（她读没读**他**的消息）是两回事。
   */
  startedAt: number | null
  finishedAt: number | null
  error: string | null
  /** 生成成功后回复在补发队列里的 id，状态接口靠它把正文取回来给实时通道 */
  messageId: string | null
  /** 回复真正「发出去」的时间（她看到气泡的时间），生成成功时定 */
  deliverAt: number | null
  createdAt: number
  /**
   * 这一轮第一次登记的时刻。合并窗口从它算起 ——
   * 后续消息并进来只顺延 dueAt，不会把窗口一起往后推。
   */
  firstAt?: number
  /**
   * 登记时她正在睡的话，记下预计醒来的时刻。
   * 生成时拿它和现在比：已经过了 = 这是她睡醒后看到的第一批消息，
   * 提示词要让她知道「刚醒」，别装作一直在线秒回。
   */
  wokeAt?: number
  /** 这一轮的思考过程，随回复一起交给前端折叠展示 */
  thinking?: string
}

export interface AgentState {
  openLoops: OpenLoop[]
  /** 最近已经过期、还需要在提示词里明确「别再提」的话题 */
  retired: { text: string; retiredAt: number }[]
  dayPlan: DayPlan | null
  /** 今天为日程生成尝试了几次（兜底日程不算成功，靠它限制补考次数） */
  planAttempts: number
  affection: Affection
  /** 最近几条对话（服务端自己留的副本，主动消息时当上下文用） */
  recent: { role: 'user' | 'assistant'; content: string; createdAt: number }[]
  /** 客户端同步过来的纪念日（kind：anniversary=她记的，event=他自己记的事） */
  anniversaries: { id: string; title: string; date: number; yearly: boolean; kind?: 'anniversary' | 'event' }[]
  /** 最近落地过的 calendar_add 时间戳，「他自己的事」靠它限流 */
  calendarAddsAt: number[]
  togetherSince: number
  /** 今天已经用过的开口理由，避免连着几条都是同一类 */
  reasonsToday: string[]
  /** 她最后一次活跃（打开页面/发消息）的时间 */
  lastUserAt: number
  /** 最近一次「她」出现的时间（消息或心跳；lastUserAt 只认真实消息） */
  lastSeenAt: number
  /** 他最后一次说话的时间 */
  lastCharAt: number
  /** 他最后一条消息是否已读 */
  lastRead: boolean
  pulse: PulseSettings
  /** 主动消息：今天已发条数与下次决策时间 */
  sentToday: number
  sentDay: string
  /** 今天已经落地的动作条数（动作的日预算，比消息更紧） */
  actionsToday: number
  /** 最近落地的动作类型，用于避免连着几条都是同一个动作 */
  recentActionKinds: string[]
  /**
   * 他发出去的消息（环形缓冲）。recall 动作靠它知道「自己说过什么、
   * 那条的 id 是什么」——没有这份账，「收回一条消息」就只是句空话。
   * id 用客户端气泡实际使用的 id（聊天回复=服务端生成的 id，
   * 主动消息=pulse- 前缀），两边指的就是同一条消息。
   */
  sentMessages: { id: string; text: string; at: number }[]
  nextThinkAt: number
  /** 页面关着时攒下的消息，下次打开补发 */
  pending: PendingMessage[]
  /** 还没生成完的对话轮次（/api/chat 立刻返回 202，真正生成在后台按 dueAt 跑） */
  turns: TurnState[]
  pushSubs: PushSubscriptionJson[]
  /** 上次事实抽取的时间 */
  lastExtractedAt: number
  /**
   * 距上次抽取累计的对话轮次。
   *
   * 「轮」= 一次生成所覆盖的往返，不是收到的消息条数：她连发五条被合并成
   * 一次回复，那也只算一轮。计数点在生成之后（noteExchange），不在收到
   * 消息那一刻 —— 否则打字快的人会把阈值刷爆，抽取窗口里却只有同一段话。
   */
  pendingExtract: number
}

const FILE = resolve(process.cwd(), 'data', 'agent.json')

const DEFAULT_PULSE: PulseSettings = {
  enabled: true,
  minGapMinutes: 180,
  maxPerDay: 3,
  quietStartHour: 1,
  quietEndHour: 7,
  idleAfterMinutes: 30,
  pushEnabled: true,
}

const BASELINE = 55
const MAX_LOOPS = 12
/** 过期话题在提示词里保留「别再提」提示的时长 */
const RETIRE_HOURS = 36

let state: AgentState | null = null

function defaults(): AgentState {
  const now = Date.now()
  return {
    openLoops: [],
    retired: [],
    dayPlan: null,
    planAttempts: 0,
    affection: { score: BASELINE, mood: moodForScore(BASELINE), tunedAt: todayKey() },
    recent: [],
    anniversaries: [],
    calendarAddsAt: [],
    togetherSince: 0,
    reasonsToday: [],
    lastUserAt: now,
    lastSeenAt: now,
    lastCharAt: 0,
    lastRead: true,
    pulse: { ...DEFAULT_PULSE },
    sentToday: 0,
    sentDay: todayKey(),
    actionsToday: 0,
    recentActionKinds: [],
    sentMessages: [],
    nextThinkAt: now + 60_000,
    pending: [],
    turns: [],
    pushSubs: [],
    lastExtractedAt: 0,
    pendingExtract: 0,
  }
}

function load(): AgentState {
  const base = defaults()
  try {
    if (!existsSync(FILE)) return base
    const raw = JSON.parse(readFileSync(FILE, 'utf8')) as Partial<AgentState>
    return {
      ...base,
      ...raw,
      dayPlan: normalizePlan(raw.dayPlan),
      planAttempts: typeof raw.planAttempts === 'number' ? raw.planAttempts : 0,
      openLoops: Array.isArray(raw.openLoops) ? raw.openLoops : [],
      retired: Array.isArray(raw.retired) ? raw.retired : [],
      affection: { ...base.affection, ...(raw.affection ?? {}) },
      pulse: { ...base.pulse, ...(raw.pulse ?? {}) },
      pending: Array.isArray(raw.pending) ? raw.pending : [],
      turns: Array.isArray(raw.turns) ? raw.turns : [],
      pushSubs: Array.isArray(raw.pushSubs) ? raw.pushSubs : [],
      recentActionKinds: Array.isArray(raw.recentActionKinds) ? raw.recentActionKinds : [],
      sentMessages: Array.isArray(raw.sentMessages) ? raw.sentMessages : [],
      actionsToday: typeof raw.actionsToday === 'number' ? raw.actionsToday : 0,
    }
  } catch {
    return base
  }
}

export function getState(): AgentState {
  if (!state) state = load()
  const now = new Date()
  if (state.sentDay !== todayKey(now)) {
    state.sentDay = todayKey(now)
    state.sentToday = 0
    state.reasonsToday = []
    state.actionsToday = 0
    state.recentActionKinds = []
    state.planAttempts = 0
  }
  return state
}

function persist() {
  const snapshot = JSON.stringify(getState(), null, 2)
  writePrivate(FILE, snapshot)
}

/** 一次落盘：调用方连着改了好几处状态（记账本、记时间、入队）时用，省得写四遍 */
export function persistAgent() {
  persist()
}

function uid() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36)
}

// ---------------------------------------------------------------- 活跃与好感度

/** 前端心跳：只记「她出现了」，不算消息时间（否则邮件闸门永远以为刚聊过） */
export function touchUser() {
  const s = getState()
  s.lastSeenAt = Date.now()
  s.lastRead = true
  persist()
}

/** 她最近一次活跃（真实消息或心跳）的时间 */
export function lastActiveAt(): number {
  const s = getState()
  return Math.max(s.lastUserAt, s.lastSeenAt)
}

export function recordUserMessage() {
  const s = getState()
  s.lastUserAt = Date.now()
  s.lastRead = true
  adjust(4, '她来消息了')
  persist()
}

export function recordCharMessage() {
  const s = getState()
  s.lastCharAt = Date.now()
  s.lastRead = false
  persist()
}

/**
 * 他刚说过话 —— 记在**送达**那一刻，不是生成那一刻。
 *
 * 生成到送达之间可能隔着几小时（睡觉延迟、补发队列压着），
 * 生成时就记的话，lastCharAt 会停在他「其实还没开口」的时间上，
 * 而 lastRead=false 更糟：她明明还没看到，系统却已经认定他回过话了。
 * 所以调用点在 pendingReplies() / ackReply()，正文真正交到她手上时。
 */
export function recordCharReply(at = Date.now()) {
  const s = getState()
  s.lastCharAt = at
  s.lastRead = false
}

/** 服务端生成的消息 id：客户端拿它当气泡 id，recall 拿它当句柄 */
export function newMessageId(): string {
  return uid()
}

/**
 * 记下他发出去的一条消息（recall 的账本）。id 冲突时后来者覆盖。
 * 只改内存不写盘：调用方紧接着还要 queueReply / persist，一次落盘就够。
 */
export function recordSentMessage(id: string, text: string) {
  const s = getState()
  const rest = s.sentMessages.filter((m) => m.id !== id)
  s.sentMessages = [...rest, { id, text: text.slice(0, 200), at: Date.now() }].slice(-30)
}

/**
 * 按 id 或关键字找他说过的那条消息。
 * id 是精确命中；match 走关键字（包含即算），多条命中取最近一条 ——
 * 模型只记得「大概说过什么」，记不住 id，所以两条路都得留。
 */
export function findSentMessage(id?: string, match?: string) {
  const list = getState().sentMessages
  if (id) return list.find((m) => m.id === id)
  if (match) {
    const key = match.trim()
    if (!key) return undefined
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].text.includes(key)) return list[i]
    }
  }
  return undefined
}

/** 最近发出的几条消息（给提示词看编号用，recall 靠编号精确命中）。 */
export function recentSentMessages(limit = 5) {
  return getState().sentMessages.slice(-limit)
}

/** 从账本里删掉一条（收回成功）。返回是否真删掉了。 */
export function removeSentMessage(id: string): boolean {
  const s = getState()
  const before = s.sentMessages.length
  s.sentMessages = s.sentMessages.filter((m) => m.id !== id)
  if (s.sentMessages.length === before) return false
  persist()
  return true
}

/** 今天还能落几条动作。日预算用完了就当这轮没有动作。 */
export function actionsBudgetLeft(capPerDay = 12): number {
  return Math.max(0, capPerDay - getState().actionsToday)
}

/** 最近落地的动作类型，供反重复判断 */
export function recentActionKinds(): string[] {
  return getState().recentActionKinds
}

/** 动作已下发，记账（真正落地在前端，这里只统计他「做了几次」） */
export function noteActionsLanded(kinds: string[]) {
  if (!kinds.length) return
  const s = getState()
  s.actionsToday += kinds.length
  s.recentActionKinds = [...s.recentActionKinds, ...kinds].slice(-6)
  persist()
}

// ────────────────── 「他自己的事」的日历配额 ──────────────────

/** 他往日历里记自己的事：两次至少隔 3 天，一周最多 2 条。宁少勿滥。 */
const CALENDAR_ADD_MIN_GAP_MS = 3 * 86_400_000
const CALENDAR_ADD_WEEKLY_CAP = 2

/** 现在能不能再往日历里记一条「他自己的事」 */
export function canCalendarAdd(now = Date.now()): boolean {
  const s = getState()
  // 老版本状态文件里没这个字段，兜个底
  const times = Array.isArray(s.calendarAddsAt) ? s.calendarAddsAt : []
  if (times.some((t) => now - t < CALENDAR_ADD_MIN_GAP_MS)) return false
  return times.filter((t) => now - t < 7 * 86_400_000).length < CALENDAR_ADD_WEEKLY_CAP
}

/** 记一笔日历动作（只统计 calendar_add，配额窗口自己滚动过期） */
export function noteCalendarAddLanded(now = Date.now()) {
  const s = getState()
  const times = Array.isArray(s.calendarAddsAt) ? s.calendarAddsAt : []
  s.calendarAddsAt = [...times, now].filter((t) => now - t < 7 * 86_400_000)
  persist()
}

/**
 * 日历标题的人名黑名单。
 *
 * 他自己写日程时应该用称呼（兄弟、同事、医生、房东），不该在日历上冒出人名——
 * 那既像监视她的社交圈，也容易穿帮（名字是他俩之间的叫法）。
 * 提示词里已经明说这条规矩，这里再兜一层：中文没有分词，通用的人名识别做不了，
 * 但「已知的人名」是有确定来源的——他自己的名字，加上事实库里「关于她」「重要的人」
 * 两类事实里用「叫/名字是」写出来的名字。命中的就整条吞掉，和配额一个处理方式。
 */
const NAME_PATTERNS = [
  /叫\s*([\u4e00-\u9fa5A-Za-z·]{1,8})/g,
  /名字\s*(?:是|叫|为)\s*([\u4e00-\u9fa5A-Za-z·]{1,8})/g,
]
/** 抓出来的串得像个名字才收：首字不是代词、里面不含常见虚词/动词 */
const NAME_BAD_FIRST = /[他她它我你您谁咱这那什]/
const NAME_BAD_CHARS = /[来去在是有叫的了吗呢吧啊和跟给被把让到过着]/
function looksLikeName(name: string): boolean {
  if (name.length < 2) return false
  // 英文名没有虚词问题，长一点也认
  if (/^[A-Za-z·]+$/.test(name)) return name.length <= 12
  if (name.length > 4) return false
  if (NAME_BAD_FIRST.test(name)) return false
  return !NAME_BAD_CHARS.test(name)
}

/** 正则容易顺手抓到的普通词，不算名字 */
const NAME_STOPWORDS = new Set([
  '什么',
  '谁',
  '名字',
  '朋友',
  '同事',
  '兄弟',
  '医生',
  '老师',
  '同学',
  '领导',
  '老板',
  '客户',
  '房东',
  '闺蜜',
  '对象',
  '老公',
  '老婆',
  '妈妈',
  '爸爸',
  '哥哥',
  '姐姐',
  '弟弟',
  '妹妹',
  '小猫',
  '小狗',
  '宠物',
  '自己',
  '别人',
  '大家',
  '朋友家',
])

function extractNames(text: string, out: Set<string>) {
  for (const re of NAME_PATTERNS) {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      const name = m[1].trim()
      if (!looksLikeName(name)) continue
      if (NAME_STOPWORDS.has(name)) continue
      out.add(name)
    }
  }
}

/** 当前已知的、不该出现在他日历标题里的人名 */
export function knownNames(): string[] {
  const names = new Set<string>()
  // 他自己的名字（卡片优先，和提示词里用的同源）
  const mine = getCard()?.name || getCharacter()?.name || ''
  extractNames(`我叫${mine}`, names)
  for (const f of allFacts()) {
    if (f.category !== 'identity' && f.category !== 'person') continue
    extractNames(f.text, names)
  }
  return [...names]
}

/** 标题命中已知人名时返回那个名字，否则 null */
export function titleHasKnownName(title: string): string | null {
  const t = (title ?? '').trim()
  if (!t) return null
  const lower = t.toLowerCase()
  for (const name of knownNames()) {
    if (lower.includes(name.toLowerCase())) return name
  }
  return null
}

/** 把标题带人名的 calendar_add 挑出去；其余动作原样保留 */
export function filterCalendarAddsByName(actions: CharAction[]): {
  kept: CharAction[]
  offenders: string[]
} {
  const offenders: string[] = []
  const kept = actions.filter((a) => {
    if (a.kind !== 'calendar_add') return true
    const title = String((a.payload as { title?: unknown }).title ?? '')
    const name = titleHasKnownName(title)
    if (!name) return true
    offenders.push(name)
    return false
  })
  return { kept, offenders }
}

/** 未来 days 天内要发生的「他自己的事」，按时间排序 */
export function upcomingCharEvents(now = Date.now(), days = 1) {
  return getState()
    .anniversaries.filter(
      (a) => a.kind === 'event' && a.date >= now - 6 * 3_600_000 && a.date <= now + days * 86_400_000,
    )
    .sort((a, b) => a.date - b.date)
}

/**
 * 收到她的新消息（202 落盘那一刻就记，不等生成）：活跃时间、情绪。
 * lastRead=true 表示「她把他上一条读掉了」——和今天同步聊天的时序一致。
 *
 * 这里不记抽取计数：收到消息 ≠ 聊了一轮。她连发几条会被合并成一次生成，
 * 计数得等那一次生成真的落地了再记（noteExchange）。
 */
export function observeIncoming(content: string, at = Date.now()) {
  const s = getState()
  s.lastUserAt = at
  s.lastSeenAt = Math.max(s.lastSeenAt, at)
  s.lastRead = true
  feelMessage(content)
  persist()
}

/**
 * 一次对话往返真的发生了（回复已生成、已入队）才记一笔。
 * 主动开场的轮次不记 —— 那是他单方面说话，不算「你们聊了一轮」。
 */
export function noteExchange() {
  const s = getState()
  s.pendingExtract += 1
  persist()
}

/**
 * 生成完把这轮对话留在服务端，主动消息时才有「上次聊到哪儿」可依。
 * 只更新 recent —— 活跃时间和好感度在收到消息那一刻就记过了（observeIncoming），
 * 这里再记一遍等于同一条消息加两次好感度。
 */
export function observeRecent(messages: { role: 'user' | 'assistant'; content: string; createdAt?: number }[]) {
  const s = getState()
  s.recent = messages.slice(-8).map((m) => ({
    role: m.role,
    content: m.content.slice(0, 400),
    createdAt: m.createdAt ?? Date.now(),
  }))
  persist()
}

/** 抽取调度用：是否到了该更新事实库的时候。 */
export function extractionDue(): boolean {
  const s = getState()
  if (s.pendingExtract <= 0) return false
  if (s.pendingExtract >= 8) return true
  return Date.now() - s.lastExtractedAt > 24 * 3600_000
}

/** 抽取完成后调用，清零计数。 */
export function markExtracted() {
  const s = getState()
  s.lastExtractedAt = Date.now()
  s.pendingExtract = 0
  persist()
}

export function recentChat(): { role: 'user' | 'assistant'; content: string; createdAt: number }[] {
  return getState().recent
}

/** 客户端把纪念日/在一起的日子同步过来，主动消息才知道今天是什么日子 */
export function syncTimeline(payload: {
  anniversaries?: { id: string; title: string; date: number; yearly: boolean; kind?: 'anniversary' | 'event' }[]
  togetherSince?: number
}) {
  const s = getState()
  if (Array.isArray(payload.anniversaries)) {
    s.anniversaries = payload.anniversaries
      .filter((a) => a && typeof a.title === 'string' && Number.isFinite(a.date))
      .map((a) => ({
        id: a.id,
        title: a.title,
        date: a.date,
        yearly: a.yearly,
        kind: a.kind === 'event' ? ('event' as const) : ('anniversary' as const),
      }))
      .slice(0, 50)
  }
  if (typeof payload.togetherSince === 'number') s.togetherSince = payload.togetherSince
  persist()
}

export function timeline() {
  const s = getState()
  return { anniversaries: s.anniversaries, togetherSince: s.togetherSince }
}

export function noteReasonUsed(kind: string) {
  const s = getState()
  s.reasonsToday = [...s.reasonsToday, kind].slice(-8)
  persist()
}

/**
 * 好感度是启发式的：不额外花一次 LLM 调用，靠互动信号慢慢漂。
 * 每天向基线回归一点，所以冷淡几天热度会降、常聊会升。
 */
export function adjust(delta: number, _reason?: string) {
  const s = getState()
  const today = todayKey()
  if (s.affection.tunedAt !== today) {
    const days = Math.max(1, Math.min(7, dayGap(s.affection.tunedAt, today)))
    const pull = (BASELINE - s.affection.score) * Math.min(0.35, 0.06 * days)
    s.affection.score = clamp(s.affection.score + pull)
    s.affection.tunedAt = today
  }
  s.affection.score = clamp(s.affection.score + delta)
  s.affection.mood = moodForScore(s.affection.score, Date.now() - lastActiveAt())
}

function dayGap(from: string, to: string): number {
  const a = new Date(from).getTime()
  const b = new Date(to).getTime()
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 1
  return Math.round((b - a) / 86_400_000) || 1
}

function clamp(n: number) {
  return Math.max(0, Math.min(100, Math.round(n)))
}

/** 从一条用户消息里读情绪信号（很粗糙，但便宜且够用） */
const POSITIVE = ['想你', '喜欢你', '爱你', '亲亲', '抱抱', '哈哈', '嘿嘿', '谢谢', '早安', '晚安', '辛苦了']
const NEGATIVE = ['别烦', '烦死', '闭嘴', '讨厌', '滚', '别发了', '吵', '无聊', '你好烦']

export function feelMessage(text: string) {
  const hit = (list: string[]) => list.some((w) => text.includes(w))
  if (hit(NEGATIVE)) return adjust(-8)
  if (hit(POSITIVE)) return adjust(5)
  if (text.length > 40) return adjust(2)
  return adjust(1)
}

export function currentAffection(): Affection {
  const s = getState()
  s.affection.mood = moodForScore(s.affection.score, Date.now() - lastActiveAt())
  return s.affection
}

// ------------------------------------------------------------------ 时效性事件

/** 摘要时顺带抽取的新事件；dueAt/ttlHours 由模型给出 */
export interface LoopDraft {
  text: string
  dueAt?: number | null
  ttlHours?: number | null
  nudge?: boolean
}

export function addLoops(drafts: LoopDraft[]) {
  const s = getState()
  const now = Date.now()
  for (const d of drafts) {
    const text = (d.text ?? '').trim().slice(0, 80)
    if (!text) continue
    // 模糊去重：同一件事的两种写法（「妹妹下周三生日」/「妹妹周三生日」）只留一条
    if (s.openLoops.some((l) => sameMeaning(l.text, text))) continue
    const dueAt = typeof d.dueAt === 'number' && d.dueAt > now ? d.dueAt : null
    const ttl = Math.min(72, Math.max(1, d.ttlHours ?? 12))
    s.openLoops.push({
      id: uid(),
      text,
      dueAt,
      createdAt: now,
      expiresAt: dueAt ? dueAt + 3 * 3_600_000 : now + ttl * 3_600_000,
      nudged: 0,
      // 只有抽取时明确标了「值得主动追问」才允许他主动提
      nudge: d.nudge === true,
    })
  }
  if (s.openLoops.length > MAX_LOOPS) {
    const dropped = s.openLoops.splice(0, s.openLoops.length - MAX_LOOPS)
    for (const l of dropped) retire(l.text)
  }
  persist()
}

function retire(text: string) {
  const s = getState()
  if (s.retired.some((r) => r.text === text)) return
  s.retired.push({ text, retiredAt: Date.now() })
  if (s.retired.length > 20) s.retired.splice(0, s.retired.length - 20)
}

/** 到点的 loop 移出上下文，并进入「别再提」名单 */
export function sweepLoops() {
  const s = getState()
  const now = Date.now()
  const alive: OpenLoop[] = []
  for (const l of s.openLoops) {
    if (l.expiresAt > now) alive.push(l)
    else retire(l.text)
  }
  const cutoff = now - RETIRE_HOURS * 3_600_000
  s.openLoops = alive
  s.retired = s.retired.filter((r) => r.retiredAt > cutoff)
}

export function activeLoops(): OpenLoop[] {
  sweepLoops()
  return getState().openLoops.filter((l) => l.expiresAt > Date.now())
}

/** 刚过期不久的话题，用来明确告诉模型「别再提了」 */
export function retiredTexts(): string[] {
  sweepLoops()
  return getState().retired.map((r) => r.text)
}

export function markLoopNudged(id: string) {
  const l = getState().openLoops.find((x) => x.id === id)
  if (l) {
    l.nudged += 1
    persist()
  }
}

/**
 * 删掉一条心结。默认进「别再提」名单（过期场景）；
 * 用户在设置页手动删除说明这条本来就是错的，直接抹掉，不留痕。
 */
export function forgetLoop(id: string, opts: { silent?: boolean } = {}) {
  const s = getState()
  const l = s.openLoops.find((x) => x.id === id)
  if (l && !opts.silent) retire(l.text)
  s.openLoops = s.openLoops.filter((x) => x.id !== id)
  persist()
}

/**
 * 抹掉所有关于用户的记忆痕迹：心结、退役名单、聊天尾巴、待发的主动消息。
 * 生活线（dayPlan）也一并清掉，明天会重新生成。好感度、纪念日、推送设置不动。
 */
export function wipeMemory() {
  const s = getState()
  s.openLoops = []
  s.retired = []
  s.recent = []
  s.dayPlan = null
  s.pending = []
  s.pendingExtract = 0
  persist()
}

// ------------------------------------------------------------------ 今日生活线

const LIFE_SEEDS = [
  '做一顿简单的午饭',
  '把房间收拾了一下',
  '在阳台发了会儿呆',
  '听一张老专辑',
  '写点有的没的',
  '去楼下便利店买了冰的',
  '翻以前拍的照片',
  '研究一个新做法',
  '跟朋友聊了两句',
  '补了没看完的剧',
  '出门走了很远一段路',
  '试着早睡，失败了',
]

/** 兜底骨架：工作日/周末两套时间壳，活动从 LIFE_SEEDS 里抽 */
const FALLBACK_SKELETONS: Record<
  'weekday' | 'weekend',
  { wake: number; sleep: number; blocks: { start: number; end: number; busy: boolean; work?: boolean }[] }
> = {
  weekday: {
    wake: 8,
    sleep: 23.5,
    blocks: [
      { start: 9, end: 12, busy: true, work: true },
      { start: 12.5, end: 13.5, busy: false },
      { start: 14, end: 18, busy: true, work: true },
      { start: 19.5, end: 22.5, busy: false },
    ],
  },
  weekend: {
    wake: 10,
    sleep: 24,
    blocks: [
      { start: 10.5, end: 12.5, busy: false },
      { start: 13.5, end: 17, busy: false },
      { start: 17.5, end: 19, busy: false },
      { start: 19.5, end: 23, busy: false },
    ],
  },
}

/** 日程时间戳 → 相对基准日的小时数（次日 03:30 就是 27.5） */
function planHours(plan: DayPlan, ts: number): number {
  return tsToHours(plan.dayStart, ts)
}

/** 日程时间戳 → 给人看的钟点，过了午夜标成「次日」 */
function planClock(plan: DayPlan, ts: number): string {
  return hoursToClock(planHours(plan, ts))
}

/** 基调会被拼进句子里，末尾的标点去掉，免得出现「。。」 */
function cleanMood(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().replace(/[。．.！!，,；;]+$/, '').slice(0, 40) : ''
}

/**
 * 老数据里没有 dayStart（跨午夜的时间戳需要一个基准日），这里补出来。
 * 顺带挡掉结构不完整的脏数据，避免下游拿到 NaN。
 */
function normalizePlan(plan: unknown): DayPlan | null {
  if (!plan || typeof plan !== 'object') return null
  const p = plan as Partial<DayPlan>
  if (typeof p.day !== 'string' || !p.day) return null
  if (typeof p.wakeAt !== 'number' || typeof p.sleepAt !== 'number') return null
  if (!Array.isArray(p.slots)) return null
  const dayStart = dayStartMs(p.day)
  // 老数据没有 dayStart，是旧代码写的：那时候夜行动物的日程一律被丢掉，
  // 存下来的必然是兜底日程。加上兜底日程那句固定心情，一起认出来，
  // 让它重新生成，而不是把顶班的日程当成今天定死的安排。
  const legacy = typeof p.dayStart !== 'number' || !Number.isFinite(p.dayStart)
  const mood = cleanMood(p.mood)
  const looksFallback = legacy || mood === '平常的一天'
  return {
    ...(p as DayPlan),
    mood,
    dayStart: legacy ? dayStart : (p.dayStart as number),
    fallback: p.fallback === true || looksFallback,
    slots: p.slots.filter((s) => s && typeof s.start === 'number' && typeof s.end === 'number'),
  }
}

/** 生成失败时的兜底日程：按星期几挑时间壳，活动从种子池里抽 */
function fallbackPlan(now: Date): DayPlan {
  const weekend = now.getDay() === 0 || now.getDay() === 6
  const sk = weekend ? FALLBACK_SKELETONS.weekend : FALLBACK_SKELETONS.weekday
  const dayStart = dayStartMs(todayKey(now), now)
  const acts = pick(LIFE_SEEDS, sk.blocks.length)
  return {
    day: todayKey(now),
    createdAt: Date.now(),
    dayStart,
    wakeAt: hoursToTs(dayStart, sk.wake),
    sleepAt: hoursToTs(dayStart, sk.sleep) - 60_000,
    mood: '平常的一天',
    slots: sk.blocks.map((b, i) => ({
      start: hoursToTs(dayStart, b.start),
      end: hoursToTs(dayStart, b.end),
      title: b.work ? `忙正事，顺便${acts[i]}` : acts[i],
      busy: b.busy,
    })),
    fallback: true,
  }
}

/**
 * 解析模型输出的 JSON（容忍被 ``` 包住、前后有废话的情况）。
 *
 * 「过了午夜」不算错乱：昼伏夜出的人设会写 wake=10:30、sleep=05:00，
 * 中间的活动也可能跨午夜（22:00-03:00）。所以凡是比醒来钟点更早的钟点，
 * 一律当成第二天的时间（+24 小时）。时间戳因此是单调递增的绝对毫秒，
 * 下游那些「比 wakeAt 早 = 还没醒 / 比 sleepAt 晚 = 睡了」的比较不用改。
 */
export function parsePlanJson(raw: string, now = new Date()): DayPlan | null {
  const m = /\{[\s\S]*\}/.exec(raw)
  if (!m) return null
  let obj: unknown
  try {
    obj = JSON.parse(m[0])
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object') return null
  const o = obj as Record<string, unknown>
  const day = todayKey(now)
  const dayStart = dayStartMs(day, now)
  const wakeH = clockToHours(o.wake) ?? 8
  const rawSleepH = clockToHours(o.sleep) ?? 23.5
  if (wakeH > 12) return null // 上午醒，不像话

  // 比醒来还早的钟点 = 第二天凌晨
  const afterWake = (h: number) => (h < wakeH ? h + 24 : h)
  const sleepH = afterWake(rawSleepH)
  if (sleepH - wakeH < 6 || sleepH - wakeH > 20) return null

  const wakeAt = hoursToTs(dayStart, wakeH)
  const sleepAt = hoursToTs(dayStart, sleepH) - 60_000
  const rawSlots = Array.isArray(o.slots) ? o.slots : []
  const slots: ScheduleSlot[] = []
  for (const item of rawSlots) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const title = typeof r.title === 'string' ? r.title.trim().slice(0, 30) : ''
    if (title.length < 2) continue
    const startH = clockToHours(r.start)
    const endH = clockToHours(r.end)
    if (startH === null || endH === null) continue
    const start = afterWake(startH)
    let end = afterWake(endH)
    if (end <= start) end += 24 // 只写了个跨午夜/写反了的区间，照样接住
    if (end - start > 8) continue // 一段日程不该超过八小时
    const startTs = hoursToTs(dayStart, start)
    const endTs = hoursToTs(dayStart, end)
    if (endTs < wakeAt || startTs > sleepAt + 30 * 60_000) continue
    slots.push({ start: startTs, end: endTs, title, busy: r.busy === true })
  }
  if (slots.length < 2 || slots.length > 8) return null
  slots.sort((a, b) => a.start - b.start)
  return {
    day,
    createdAt: Date.now(),
    dayStart,
    wakeAt,
    sleepAt,
    mood: cleanMood(o.mood),
    slots,
  }
}

/** 兜底日程的补考间隔：一次失败不该把一整天锁死 */
const PLAN_RETRY_GAP_MS = 40 * 60_000
/** 一天最多补考几次，省得一直拿日程去挤后台队列 */
const PLAN_MAX_ATTEMPTS = 6

/**
 * 他今天的一天。每天生成一次（懒触发，不额外加定时器），日程从角色卡人设长出来。
 * 聊天/主动消息/来信引用同一份，按当前时间取不同切片。
 * 生成不出来时先用兜底日程顶上，但兜底不算数：过一阵子还会再试，直到成功或次数用完。
 */
export async function ensureDayPlan(now = new Date()): Promise<DayPlan | null> {
  const s = getState()
  const today = todayKey(now)
  const existing = normalizePlan(s.dayPlan)
  s.dayPlan = existing
  if (existing && existing.day === today && existing.slots.length && !existing.fallback) return existing
  // 已经是真日程就锁死；兜底日程只是临时顶班，隔一会儿还能再试
  if (existing && existing.day === today && existing.slots.length) {
    if (now.getTime() - existing.createdAt < PLAN_RETRY_GAP_MS || s.planAttempts >= PLAN_MAX_ATTEMPTS) {
      return existing
    }
  }
  const character = getCharacter()
  if (!character || !currentConfig().apiKey) return existing

  const card = getCard()
  const persona = card ? cardPersona(card) : characterContext(character)
  const weekday = WEEKDAYS[now.getDay()]
  // 世界书是按「查询里包含关键词」命中的，塞日期进去永远匹配不上，得用人设原文
  const wb = worldbookContext(`${character.name}\n${persona}\n${weekday}`)
  s.planAttempts += 1
  // 他自己日历上的事（未来一天）：日程得跟日历对得上，不能日历写着面试、
  // 日程里却整天打游戏——和 commitmentGuard 是同一个道理。窗口只留一天，
  // 后天的事塞进来反而是噪音，还会把「该空出的时间」搞乱。
  const events = upcomingCharEvents(now.getTime(), 1)
  const eventHint = events.length
    ? `\n你自己日历上记着接下来的安排（今天的日程必须和它们对得上，该空出的时间空出来）：\n` +
      events.map((e) => `- ${new Date(e.date).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} ${e.title}`).join('\n') +
      '\n'
    : ''

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const raw = await complete({
        temperature: attempt === 0 ? 1.1 : 0.8,
        priority: 'later',
        label: '日程安排',
        messages: [
          {
            role: 'system',
            content:
              `你是「${character.name}」。你的人设：\n${persona}\n` +
              (wb ? `\n${wb}\n` : '') +
              eventHint +
              `\n今天是 ${today}（${weekday}）。安排你自己今天的一天。\n` +
              `要求：\n` +
              `- 符合你的人设、职业、生活场景；跟她无关，是你自己的日子；\n` +
              `- 作息完全按人设来：人设几点睡几点起就写几点，别自作主张改成早睡早起；\n` +
              `- 3-6 个时间段，覆盖醒着的大部分时间，段与段之间可以留空档；\n` +
              `- 工作日该忙就忙，周末可以松；每段 title 不超过 15 字，具体、生活化；\n` +
              `- busy=true 表示这段时间不方便一直看手机；\n` +
              `- 钟点一律用 24 小时制 "HH:MM"。如果你的作息跨过午夜（例如凌晨 5 点才睡、` +
              `上午 10 点起，或者某段时间从 22:00 干到凌晨 3:00），就照原样写那个凌晨钟点，` +
              `不要把它挪到当天范围内，也不要输出空的 slots；\n` +
              `- 只输出一个 JSON 对象，不要解释、不要代码块：\n` +
              `{"wake":"10:30","sleep":"05:00","mood":"一句话的今日基调","slots":[{"start":"22:00","end":"03:00","title":"...","busy":true}]}`,
          },
          { role: 'user', content: `今天是${weekday}，安排你的一天。` },
        ],
      })
      const plan = parsePlanJson(raw.content, now)
      if (plan) {
        s.dayPlan = plan
        persist()
        return s.dayPlan
      }
      console.warn('[agent] 日程 JSON 解析失败', attempt === 0 ? '，重试一次' : '，使用兜底日程')
    } catch (e) {
      // 网络/队列的问题重试也没用，直接兜底，下次再试
      console.error('[agent] 今日日程生成失败：', e instanceof Error ? e.message : e)
      break
    }
  }
  s.dayPlan = fallbackPlan(now)
  persist()
  return s.dayPlan
}

function planOfDay(day: string): DayPlan | null {
  const p = getState().dayPlan
  if (!p || p.day !== day || !p.slots.length) return null
  return p
}

/** 今天的日程（没有 / 不是今天 / 结构不对 → null） */
export function todayPlan(now = new Date()): DayPlan | null {
  return planOfDay(todayKey(now))
}

/**
 * 此刻真正在跑的那份日程。
 * 夜行动物的日程跨天（凌晨才睡），今天还没到起床点、而昨晚那份还没结束时，
 * 凌晨这几小时算「昨晚」，不该被当成「今天还没醒」。
 */
export function activePlan(now = new Date()): DayPlan | null {
  const today = todayPlan(now)
  if (today && now.getTime() >= today.wakeAt) return today
  const yesterday = planOfDay(todayKey(new Date(dayStartMs(todayKey(now)) - 86_400_000)))
  if (yesterday && now.getTime() <= yesterday.sleepAt) return yesterday
  return today
}

/** 现在他是什么状态：睡觉 / 忙 / 有空 */
export function availability(now = new Date()): Availability {
  const p = activePlan(now)
  if (!p) return 'free'
  const t = now.getTime()
  if (t < p.wakeAt || t > p.sleepAt) return 'sleeping'
  const slot = p.slots.find((x) => t >= x.start && t < x.end)
  return slot?.busy ? 'busy' : 'free'
}

/**
 * 他这会儿在不在线（聊天窗口顶上那个灰点）。
 *
 * 和 availability 分开：availability 是「能不能回消息」的硬闸门，忙的时候
 * 照样会回，只是慢；在线状态是给人看的，忙的时候他本来就可能没在看手机。
 * 所以忙的时段按一个固定概率掉线，掉线期间不接新消息，等忙完再一起看。
 *
 * 概率按「忙的时段」算，不是按每次请求算 —— 否则刷新一下页面状态就变了。
 * 同一个时段、同一天，结果恒定；换一天重新掷骰子。
 */
const OFFLINE_WHILE_BUSY = 0.35

export function presence(now = new Date()): { online: boolean; until: number | null } {
  const p = activePlan(now)
  if (!p) return { online: true, until: null }
  const t = now.getTime()
  if (t < p.wakeAt || t > p.sleepAt) return { online: false, until: null }
  const slot = p.slots.find((x) => t >= x.start && t < x.end)
  if (!slot?.busy) return { online: true, until: null }
  const seed = `${p.day}:${slot.start}:${slot.title}`
  let h = 2166136261
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  const roll = ((h >>> 0) % 1000) / 1000
  return roll < OFFLINE_WHILE_BUSY ? { online: false, until: slot.end } : { online: true, until: null }
}

/** 忙/睡到什么时候：空闲返回 null。调度器用它决定下次决策时间 */
export function busyUntil(now = new Date()): number | null {
  const p = activePlan(now)
  if (!p) return null
  const t = now.getTime()
  if (t < p.wakeAt) return p.wakeAt
  // 计划里的就寝时间可能已经过了（比如没按点睡），别把调度器推到过去
  if (t > p.sleepAt) return Math.max(p.sleepAt + 3_600_000, t + 30 * 60_000)
  const slot = p.slots.find((x) => t >= x.start && t < x.end)
  return slot?.busy ? slot.end : null
}

/** 当前时间块提示：他现在在干嘛。聊天和主动消息共用，保证口径一致 */
export function nowDoing(now = new Date()): string {
  const p = activePlan(now)
  if (!p) return ''
  const t = now.getTime()
  if (t < p.wakeAt) return `你还没醒（打算 ${planClock(p, p.wakeAt)} 起）。`
  if (t > p.sleepAt) return `你已经睡下了（${planClock(p, p.sleepAt)} 左右睡的）。`
  const slot = p.slots.find((x) => t >= x.start && t < x.end)
  if (!slot) return `现在是空档，你手上没安排事${p.mood ? `，基调：${p.mood}` : ''}。`
  return `现在 ${planClock(p, t)}，你在：${slot.title}${slot.busy ? '（正忙，不方便一直看手机）' : ''}。`
}

/** 今天已经过去的时段：主动消息只能从这些里挑，不会谎报还没发生的事 */
export function doneSlots(now = new Date()): ScheduleSlot[] {
  return activePlan(now)?.slots.filter((x) => x.end <= now.getTime()) ?? []
}

/** 全天概要：来信、备忘这类不看「现在」的场景用 */
export function dayPlanText(now = new Date()): string {
  const p = activePlan(now)
  if (!p) return ''
  const label = p.day === todayKey(now) ? '你自己今天的日程' : `你自己昨晚（${p.day}）的日程`
  const parts = p.slots.map((x) => `${planClock(p, x.start)}-${planClock(p, x.end)} ${x.title}`)
  return `${label}（${planClock(p, p.wakeAt)} 醒，${planClock(p, p.sleepAt)} 睡${
    p.mood ? `，基调：${p.mood}` : ''
  }）：${parts.join('；')}。可以自然地提，但不要每条都报一遍。`
}

/**
 * 没有真日程（没生成 / 只是兜底日程）时，禁止在留言、搭话里许诺具体的时间和地点。
 *
 * 事故复盘：首页留言写了「晚上去馆子」，可那天压根没生成真日程，行程里也没这件事，
 * 等于替他许了一个他自己都不知道的约。真日程在的时候不设这条，他本来就知道自己要干嘛。
 */
export function commitmentGuard(now = new Date()): string {
  const p = activePlan(now)
  if (p && !p.fallback) return ''
  return (
    '注意：你今天没有一份真正安排过的日程，不知道自己要去哪、要做什么。' +
    '不要许诺具体的时间或地点（例如「晚上去馆子」「七点等你」「下班去接你」），' +
    '也不要说「之前说过」「上次约好」这类没有依据的话。可以说此刻的心情、想念、观察，那些不需要日程。\n'
  )
}

function pick<T>(list: T[], n: number): T[] {
  const copy = [...list]
  const out: T[] = []
  while (out.length < n && copy.length) out.push(copy.splice(Math.floor(Math.random() * copy.length), 1)[0])
  return out
}

// ------------------------------------------------------------------ 待投递队列

export function queueMessage(
  content: string,
  reason: string,
  deliverAt = Date.now(),
  actions?: CharAction[],
): PendingMessage {
  const s = getState()
  const msg: PendingMessage = {
    id: uid(),
    content,
    createdAt: Date.now(),
    deliverAt,
    reason,
    pushed: false,
    ...(actions && actions.length ? { actions } : {}),
  }
  s.pending = [...s.pending, msg].slice(-20)
  s.sentToday += 1
  s.lastCharAt = msg.createdAt
  s.lastRead = false
  persist()
  broadcast('pulse', { messageId: msg.id })
  return msg
}

/** 一条没被确认的回复能活多久，过期就丢掉（她大概永远不会再要它了） */
const REPLY_TTL = 12 * 60 * 60 * 1000
/** 一条压着没发的主动消息能活多久 */
const PULSE_TTL = 3 * 24 * 60 * 60 * 1000

/**
 * 回复已经生成、但她在收到之前就走了：塞进补发队列，下次打开页面照常送达。
 * 和主动消息不同，这是「回话」不是「搭话」，所以不占 maxPerDay 配额，
 * 也不动 lastCharAt —— 那是「送达」时才记的（recordCharReply），
 * 生成完压到早上再发，中间这几小时他还算没开过口。
 *
 * messageId 必须一路带上：前端拿它当气泡 id，recall 动作也拿它当句柄，
 * 补发时换了 id，「撤回这条」就指不到原来那句话了。
 */
export function queueReply(
  content: string,
  opts: {
    messageId?: string;
    actions?: CharAction[];
    persist?: boolean;
    /** 她什么时候「收到」这条回复；默认立刻。延迟回复靠它压着 */
    deliverAt?: number;
    /** 模型的思考过程，只给前端折叠展示 */
    thinking?: string;
  } = {},
): PendingMessage {
  const s = getState()
  const msg: PendingMessage = {
    id: uid(),
    content,
    createdAt: Date.now(),
    deliverAt: opts.deliverAt ?? Date.now(),
    reason: '回复了你',
    pushed: false,
    kind: 'reply',
    ...(opts.messageId ? { messageId: opts.messageId } : {}),
    ...(opts.actions && opts.actions.length ? { actions: opts.actions } : {}),
    ...(opts.thinking ? { thinking: opts.thinking } : {}),
  }
  s.pending = [...s.pending, msg].slice(-20)
  s.lastRead = false
  // 调用方自己还要接着改状态（记账本、记时间）时可以先不写盘，最后统一 persist 一次
  if (opts.persist !== false) persist()
  broadcast('reply', { messageId: msg.id })
  return msg
}

/** 超时没被确认的回复 / 压太久没发出去的主动消息 */
function expired(m: PendingMessage, now: number): boolean {
  return now - m.createdAt > (m.kind === 'reply' ? REPLY_TTL : PULSE_TTL)
}

/** 清掉过期的，返回有没有删过（删过才值得写一次盘） */
function gc(now: number): boolean {
  const s = getState()
  const keep = s.pending.filter((m) => !expired(m, now))
  if (keep.length === s.pending.length) return false
  s.pending = keep
  return true
}

/** 到点可投递的主动消息（不含待确认的回复，回复走 pendingRepliesToPush） */
export function deliverable(now = Date.now()): PendingMessage[] {
  return getState().pending.filter((m) => m.kind !== 'reply' && m.deliverAt <= now)
}

/** 页面打开后取走攒下的主动消息（补发）；还没到投递时间的留在队列里 */
export function takePending(now = Date.now()): PendingMessage[] {
  const s = getState()
  const out = s.pending.filter((m) => m.kind !== 'reply' && m.deliverAt <= now)
  if (!out.length && !gc(now)) return out
  s.pending = s.pending.filter((m) => m.deliverAt > now || m.kind === 'reply')
  persist()
  return out
}

/** 只读读取到期待投递的主动消息；客户端写入聊天后需显式回执。 */
export function pendingPulses(now = Date.now()): PendingMessage[] {
  if (gc(now)) persist()
  return getState().pending.filter((m) => m.kind !== 'reply' && m.deliverAt <= now)
}

/** 客户端已将主动消息写入聊天后回执；回复仍由 ackReply 单独处理。 */
export function ackPulses(ids: string[], now = Date.now()): number {
  const s = getState()
  const idSet = new Set(ids)
  const before = s.pending.length
  s.pending = s.pending.filter(
    (m) => m.kind === 'reply' || !idSet.has(m.id) || m.deliverAt > now,
  )
  const acked = before - s.pending.length
  if (acked) persist()
  return acked
}

/**
 * 所有还没被确认、且已经到了投递时间的回复，按时间顺序。
 * 只读不删：前端拿到后先渲染成气泡，再单独 ack。中途再挂一次也还在队列里。
 *
 * 没到 deliverAt 的一条都不给：延迟回复还在「他正在打字」的时间里压着，
 * 提前送出去等于秒回，前端也就没法靠「还没到」显示未读/已读。
 *
 * 例外是「已经送达过、只是没回执」的那批：正常路径下前端渲染完就会 ack，
 * 队列里留不住；能留到下次打开页面的，只可能是响应压根没到她手上
 * （进程被重启、连接断了、页面关了）。所以这里顺手补推一条通知 ——
 * 否则她永远不知道他其实回过话，只会觉得他又没理人。
 */
export function pendingReplies(now = Date.now()): PendingMessage[] {
  if (gc(now)) persist()
  const list = getState().pending.filter((m) => m.kind === 'reply' && m.deliverAt <= now)
  // 正文到这一刻才算真的交到她手上：lastCharAt 记投递时间，lastRead 归位
  if (list.length) recordCharReply(now)
  for (const m of list) {
    if (m.pushed) continue
    // 动态 import：push.ts 依赖 agent.ts，静态引会成环
    void import('./push.ts')
      .then((p) => p.pushPending(m))
      .catch(() => undefined)
  }
  return list
}

/** 她确实看到这条回复了：从队列里销账 */
export function ackReply(messageId: string): boolean {
  const s = getState()
  const before = s.pending.length
  s.pending = s.pending.filter((m) => !(m.kind === 'reply' && m.messageId === messageId))
  if (s.pending.length === before) return false
  // 前端没走 pendingReplies 就直接 ack 的路径（比如刷新后补回执）也要记上
  recordCharReply()
  persist()
  return true
}

/**
 * 到点、且还没推过的回复。心跳兜底用：/api/chat 那条推送可能整个没发出去
 * （她关页面时浏览器把请求一起掐了），推过一次就不再推，免得重复打扰。
 */
export function pendingRepliesToPush(now = Date.now()): PendingMessage[] {
  if (gc(now)) persist()
  return getState().pending.filter((m) => m.kind === 'reply' && m.deliverAt <= now && !m.pushed)
}

export function peekPending(): PendingMessage[] {
  return getState().pending
}

export function markPushed(id: string) {
  const m = getState().pending.find((x) => x.id === id)
  if (m) {
    m.pushed = true
    persist()
  }
}

// ---------------------------------------------------------------------- 对话轮次

/** 一个结束的轮次（done/error）在盘上留多久，够前端把回执和正文取走 */
const TURN_TTL = 30 * 60 * 1000
/** 最多留几个轮次，防止 agent.json 无限膨胀 */
const TURN_CAP = 20

/**
 * 清掉早就结束的旧轮次。只在动 turns 的时候顺手调，不单独定时。
 * 没生成完的（pending/generating）永远留着 —— 那是他还没说完的话。
 */
function gcTurns(now = Date.now()): void {
  const s = getState()
  const alive = s.turns.filter((t) => t.status === 'pending' || t.status === 'generating')
  const recent = s.turns
    .filter((t) => t.status !== 'pending' && t.status !== 'generating')
    .filter((t) => now - (t.finishedAt ?? t.createdAt) <= TURN_TTL)
    .slice(-TURN_CAP)
  s.turns = [...alive, ...recent].sort((a, b) => a.createdAt - b.createdAt)
}

/**
 * 登记一轮待生成的回复。
 *
 * 她连发几条时不该换来几轮回复 —— 那既不像人，也会让模型对着半句话作答。
 * 所以只要还有一轮没开始生成，新消息就并进去、覆盖 payload（payload 里带的是
 * 完整对话，后一条天然包含前一条），dueAt 也顺延：她还在打字，就再等等。
 *
 * 顺延有上限（MERGE_WINDOW）：从这一轮第一次登记算起，最多压这么久。
 * 否则一个一直不停打字的人会让回复永远发不出来。
 */
export function openTurn(payload: unknown, dueAt = Date.now(), wokeAt?: number): TurnState {
  const s = getState()
  const now = Date.now()
  const open = s.turns.find((t) => t.status === 'pending')
  if (openInline(open)) {
    open.payload = payload
    open.dueAt = Math.min(dueAt, (open.firstAt ?? open.createdAt) + MERGE_WINDOW)
    // 并进来的这条也是睡着时发的：保留最早的醒来时刻，别被后来的覆盖
    if (wokeAt !== undefined) open.wokeAt = Math.min(open.wokeAt ?? wokeAt, wokeAt)
    persist()
    return open
  }
  const turn: TurnState = {
    id: uid(),
    payload,
    dueAt,
    status: 'pending',
    startedAt: null,
    finishedAt: null,
    error: null,
    messageId: null,
    deliverAt: null,
    createdAt: now,
    firstAt: now,
    ...(wokeAt !== undefined ? { wokeAt } : {}),
  }
  gcTurns(now)
  s.turns = [...s.turns, turn]
  persist()
  return turn
}

/** 合并窗口：从这一轮第一次登记起，最多压这么久就必须开口 */
const MERGE_WINDOW = 4 * 60 * 1000

function openInline(t: TurnState | undefined): t is TurnState {
  return !!t && t.status === 'pending'
}

export function getTurn(id: string): TurnState | undefined {
  return getState().turns.find((t) => t.id === id)
}

/** 到点该生成的轮次，按登记顺序 */
export function dueTurns(now = Date.now()): TurnState[] {
  return getState().turns.filter((t) => t.status === 'pending' && t.dueAt <= now)
}

/** 标记为生成中并返回快照；不在队里（被重启清了）返回 undefined，调用方据此跳过 */
export function claimTurn(id: string): TurnState | undefined {
  const t = getState().turns.find((x) => x.id === id && x.status === 'pending')
  if (!t) return undefined
  t.status = 'generating'
  t.startedAt = Date.now()
  persist()
  broadcast('turn', { turnId: id, status: t.status })
  return t
}

/** 生成成功：正文已入队，payload 落盘即丢，只留回执需要的元信息 */
export function finishTurn(id: string, messageId: string, deliverAt: number, thinking?: string): void {
  const t = getState().turns.find((x) => x.id === id)
  if (!t) return
  t.status = 'done'
  t.payload = null
  t.messageId = messageId
  t.deliverAt = deliverAt
  if (thinking) t.thinking = thinking
  t.finishedAt = Date.now()
  persist()
  broadcast('turn', { turnId: id, status: t.status })
}

/** 生成失败：留下错误文本给状态接口，重试靠前端重新 POST 一条 */
export function failTurn(id: string, error: string): void {
  const t = getState().turns.find((x) => x.id === id)
  if (!t) return
  t.status = 'error'
  t.payload = null
  t.error = error
  t.finishedAt = Date.now()
  persist()
  broadcast('turn', { turnId: id, status: t.status })
}

/** 进程重启时把卡在 generating 的轮次退回 pending，重启后照常再生成 */
export function requeueStalledTurns(): number {
  const s = getState()
  let n = 0
  for (const t of s.turns) {
    if (t.status === 'generating') {
      t.status = 'pending'
      t.startedAt = null
      n += 1
    }
  }
  if (n) persist()
  return n
}

/**
 * 轮次生成成功后，正文其实躺在补发队列里（queueReply 时带了同一个 messageId）。
 * 状态接口靠它把正文取回去，前端收到轮次事件后即可读取。
 */
export function replyByMessageId(messageId: string): PendingMessage | undefined {
  return getState().pending.find((m) => m.kind === 'reply' && m.messageId === messageId)
}

/** 给快照用的回执：每个轮次的 id + 状态 + 关键时间，不带 payload */
export function turnReceipts(): {
  id: string;
  status: TurnState['status'];
  startedAt: number | null;
  deliverAt: number | null;
}[] {
  return getState().turns.map((t) => ({
    id: t.id,
    status: t.status,
    startedAt: t.startedAt,
    deliverAt: t.deliverAt,
  }))
}

// ---------------------------------------------------------------------- 推送订阅

export function addPushSub(sub: PushSubscriptionJson) {
  const s = getState()
  if (!sub?.endpoint || !sub.keys?.p256dh) return s.pushSubs.length
  if (!s.pushSubs.some((x) => x.endpoint === sub.endpoint)) {
    s.pushSubs.push(sub)
    persist()
  }
  return s.pushSubs.length
}

export function removePushSub(endpoint: string) {
  const s = getState()
  s.pushSubs = s.pushSubs.filter((x) => x.endpoint !== endpoint)
  persist()
  return s.pushSubs.length
}

export function pushSubs(): PushSubscriptionJson[] {
  return getState().pushSubs
}

// ---------------------------------------------------------------------- 设置

export function updatePulseSettings(patch: Partial<PulseSettings>): PulseSettings {
  const s = getState()
  const next: PulseSettings = { ...s.pulse, ...patch }
  next.minGapMinutes = clampNum(next.minGapMinutes, 15, 24 * 60, DEFAULT_PULSE.minGapMinutes)
  next.maxPerDay = Math.round(clampNum(next.maxPerDay, 0, 20, DEFAULT_PULSE.maxPerDay))
  next.quietStartHour = Math.round(clampNum(next.quietStartHour, 0, 23, DEFAULT_PULSE.quietStartHour))
  next.quietEndHour = Math.round(clampNum(next.quietEndHour, 0, 23, DEFAULT_PULSE.quietEndHour))
  next.idleAfterMinutes = clampNum(next.idleAfterMinutes, 1, 720, DEFAULT_PULSE.idleAfterMinutes)
  s.pulse = next
  if (next.enabled && next.maxPerDay > 0) {
    s.nextThinkAt = Math.min(s.nextThinkAt || Date.now(), Date.now() + 60_000)
  }
  persist()
  return next
}

function clampNum(v: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(v)) return fallback
  return Math.max(min, Math.min(max, v))
}

/** 对外暴露的只读快照 */
export function agentSnapshot() {
  const s = getState()
  sweepLoops()
  const now = new Date()
  return {
    affection: currentAffection(),
    loops: s.openLoops.map((l) => ({ id: l.id, text: l.text, dueAt: l.dueAt, expiresAt: l.expiresAt })),
    dayPlan: todayPlan(now),
    availability: availability(now),
    busyUntil: busyUntil(now),
    presence: presence(now),
    pulse: s.pulse,
    lastUserAt: s.lastUserAt,
    lastSeenAt: s.lastSeenAt,
    lastCharAt: s.lastCharAt,
    sentToday: s.sentToday,
    nextThinkAt: s.nextThinkAt,
    pending: peekPending(),
    turns: turnReceipts(),
    pushReady: s.pushSubs.length,
  }
}
