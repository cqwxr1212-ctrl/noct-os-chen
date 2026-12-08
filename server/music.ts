/**
 * 一起听歌（拟真层）：不做音频，只做「一段有真实时间的共听记录」。
 *
 * 一次共听 = 他挑的一首歌 + 开始时间 + 时长。进度由 startedAt 现算，
 * 不存 position、不跑定时器 —— 关掉页面再回来，歌照样在往前走。
 *
 * 数据分两份：
 *   data/music.json  当前共听 + 一起听过的歌（服务端权威，多设备一致）
 *   events.jsonl     music.listen 事件（日记 / pulse / 成就以后从这里挖）
 *
 * 桌面播放器（Spotify / 网易云）的读取是另一层，见 nowplaying.ts；
 * 那边读不到时，首页就回落到这里的拟真曲目。
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { writePrivate } from './persist.ts'
import { appendEvent } from './events.ts'
import { broadcast } from './notify.ts'
import { getCharacter } from './mail.ts'
import { complete } from './llm.ts'
import { currentConfig } from './settings.ts'
import { currentAffection, nowDoing } from './agent.ts'
import { allCardEntries, renderCard } from './plates.ts'
import { selectFactsSync } from './retriever.ts'
import { renderFacts } from './facts.ts'
import { describeSince, partOfDay, todayKey } from './time.ts'
import { normalizeSource } from './nowplaying.ts'
import type { NowPlayingSource } from './nowplaying.ts'

export interface Track {
  title: string
  artist: string
  /** 毫秒；缺省按 3:30 算 */
  durationMs?: number
  /** 他点这首歌时的一句话 */
  note?: string
}

export interface Listening extends Track {
  startedAt: number
  /** 谁点的：他 / 她 */
  by: 'char' | 'user'
}

export interface ListenedTrack extends Track {
  /** 第一次一起听的时间 */
  firstAt: number
  lastAt: number
  count: number
}

/**
 * 他今天推的一首歌。
 *
 * 和 current 分开：current 是「正在一起听」，recommendation 是「他挑给你的一首」。
 * 一天一首，第一次打开音乐 App 时才生成（懒生成，不跑定时器、不推送）。
 *
 * note 是他说给你的一句话；track.note 是这首歌本身的注解。两者不混。
 */
export interface Recommendation {
  title: string
  artist: string
  /** 他说给你的一句话 */
  note: string
  /** 这首歌本身的注解（为什么挑它），可以没有 */
  about?: string
  /** YYYY-MM-DD，一天一首的判据 */
  day: string
  createdAt: number
  /** 她看过的时间；没看过就是 undefined */
  seenAt?: number
}

/**
 * 音乐偏好。
 *
 * 两种偏好性质不同，必须分开存：
 *   user  她爱听什么 —— 推荐要照顾她
 *   char  他自己偏爱什么 —— 推荐要透出他的口味
 * 冲突时以 user 为主，但允许他挑一首「他觉得她会喜欢、而她没听过」的。
 *
 * v1 只做手动编辑。以后要自动推断（从 history 统计高频歌手/风格）时，
 * 在 inferPrefs() 里补实现即可，UI 和 prompt 都不用改。
 */
export interface MusicPrefs {
  user: string[]
  char: string[]
  updatedAt: number
}

interface MusicState {
  current: Listening | null
  history: ListenedTrack[]
  recommendation?: Recommendation
  prefs?: MusicPrefs
  /** 是否允许读桌面播放器；缺省关闭，用户自己开 */
  nowPlaying?: boolean
  /** 读哪个播放器；缺省 auto（谁在放用谁） */
  nowPlayingSource?: NowPlayingSource
}

const FILE = resolve(process.cwd(), 'data', 'music.json')
const DEFAULT_DURATION = 3.5 * 60_000
const MAX_HISTORY = 200

let state: MusicState | null = null

function load(): MusicState {
  try {
    if (existsSync(FILE)) {
      const raw = JSON.parse(readFileSync(FILE, 'utf8')) as Partial<MusicState>
      return {
        current: raw.current && typeof raw.current.title === 'string' ? raw.current : null,
        history: Array.isArray(raw.history) ? raw.history : [],
        ...(raw.recommendation && typeof raw.recommendation.title === 'string'
          ? { recommendation: raw.recommendation }
          : {}),
        ...(raw.prefs ? { prefs: normalizePrefs(raw.prefs) } : {}),
        ...(typeof raw.nowPlaying === 'boolean' ? { nowPlaying: raw.nowPlaying } : {}),
        ...(raw.nowPlayingSource ? { nowPlayingSource: normalizeSource(raw.nowPlayingSource) } : {}),
      }
    }
  } catch {
    /* 文件损坏时重新开始 */
  }
  return { current: null, history: [] }
}

function getState(): MusicState {
  if (!state) state = load()
  return state
}

function persist() {
  writePrivate(FILE, JSON.stringify(getState(), null, 2))
}

function clean(track: Track): Track {
  return {
    title: String(track.title ?? '').trim().slice(0, 120),
    artist: String(track.artist ?? '').trim().slice(0, 120),
    ...(track.durationMs && track.durationMs > 0 ? { durationMs: Math.round(track.durationMs) } : {}),
    ...(track.note ? { note: String(track.note).slice(0, 200) } : {}),
  }
}

function sameTrack(a: Track, b: Track): boolean {
  return a.title === b.title && a.artist === b.artist
}

/** 当前共听是否还在放（按真实时间算，不靠定时器） */
export function isPlaying(listening: Listening, now = Date.now()): boolean {
  return now < listening.startedAt + (listening.durationMs ?? DEFAULT_DURATION)
}

/**
 * 开始一次共听。同一首歌正在放就不重开（避免重复点歌把进度清零）。
 * 返回当前状态；标题为空时抛错，由路由层转 400。
 */
export function play(track: Track, by: 'char' | 'user' = 'char', now = Date.now()): MusicState {
  const t = clean(track)
  if (!t.title) throw new Error('缺少歌名')
  const s = getState()
  if (s.current && sameTrack(s.current, t) && isPlaying(s.current, now)) return s

  s.current = { ...t, startedAt: now, by }
  recordHistory(t, now)
  persist()
  appendEvent('music.listen', { title: t.title, artist: t.artist, by, note: t.note })
  broadcast('music', { title: t.title, artist: t.artist })
  return s
}

function recordHistory(track: Track, now: number) {
  const s = getState()
  const hit = s.history.find((h) => sameTrack(h, track))
  if (hit) {
    hit.lastAt = now
    hit.count += 1
    if (track.note) hit.note = track.note
    return
  }
  s.history.push({ ...track, firstAt: now, lastAt: now, count: 1 })
  if (s.history.length > MAX_HISTORY) s.history.splice(0, s.history.length - MAX_HISTORY)
}

/** 停止共听（他/她手动结束，或歌放完了前端来收尾） */
export function stop(now = Date.now()): MusicState {
  const s = getState()
  if (!s.current) return s
  const cur = s.current
  s.current = null
  persist()
  appendEvent('music.stop', { title: cur.title, artist: cur.artist, playedMs: now - cur.startedAt })
  broadcast('music', { stopped: true })
  return s
}

/** 对外视图：进度现算，前端拿到就能直接渲染 */
export function musicStatus(now = Date.now()) {
  const s = getState()
  const cur = s.current
  const durationMs = cur?.durationMs ?? DEFAULT_DURATION
  return {
    current: cur
      ? {
          ...cur,
          durationMs,
          positionMs: Math.max(0, Math.min(durationMs, now - cur.startedAt)),
          playing: isPlaying(cur, now),
        }
      : null,
    history: [...s.history].sort((a, b) => b.lastAt - a.lastAt),
    recommendation: s.recommendation ?? null,
    prefs: getPrefs(),
    nowPlaying: nowPlayingEnabled(),
    nowPlayingSource: nowPlayingSource(),
  }
}

/**
 * 是否允许读桌面播放器。
 *
 * 默认关闭：读别人的播放器是件需要用户点头的事，不能默认开。
 * 关掉时首页只显示拟真层的曲目，不 fork 任何进程。
 */
export function nowPlayingEnabled(): boolean {
  return getState().nowPlaying === true
}

export function setNowPlayingEnabled(on: boolean): boolean {
  const s = getState()
  s.nowPlaying = !!on
  persist()
  broadcast('music', { nowPlaying: s.nowPlaying })
  return s.nowPlaying
}

/** 读哪个播放器；auto = 谁在放用谁 */
export function nowPlayingSource(): NowPlayingSource {
  return normalizeSource(getState().nowPlayingSource)
}

export function setNowPlayingSource(input: unknown): NowPlayingSource {
  const s = getState()
  s.nowPlayingSource = normalizeSource(input)
  persist()
  broadcast('music', { nowPlayingSource: s.nowPlayingSource })
  return s.nowPlayingSource
}

/** 最近一起听过的歌，给提示词 / 日记用 */
export function recentListenedText(limit = 5): string {
  const s = getState()
  if (!s.history.length) return ''
  return [...s.history]
    .sort((a, b) => b.lastAt - a.lastAt)
    .slice(0, limit)
    .map((h) => `- 《${h.title}》${h.artist ? ` — ${h.artist}` : ''}（一起听过 ${h.count} 次）`)
    .join('\n')
}

/** 他挑歌的兜底：没有模型时也能给出一首像样的晚安曲 */
const FALLBACK: Track[] = [
  { title: '把晚风暴给你', artist: '晚安歌单', note: '今天也辛苦了。' },
  { title: 'City of Stars', artist: 'Ryan Gosling & Emma Stone', note: '灯关掉之前，先听这个。' },
  { title: '夜空中最亮的星', artist: '逃跑计划', note: '抬头看看。' },
  { title: 'Moon River', artist: 'Audrey Hepburn', note: '慢一点，不着急。' },
]

/**
 * 他主动点一首歌（首页「他的晚安歌单」用）。
 * 当前有歌在放就不换；否则按日期确定性挑一首，同一天同一首，不随机跳。
 */
export function pickForToday(now = Date.now()): MusicState {
  const s = getState()
  if (s.current && isPlaying(s.current, now)) return s
  const day = Math.floor(now / 86_400_000)
  const track = FALLBACK[day % FALLBACK.length]
  return play(track, 'char', now)
}

/** 角色名，给前端兜底文案用 */
export function characterName(): string {
  return getCharacter()?.name ?? ''
}

// ------------------------------------------------------------------ 偏好

export const MAX_PREFS = 8
export const MAX_PREF_TEXT = 20

/** 清洗一条偏好：去空白、去重、截断 */
function cleanPrefList(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  const out: string[] = []
  for (const item of list) {
    const text = String(item ?? '').trim().slice(0, MAX_PREF_TEXT)
    if (!text) continue
    if (out.includes(text)) continue
    out.push(text)
    if (out.length >= MAX_PREFS) break
  }
  return out
}

function normalizePrefs(raw: unknown): MusicPrefs {
  const p = (raw ?? {}) as Partial<MusicPrefs>
  return {
    user: cleanPrefList(p.user),
    char: cleanPrefList(p.char),
    updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : Date.now(),
  }
}

/** 当前偏好；没设置过就是两个空数组 */
export function getPrefs(): MusicPrefs {
  return getState().prefs ?? { user: [], char: [], updatedAt: 0 }
}

/** 覆盖式保存偏好（UI 是标签列表，整份提交最简单） */
export function setPrefs(input: { user?: unknown; char?: unknown }, now = Date.now()): MusicPrefs {
  const s = getState()
  const next = normalizePrefs({ user: input?.user, char: input?.char, updatedAt: now })
  s.prefs = next
  persist()
  broadcast('music', { prefs: true })
  return next
}

/**
 * 自动推断偏好的接口（v1 未实现）。
 *
 * 以后从 history 里统计高频歌手 / 风格填进来即可，返回 null 表示「还推不出来」。
 * 保留这个签名是为了让 UI 和 prompt 不用跟着改。
 */
export function inferPrefs(): { user: string[]; char: string[] } | null {
  return null
}

/** 偏好是否为空（UI 空态用） */
export function prefsEmpty(p: MusicPrefs = getPrefs()): boolean {
  return p.user.length === 0 && p.char.length === 0
}

/** 把偏好渲染成提示词片段；两边都空就返回空串 */
export function renderPrefs(p: MusicPrefs): string {
  const lines: string[] = []
  if (p.user.length) lines.push(`- 她平时爱听：${p.user.join('、')}`)
  if (p.char.length) lines.push(`- 你自己偏爱：${p.char.join('、')}`)
  return lines.join('\n')
}

/**
 * 聊天时注入的音乐上下文；没有任何可说的就返回 null。
 *
 * 只给「他需要知道的」三件事，不给播放器状态：
 *   1. 他今天挑的那首（含他当时说的话）—— 否则他明天聊天时完全不记得自己挑过
 *   2. 她听没听 —— 听了才有「你听了啊」这种话可说
 *   3. 她的偏好 —— 她改过偏好，他得知道
 *
 * 刻意不写「正在播放」：拟真层没有音频，报播放进度只会让模型编出
 * 「你听到副歌了吧」这种她根本没法接的话。
 */
export function buildChatContext(now = Date.now()): string | null {
  const s = getState()
  const rec = s.recommendation
  const prefs = getPrefs()
  const lines: string[] = []

  if (rec) {
    const when = rec.day === todayKey(new Date(now)) ? '今天' : describeSince(rec.createdAt, now)
    lines.push(`- ${when}你给她挑了《${rec.title}》${rec.artist ? ` — ${rec.artist}` : ''}，留言是「${rec.note}」`)
    const heard = s.history.find((h) => sameTrack(h, rec))
    if (heard) {
      lines.push(`- 她${describeSince(heard.firstAt, now)}点开听了${heard.count > 1 ? `，一共听了 ${heard.count} 次` : ''}`)
    } else {
      lines.push('- 她还没点开听')
    }
  }

  const prefText = renderPrefs(prefs)
  if (prefText) lines.push(prefText)

  if (!lines.length) return null
  return [
    '关于音乐（你和她之间的事，不是播放器状态）：',
    ...lines,
    '想提就顺口提一句，不想提就当这轮没想到；不要每句都往歌上带，也不要报播放进度。',
  ].join('\n')
}

/** 兜底：按人设生成一份初始偏好（只在用户第一次打开偏好编辑时调用） */
const FALLBACK_CHAR_PREFS = ['老爵士', '深夜电台', '慢一点的歌']

/**
 * 按人设生成一份「他自己偏爱什么」的初始偏好。
 *
 * 只在用户第一次点开偏好编辑、且 char 为空时调用一次；生成失败就用兜底。
 * 生成结果不落盘 —— 交给用户确认/编辑后再 setPrefs，避免自动写入用户没同意的东西。
 */
export async function suggestCharPrefs(now = Date.now()): Promise<string[]> {
  const character = getCharacter()
  if (!character || !currentConfig().apiKey) return FALLBACK_CHAR_PREFS
  const card = renderCard(allCardEntries(), now)
  const system = [
    character.persona ? `你是${character.name}。${character.persona}` : `你是${character.name || '他'}。`,
    character.style ? `说话风格：${character.style}` : '',
    card,
    '',
    '列出你自己平时爱听的音乐类型或歌手，4 到 6 个。',
    '要求：',
    '- 每个不超过 8 个字，用顿号分隔，一行输出；',
    '- 要符合你的性格和年纪，不要挑烂大街的流行歌；',
    '- 不要解释，不要编号，不要出现「AI」这类词。',
  ]
    .filter(Boolean)
    .join('\n')
  try {
    const res = await complete({
      temperature: 0.9,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: '（你在想自己平时都听些什么）' },
      ],
      priority: 'later',
      label: '音乐偏好',
    })
    const items = res.content
      .split(/[、,，\n]/)
      .map((x) => x.replace(/^[\s\-*\d.、)）]+/, '').trim())
      .filter(Boolean)
    const cleaned = cleanPrefList(items)
    return cleaned.length ? cleaned : FALLBACK_CHAR_PREFS
  } catch (e) {
    console.log('[music] 偏好生成失败，用兜底：', e instanceof Error ? e.message : e)
    return FALLBACK_CHAR_PREFS
  }
}

// ------------------------------------------------------------------ 今日推荐

/** 兜底推荐：没有模型 / 生成失败时用，按日期确定性挑，同一天同一首 */
const FALLBACK_RECOMMEND: { title: string; artist: string; note: string; about: string }[] = [
  { title: '把晚风暴给你', artist: '晚安歌单', note: '今天也辛苦了，听这个吧。', about: '适合什么都不想的时候。' },
  { title: 'City of Stars', artist: 'Ryan Gosling & Emma Stone', note: '灯关掉之前，先听这个。', about: '像收工之后的一段路。' },
  { title: '夜空中最亮的星', artist: '逃跑计划', note: '抬头看看。', about: '有点吵，但心里会亮一下。' },
  { title: 'Moon River', artist: 'Audrey Hepburn', note: '慢一点，不着急。', about: '很旧的一首歌，听着像在窗边。' },
]

/** 生成中的标记：同一时刻只跑一次，避免连点几次 App 就发几次请求 */
let generating = false

function fallbackRecommendation(now: number): Recommendation {
  const day = todayKey(new Date(now))
  const pick = FALLBACK_RECOMMEND[Math.floor(now / 86_400_000) % FALLBACK_RECOMMEND.length]
  return { ...pick, day, createdAt: now }
}

/**
 * 推荐提示词。
 *
 * 关系底稿（plates）在这里的用法和聊天里相反：聊天里底稿是「你早就知道，不要提」，
 * 挑歌时它恰恰是依据 —— 挑歌本来就是「因为知道她是什么样的人，所以挑这首」。
 * 所以这里明确要求「让选择透出你对她和你们之间的了解」，但不许把底稿原文念出来。
 */
function buildRecommendMessages(now: number): { role: 'system' | 'user'; content: string }[] {
  const character = getCharacter()
  const name = character?.name ?? ''
  const aff = currentAffection()
  const card = renderCard(allCardEntries(), now)
  const facts = renderFacts(selectFactsSync(recentListenedText(8) || '音乐 歌'))
  const listened = recentListenedText(8)
  const prefs = getPrefs()
  const prefText = renderPrefs(prefs)

  const system = [
    character?.persona ? `你是${name}。${character.persona}` : `你是${name || '他'}。`,
    character?.style ? `说话风格：${character.style}` : '',
    card,
    facts ? `你对她的了解：\n${facts}` : '',
    `现在是${partOfDay(new Date(now))}。${nowDoing(new Date(now))}`,
    `当前好感度：${aff.score}/100，心情：${aff.mood}。`,
    listened ? `你们一起听过的歌：\n${listened}` : '',
    prefText ? `音乐偏好：\n${prefText}` : '',
    '',
    '你要挑一首歌推给她。要求：',
    '- 挑一首真实存在的歌，歌名和歌手都要准确，不要编造；',
    '- 挑歌要有理由：因为她最近的状态、因为你们之间的相处方式、因为现在这个时段；',
    '- 不要挑你们已经一起听过的歌；',
    '- 偏好是倾向不是硬性条件：优先照顾她爱听的，也可以带一点你自己的口味；',
    '- 如果两者冲突，以她为主，但可以挑一首你觉得她会喜欢、而她还没听过的；',
    '- 不要解释你在做什么，不要出现「AI」「模型」这类词。',
    '',
    '输出三行，不要多余内容：',
    '第一行：歌名',
    '第二行：歌手',
    '第三行：你想对她说的一句话（20 字以内，第一人称，像随口说的，不要煽情）',
    '第四行（可选）：这首歌的一句注解（20 字以内，说歌本身，不是对她说的话）',
  ]
    .filter(Boolean)
    .join('\n')

  return [
    { role: 'system', content: system },
    { role: 'user', content: '（你打开音乐 App，想给她挑一首歌）' },
  ]
}

/** 解析模型输出：前两行歌名/歌手，第三行留言，第四行注解。格式不对就返回 null。 */
function parseRecommendation(raw: string, now: number): Recommendation | null {
  const lines = raw
    .split('\n')
    .map((l) => l.replace(/^[\s\-*\d.、)）]+/, '').replace(/^《|》$/g, '').trim())
    .filter(Boolean)
  if (lines.length < 3) return null
  const [title, artist, note, about] = lines
  if (!title || !artist || !note) return null
  return {
    title: title.slice(0, 120),
    artist: artist.slice(0, 120),
    note: note.slice(0, 60),
    ...(about ? { about: about.slice(0, 60) } : {}),
    day: todayKey(new Date(now)),
    createdAt: now,
  }
}

/**
 * 拿今天的推荐。已有就直接返回；没有就生成一次（懒生成，只在打开音乐 App 时触发）。
 *
 * 失败不抛错：退回确定性兜底曲目，保证 App 里永远有东西可看。
 * 兜底结果同样落盘，所以同一天不会反复重试打模型。
 */
export async function ensureRecommendation(now = Date.now()): Promise<Recommendation> {
  const s = getState()
  const day = todayKey(new Date(now))
  if (s.recommendation?.day === day) return s.recommendation
  if (generating) return s.recommendation ?? fallbackRecommendation(now)

  generating = true
  try {
    let rec: Recommendation | null = null
    if (getCharacter() && currentConfig().apiKey) {
      try {
        const res = await complete({
          temperature: 0.95,
          messages: buildRecommendMessages(now),
          priority: 'later',
          label: '今日推荐',
        })
        rec = parseRecommendation(res.content, now)
      } catch (e) {
        console.log('[music] 今日推荐生成失败，用兜底：', e instanceof Error ? e.message : e)
      }
    }
    const next = rec ?? fallbackRecommendation(now)
    s.recommendation = next
    persist()
    appendEvent('music.recommend', { title: next.title, artist: next.artist, day: next.day })
    broadcast('music', { recommend: next.title })
    return next
  } finally {
    generating = false
  }
}

/** 她看过今天的推荐了（角标用） */
export function markRecommendationSeen(now = Date.now()): Recommendation | null {
  const s = getState()
  if (!s.recommendation || s.recommendation.seenAt) return s.recommendation ?? null
  s.recommendation.seenAt = now
  persist()
  broadcast('music', { seen: true })
  return s.recommendation
}

/** 今天的推荐还没看？给首页角标用 */
export function recommendationUnread(now = Date.now()): boolean {
  const rec = getState().recommendation
  return !!rec && rec.day === todayKey(new Date(now)) && !rec.seenAt
}
