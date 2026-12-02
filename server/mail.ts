import { existsSync, readFileSync } from 'node:fs'
import { writePrivate } from './persist.ts'
import { resolve } from 'node:path'
import { complete } from './llm.ts'
import { currentConfig } from './settings.ts'
import { characterContext } from './prompt.ts'
import type { CharacterPayload } from './prompt.ts'
import { seedCard, withCard } from './card.ts'
import { readEvents } from './events.ts'
import { collectTopics, decideMail, nextMailAt, renderTopics, MATERIAL_DAYS } from './mail-topics.ts'
import { broadcast } from './notify.ts'

/** 一封他写来的信 */
export interface Mail {
  id: string
  title: string
  body: string
  createdAt: number
  read: boolean
  /** 回信往来，按时间顺序 */
  replies?: MailReply[]
}

export interface MailReply {
  author: 'user' | 'char'
  text: string
  createdAt: number
}

export interface MailSettings {
  enabled: boolean
  /** 随机间隔范围（小时） */
  minHours: number
  maxHours: number
}

interface MailState {
  mails: Mail[]
  /** 下一封计划的生成时间戳；null 表示还没排期 */
  nextAt: number | null
  settings: MailSettings
  character: CharacterPayload | null
}

const FILE = resolve(process.cwd(), 'data', 'mail.json')

const DEFAULT_SETTINGS: MailSettings = { enabled: true, minHours: 72, maxHours: 120 }
/** 首次启动后先来一封演示信（毫秒） */
const FIRST_MAIL_DELAY = 2 * 60_000
/** 生成失败后的重试间隔 */
const RETRY_DELAY = 30 * 60_000
/** 调度器轮询粒度 */
const TICK = 30_000

/**
 * 超时又实在没素材时的兜底由头。
 * 注意这是兜底而非常规：常规情况下主题来自事件流（见 mail-topics.ts），
 * 随机抽主题正是以前「按主题表按时交稿」的来源。
 */
const FALLBACK_NOTES = [
  '没什么事由，就是忽然想到她',
  '写点今天路上的、手边的细节',
  '畅想一下以后要一起做的事',
  '说一件他一直想做的小约定',
]

/** 写信时注入的额外上下文（时间/日程），由 app.ts 接线，避免和 agent.ts 循环引用 */
let mailContext: (() => string) | null = null

/** 判断「现在该不该写」需要的活体状态，同样由 app.ts 接线 */
export interface MailGateContext {
  availability: 'sleeping' | 'busy' | 'free'
  /** 他睡到什么时候醒（清醒时 0/null） */
  busyUntil?: number | null
  /** 上一条消息（她或他）的时间 */
  lastChatAt: number
  /** 她上次出现的时间 */
  lastUserAt: number
  /** 最近的聊天原文，用来判断「这事聊过了就别再写」 */
  recentChat: string[]
  /** 事件流里没有、只有服务端知道的事：共读进度、昨晚的梦、快到的纪念日 */
  extras: string[]
}

let gateContext: (() => MailGateContext) | null = null

export function setMailContextProvider(fn: () => string) {
  mailContext = fn
}

export function setMailGateProvider(fn: () => MailGateContext) {
  gateContext = fn
}

/** 几天前写的信，只精确到「今天/昨天/N 天前」——聊天里提一句用不着分钟级 */
function agoLabel(at: number, now: number): string {
  const days = Math.floor((now - at) / 86_400_000)
  return days <= 0 ? '今天' : days === 1 ? '昨天' : `${days} 天前`
}

/** 他最近写过的信（标题 + 开头），供聊天提示词回灌；app.ts 接线，避免和 prompt.ts 成环 */
export function recentLettersText(): string {
  const now = Date.now()
  return getState()
    .mails.slice(0, 3)
    .map((m) => `[${agoLabel(m.createdAt, now)}]《${m.title}》：${m.body.replace(/\s+/g, ' ').slice(0, 70)}`)
    .join('\n')
}

let state: MailState | null = null
let generating = false
let timer: ReturnType<typeof setInterval> | null = null
/** 上一次因闸门被挡下的原因；只在原因变化时打日志，避免每 30 秒刷一条 */
let lastDeferReason: string | null = null

/** 老配置（一天一封）：从没手动调过的人，升级后不该继续被轰炸 */
const LEGACY_SETTINGS: MailSettings = { enabled: true, minHours: 24, maxHours: 48 }

function migrateSettings(s: MailSettings): MailSettings {
  if (s.minHours === LEGACY_SETTINGS.minHours && s.maxHours === LEGACY_SETTINGS.maxHours) {
    return { ...s, ...DEFAULT_SETTINGS, enabled: s.enabled }
  }
  return s
}

function load(): MailState {
  try {
    if (existsSync(FILE)) {
      const raw = JSON.parse(readFileSync(FILE, 'utf8')) as Partial<MailState>
      return {
        mails: Array.isArray(raw.mails) ? raw.mails : [],
        nextAt: typeof raw.nextAt === 'number' ? raw.nextAt : null,
        settings: migrateSettings({ ...DEFAULT_SETTINGS, ...(raw.settings ?? {}) }),
        character: raw.character ?? null,
      }
    }
  } catch {
    /* 文件损坏时重新开始 */
  }
  return { mails: [], nextAt: null, settings: { ...DEFAULT_SETTINGS }, character: null }
}

function getState(): MailState {
  if (!state) state = load()
  return state
}

function persist() {
  broadcast('mail')
  writePrivate(FILE, JSON.stringify(getState(), null, 2))
}

function uid() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36)
}

/**
 * 「他想写下一封」的间隔。下界留半小时余量：正好落在闸门线上时，
 * 到点总差那么几分钟，看起来就像一直在拖延。
 */
function randomIntervalMs(s: MailSettings): number {
  const min = Math.max(0.1, Math.min(s.minHours, s.maxHours)) + 0.5
  const max = Math.max(min, Math.max(s.minHours, s.maxHours) + 0.5)
  return (min + Math.random() * (max - min)) * 3600_000
}

/** 闸门里的活体状态 + 排期：返回「最早值得动手」的时间；拿不到状态时按 now 处理 */
function gateDueAt(st: MailState, now: number): number {
  const g = gateContext?.()
  return nextMailAt({
    now,
    lastMailAt: st.mails[0]?.createdAt ?? 0,
    lastChatAt: g?.lastChatAt ?? 0,
    lastUserAt: g?.lastUserAt ?? 0,
    availability: g?.availability ?? 'free',
    busyUntil: g?.busyUntil ?? null,
    minHours: st.settings.minHours,
    maxHours: st.settings.maxHours,
  })
}

/** 素材清单（事件驱动）；拿不到活体状态时返回空串，交给兜底由头 */
function materialText(now: number): { material: string; filtered: string[] } {
  if (!gateContext) return { material: '', filtered: [] }
  try {
    const g = gateContext()
    const plan = collectTopics({
      now,
      events: readEvents({
        kinds: ['game', 'action', 'journal'],
        since: now - MATERIAL_DAYS * 86_400_000,
        limit: 400,
      }),
      recentMailText: getState()
        .mails.slice(0, 4)
        .map((m) => `${m.title}\n${m.body}`),
      recentChat: g.recentChat,
      extras: g.extras,
    })
    return { material: renderTopics(plan, now), filtered: plan.filtered }
  } catch (e) {
    console.error('[mail] 素材收集失败：', e instanceof Error ? e.message : e)
    return { material: '', filtered: [] }
  }
}

function buildMailMessages(
  character: CharacterPayload,
  previous: Mail[],
  opts: { themeOverride?: string; material?: string; note?: string } = {},
) {
  const { themeOverride, material, note } = opts
  // 最近几封的正文（不只是标题）：标题不重复但正文同质，正是以前「重复感」的来源
  const recentBodies = previous
    .slice(0, 3)
    .map((m) => `《${m.title}》：${m.body.replace(/\s+/g, ' ').slice(0, 90)}`)
    .join('\n')
  const system =
    `${characterContext(character)}\n\n` +
    (mailContext ? `${mailContext()}\n\n` : '') +
    (material ? `${material}\n\n` : '') +
    (note ? `这封信的由头：${note}\n\n` : '') +
    `现在不是聊天，而是你隔了几天，主动给她写一封短信。\n` +
    `要求：像手写信又像发微信，口语、温柔，120-200 字，不用列表。\n` +
    (themeOverride
      ? `这封信必须围绕：${themeOverride}。除此之外别扯别的主题。\n`
      : material
        ? `挑上面一两件事写透，别把它们串成流水账，也别一件都提。\n`
        : `想写什么就写什么，但要具体：一个画面、一个细节，别写「最近好吗」这种空话。\n`) +
    `只写此刻的想法，已经过去的时效性事件（前一晚的睡觉、饭点）不要再提。\n` +
    `格式：第一行是信件标题（12 字以内，不要书名号），空一行，然后写正文。不要署名、不要日期。\n` +
    (recentBodies
      ? `下面这些是你最近几封里已经说过的话，换个由头、换个说法，别再写一遍：\n${recentBodies}\n`
      : '')
  return [
    { role: 'system' as const, content: system },
    { role: 'user' as const, content: '（写一封现在想写的信吧）' },
  ]
}

/** 调 LLM 生成一封信并入库，返回新邮件 */
export async function generateMail(themeOverride?: string): Promise<Mail> {
  const s = getState()
  if (!s.character) throw new Error('还没有注册角色，等前端打开一次 App 即可')
  if (!currentConfig().apiKey) throw new Error('服务端未配置 API key')

  // 里程碑生成（比如共读读完一章）走的是「确有事由」这条路，不需要再找素材
  const material = themeOverride ? '' : materialText(Date.now()).material
  const note =
    themeOverride || material
      ? ''
      : FALLBACK_NOTES[Math.floor(Math.random() * FALLBACK_NOTES.length)]

  const raw = await complete({
    temperature: 1.0,
    priority: 'later',
    label: '写信',
    messages: buildMailMessages(s.character, s.mails, { themeOverride, material, note }),
  })

  const nl = raw.content.indexOf('\n')
  const firstLine = (nl === -1 ? raw.content : raw.content.slice(0, nl))
    .replace(/^[《【[#*\s]+|[》】\]*\s]+$/g, '')
    .trim()
  const body = (nl === -1 ? '' : raw.content.slice(nl + 1)).trim() || raw.content

  const mail: Mail = {
    id: uid(),
    title: firstLine.slice(0, 24) || '写给你',
    body,
    createdAt: Date.now(),
    read: false,
  }
  s.mails = [mail, ...s.mails].slice(0, 100)
  s.nextAt = Date.now() + randomIntervalMs(s.settings)
  persist()
  console.log(`[mail] 新邮件《${mail.title}》，下一封在 ${Math.round((s.nextAt - Date.now()) / 3600_000)} 小时后`)
  void pushMailNotice({
    title: s.character?.name ?? 'TA',
    body: `给你寄来一封信：《${mail.title}》`,
    tag: `mail-${mail.id}`,
  })
  return mail
}

/** 通知栏提醒；推送模块没就绪或没人订阅时静默跳过 */
async function pushMailNotice(payload: { title: string; body: string; tag: string }) {
  try {
    const { notify } = await import('./push.ts')
    const ok = await notify({ ...payload, url: '/?open=mail' })
    if (ok) console.log(`[push] 邮件已推送 ${ok} 台设备：${payload.body.slice(0, 30)}`)
  } catch (e) {
    console.error('[push] 邮件推送失败', e instanceof Error ? e.message : e)
  }
}

export function listMails(): { mails: Mail[]; nextAt: number | null; settings: MailSettings } {
  const s = getState()
  return { mails: s.mails, nextAt: s.nextAt, settings: s.settings }
}

export function markRead(ids: string[]): Mail[] {
  const s = getState()
  const set = new Set(ids)
  for (const m of s.mails) if (set.has(m.id)) m.read = true
  persist()
  return mails()
}

export function deleteMail(id: string): Mail[] {
  const s = getState()
  s.mails = s.mails.filter((m) => m.id !== id)
  persist()
  return mails()
}

/** 回一封信：先记下用户的话，再生成他的回信（延迟几分钟，像真的在写） */
export function replyToMail(id: string, text: string): Mail {
  const s = getState()
  const mail = s.mails.find((m) => m.id === id)
  if (!mail) throw new Error('这封信已经不在了')
  const body = text.trim().slice(0, 2000)
  if (!body) throw new Error('回信是空的')
  mail.replies = [...(mail.replies ?? []), { author: 'user', text: body, createdAt: Date.now() }]
  mail.read = true
  persist()
  return mail
}

/** 生成他对这封信的回信 */
export async function generateMailReply(id: string): Promise<Mail> {
  const s = getState()
  const mail = s.mails.find((m) => m.id === id)
  if (!mail) throw new Error('这封信已经不在了')
  if (!s.character) throw new Error('还没有注册角色')
  if (!currentConfig().apiKey) throw new Error('服务端未配置 API key')
  const thread = [
    `【你的信】${mail.title}\n${mail.body}`,
    ...(mail.replies ?? []).map((r) => `${r.author === 'user' ? '她的回信' : '你的回信'}：${r.text}`),
  ].join('\n\n')
  const raw = await complete({
    temperature: 0.95,
    priority: 'now',
    label: '回信',
    messages: [
      {
        role: 'system',
        content:
          `${characterContext(s.character)}\n\n` +
          `下面是你们最近的通信。请只写她最后一封信的回复，100-180 字，口语、像手写信。\n` +
          (mailContext ? `${mailContext()}\n` : '') +
          `不要标题、不要署名、不要日期、不要列表。`,
      },
      { role: 'user', content: thread },
    ],
  })
  mail.replies = [...(mail.replies ?? []), { author: 'char', text: raw.content.trim().slice(0, 1200), createdAt: Date.now() }]
  persist()
  void pushMailNotice({
    title: s.character?.name ?? 'TA',
    body: `回了你的信：《${mail.title}》`,
    tag: `mail-reply-${mail.id}-${mail.replies.length}`,
  })
  return mail
}

function mails(): Mail[] {
  return getState().mails
}

/** 当前注册的角色（共读功能也要用）；有角色卡时以卡为准 */
export function getCharacter(): CharacterPayload | null {
  return withCard(getState().character)
}

export function saveCharacter(character: CharacterPayload): void {
  const s = getState()
  s.character = {
    name: character.name,
    persona: character.persona,
    style: character.style,
    avatar: character.avatar,
    accent: character.accent,
    memory: character.memory,
    affection: character.affection,
  }
  persist()
  // 同步进角色卡（只在还没有卡时落底，之后角色卡是服务端唯一事实源）
  seedCard({
    name: character.name,
    description: character.persona,
    style: character.style,
    avatar: character.avatar,
    accent: character.accent,
  })
}

/** 共享的人设：多设备打开时先拉取这份，保证各端人设一致 */
export function publicCharacter(): CharacterPayload | null {
  const c = withCard(getState().character)
  if (!c) return null
  return { name: c.name, persona: c.persona, style: c.style, avatar: c.avatar, accent: c.accent }
}

export function updateMailSettings(patch: Partial<MailSettings>): MailSettings {
  const s = getState()
  const next: MailSettings = {
    enabled: patch.enabled ?? s.settings.enabled,
    minHours: clampHours(patch.minHours ?? s.settings.minHours),
    maxHours: clampHours(patch.maxHours ?? s.settings.maxHours),
  }
  if (next.maxHours < next.minHours) next.maxHours = next.minHours
  s.settings = next
  if (next.enabled && s.nextAt === null) s.nextAt = Date.now() + FIRST_MAIL_DELAY
  // 把间隔调长了，原本排在几分钟后的那封要按新间隔重排，否则改完设置照样马上来一封。
  // 一封都还没有时不动：那封是演示信，让它先来。
  const floor = Date.now() + Math.min(next.minHours, next.maxHours) * 3600_000
  if (next.enabled && s.mails.length > 0 && s.nextAt !== null && s.nextAt < floor) {
    s.nextAt = Date.now() + randomIntervalMs(next)
  }
  persist()
  return next
}

function clampHours(v: number): number {
  if (!Number.isFinite(v)) return 24
  return Math.min(720, Math.max(0.5, v))
}

/** 服务启动时调用：按「下次真正可写的时间」排期；失败 30 分钟后重试 */
export function startMailScheduler() {
  if (timer) return
  const s = getState()
  if (s.nextAt === null) {
    // 全新启动：几分钟后先来第一封；已有历史则按正常间隔排期
    s.nextAt = Date.now() + (s.mails.length === 0 ? FIRST_MAIL_DELAY : randomIntervalMs(s.settings))
    persist()
  }
  timer = setInterval(async () => {
    const st = getState()
    if (!st.settings.enabled || generating) return
    if (st.nextAt === null) return
    const now = Date.now()
    if (now < st.nextAt) return

    // 到点了先算「闸门最早什么时候放行」：还早就把 nextAt 挪到那个真实时间
    // （UI 的预计时间跟着变准），安静等着，不打日志。
    const due = gateDueAt(st, now)
    if (due > now) {
      if (st.nextAt !== due) {
        st.nextAt = due
        persist()
      }
      return
    }

    // 时间条件都满足了，才做完整判断（素材、聊过了没有等）
    const g = gateContext?.()
    const decision = decideMail({
      now,
      lastMailAt: st.mails[0]?.createdAt ?? 0,
      lastChatAt: g?.lastChatAt ?? 0,
      lastUserAt: g?.lastUserAt ?? 0,
      availability: g?.availability ?? 'free',
      busyUntil: g?.busyUntil ?? null,
      minHours: st.settings.minHours,
      maxHours: st.settings.maxHours,
    })
    if (!decision.write) {
      // 理论上只剩非时间因素（比如睡觉延续）能走到这里；排到下一次可能放行的点
      const nextDue = gateDueAt(st, now)
      st.nextAt = Math.max(nextDue, now + TICK)
      persist()
      if (decision.reason !== lastDeferReason) {
        lastDeferReason = decision.reason
        console.log(`[mail] 这封先不写：${decision.reason}（${new Date(st.nextAt).toLocaleString()} 再看）`)
      }
      return
    }
    lastDeferReason = null
    generating = true
    try {
      await generateMail()
    } catch (e) {
      st.nextAt = Date.now() + RETRY_DELAY
      persist()
      console.error('[mail] 生成失败：', e instanceof Error ? e.message : e)
    } finally {
      generating = false
    }
  }, TICK)
  // 不阻止进程退出
  timer.unref?.()
}
