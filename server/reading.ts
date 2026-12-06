import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { complete } from './llm.ts'
import { currentConfig } from './settings.ts'
import { getCharacter, generateMail } from './mail.ts'
import { assembleContext } from './context.ts'
import { broadcast } from './notify.ts'
import { writePrivate } from './persist.ts'

/** 一本书（服务端从 EPUB/TXT 解析出的结构化章节） */
export interface Chapter {
  title: string
  paragraphs: string[]
  /** 本章在全文中的绝对字符偏移 */
  start: number
}

export interface Book {
  id: string
  title: string
  author?: string
  /** 导入来源文件名 */
  source?: string
  chapters: Chapter[]
  totalChars: number
}

export interface NoteReply {
  author: 'char' | 'user'
  text: string
  createdAt: number
}

export interface Note {
  id: string
  chapterIndex: number
  paraIndex: number
  author: 'char' | 'user'
  text: string
  createdAt: number
  read: boolean
  replies: NoteReply[]
}

export interface ReadingState {
  book: Book | null
  /** 他的阅读位置（绝对字符偏移） */
  charPos: number
  /** 她的阅读位置 */
  userPos: number
  /** 她上次推进进度的时间，决定他是追赶、预读还是等待 */
  lastUserAdvanceAt: number
  /** 上一条批注写在哪（绝对偏移），用于距离闸门 */
  lastNotePos: number
  /** 下一条批注最早的时间 */
  nextNoteAt: number
  /** 下一条批注需要的距离（随机 2500-5000） */
  noteDistance: number
  /** 他下次可以回复批注的最早时间 */
  nextReplyAt: number
  /** 已因读完某章发过信的最大章号，避免重复 */
  mailedChapter: number
  notes: Note[]
  importedAt: number
}

/** 书架上的一行摘要 */
export interface ShelfEntry {
  id: string
  title: string
  author?: string
  source?: string
  chapters: number
  totalChars: number
  charPct: number
  userPct: number
  unread: number
  notes: number
  importedAt: number
  active: boolean
}

const DATA_DIR = resolve(process.cwd(), 'data')
const LEGACY_FILE = resolve(DATA_DIR, 'book.json')
const BOOKS_DIR = resolve(DATA_DIR, 'books')
const INDEX_FILE = resolve(BOOKS_DIR, 'index.json')
const TICK = 60_000
const NOTE_COOLDOWN = 25 * 60_000
const REPLY_COOLDOWN = 10 * 60_000
const NOTE_PROBABILITY = 0.6
/** 他每次 tick 最多追赶/预读的字符数 */
const STEP_MAX = 1500
/** 他最多领先她多少字：只提前一点点，不剧透 */
const LEAD_CHARS = 800
/** 落后之后，在这个时间窗口内把进度补平（而不是立刻贴上来） */
const CATCHUP_WINDOW = 12 * 60 * 60_000
/** 她超过这个时间没再读，他就停在她前面那一点点处等着 */
const ACTIVE_WINDOW = 12 * 60 * 60_000

interface ShelfIndex {
  activeId: string | null
  ids: string[]
}

let index: ShelfIndex | null = null
const books = new Map<string, ReadingState>()
let timer: ReturnType<typeof setInterval> | null = null

// ---------------------------------------------------------------- 存储

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function uid() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36)
}

function randDistance(): number {
  return 2500 + Math.floor(Math.random() * 2500)
}

function randBetween(min: number, max: number): number {
  return min + Math.random() * (max - min)
}

function emptyState(): ReadingState {
  return {
    book: null,
    charPos: 0,
    userPos: 0,
    lastUserAdvanceAt: 0,
    lastNotePos: 0,
    nextNoteAt: 0,
    noteDistance: randDistance(),
    nextReplyAt: 0,
    mailedChapter: -1,
    notes: [],
    importedAt: 0,
  }
}

/** 一本全新的书：进度从零开始 */
function freshState(book: Book): ReadingState {
  return {
    ...emptyState(),
    book,
    // 新书：把他当作"刚开始读"，允许他从零预读，而不是立刻判定她长期没读而停住
    lastUserAdvanceAt: Date.now(),
    nextNoteAt: Date.now() + 2 * 60_000,
    importedAt: Date.now(),
  }
}

/** 读回来的数据不可信：重算章节偏移，顺手把越界的位置夹回来 */
function normalize(raw: Partial<ReadingState>, fallbackId: string): ReadingState | null {
  const book = raw.book
  if (!book || !Array.isArray(book.chapters) || !book.chapters.length) return null
  const chapters: Chapter[] = []
  let total = 0
  for (const c of book.chapters) {
    const paragraphs = Array.isArray(c.paragraphs)
      ? c.paragraphs.filter((p): p is string => typeof p === 'string' && p.length > 0)
      : []
    if (!paragraphs.length) continue
    chapters.push({ title: str(c.title) || '正文', paragraphs, start: total })
    total += paragraphs.reduce((s, p) => s + p.length + 1, 0)
  }
  if (!chapters.length) return null
  const id = str(book.id) || fallbackId
  return {
    book: {
      id,
      title: str(book.title) || '未命名',
      author: str(book.author) || undefined,
      source: str(book.source) || undefined,
      chapters,
      totalChars: total,
    },
    charPos: Math.min(num(raw.charPos), total),
    userPos: Math.min(num(raw.userPos), total),
    lastUserAdvanceAt: num(raw.lastUserAdvanceAt),
    lastNotePos: num(raw.lastNotePos),
    nextNoteAt: num(raw.nextNoteAt),
    noteDistance: num(raw.noteDistance) > 0 ? num(raw.noteDistance) : randDistance(),
    nextReplyAt: num(raw.nextReplyAt),
    mailedChapter: num(raw.mailedChapter),
    notes: Array.isArray(raw.notes) ? raw.notes : [],
    importedAt: num(raw.importedAt) || Date.now(),
  }
}

function stateFile(id: string) {
  return resolve(BOOKS_DIR, `${id}.json`)
}

/** id 会拼进路径，只允许 uid() 生成的字符 */
function safeId(id: string): boolean {
  return /^[a-z0-9]+$/i.test(id)
}

function readStateFile(id: string): ReadingState | null {
  const file = stateFile(id)
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<ReadingState>
    return normalize(raw, id)
  } catch (e) {
    console.error(`[reading] ${basename(file)} 读取失败：`, e instanceof Error ? e.message : e)
    return null
  }
}

function writeStateFile(id: string, s: ReadingState) {
  writePrivate(stateFile(id), JSON.stringify(s, null, 2))
}

function writeIndex() {
  if (!index) return
  writePrivate(INDEX_FILE, JSON.stringify(index, null, 2))
}

/** 旧的单本书 data/book.json 迁移成书架上的第一本 */
function migrateLegacy(): ShelfIndex | null {
  if (!existsSync(LEGACY_FILE)) return null
  let state: ReadingState | null = null
  try {
    state = normalize(JSON.parse(readFileSync(LEGACY_FILE, 'utf8')) as Partial<ReadingState>, 'legacy')
  } catch {
    return null
  }
  if (!state?.book) return null
  const id = state.book.id || uid()
  state.book.id = id
  writeStateFile(id, state)
  const next: ShelfIndex = { activeId: id, ids: [id] }
  writePrivate(INDEX_FILE, JSON.stringify(next, null, 2))
  // 原文件改名保留，避免迁移失败时丢数据
  try {
    rmSync(LEGACY_FILE + '.migrated', { force: true })
    writeFileSync(LEGACY_FILE + '.migrated', readFileSync(LEGACY_FILE), 'utf8')
    writeFileSync(LEGACY_FILE, JSON.stringify({ migratedTo: `books/${id}.json` }, null, 2), 'utf8')
  } catch (e) {
    console.error('[reading] 旧文件归档失败（不影响使用）：', e instanceof Error ? e.message : e)
  }
  console.log(`[reading] 已把旧的单本书迁移到书架：《${state.book.title}》(${id})`)
  return next
}

function loadBook(id: string): ReadingState | null {
  const cached = books.get(id)
  if (cached) return cached
  if (!safeId(id)) return null
  const s = readStateFile(id)
  if (s?.book) books.set(id, s)
  return s?.book ? s : null
}

function ensureShelf(): ShelfIndex {
  if (index) return index
  const next: ShelfIndex = { activeId: null, ids: [] }
  if (existsSync(INDEX_FILE)) {
    try {
      const raw = JSON.parse(readFileSync(INDEX_FILE, 'utf8')) as Partial<ShelfIndex>
      if (Array.isArray(raw.ids)) next.ids = raw.ids.filter((id) => typeof id === 'string' && safeId(id))
      if (typeof raw.activeId === 'string' && safeId(raw.activeId)) next.activeId = raw.activeId
    } catch {
      /* 索引坏了就按目录重建 */
    }
  } else {
    const migrated = migrateLegacy()
    if (migrated) {
      index = migrated
      return index
    }
  }
  // 以目录为准补齐：索引没记到但文件存在的书也收进来
  if (existsSync(BOOKS_DIR)) {
    for (const name of readdirSync(BOOKS_DIR)) {
      const id = name.replace(/\.json$/, '')
      if (id === 'index' || !safeId(id)) continue
      if (!next.ids.includes(id)) next.ids.push(id)
    }
  }
  const alive: string[] = []
  for (const id of next.ids) {
    if (loadBook(id)) alive.push(id)
  }
  next.ids = alive
  if (!next.activeId || !alive.includes(next.activeId)) next.activeId = alive[alive.length - 1] ?? null
  index = next
  writeIndex()
  return index
}

function persist(id: string) {
  const s = books.get(id)
  if (s) writeStateFile(id, s)
  broadcast('book', { bookId: id })
}

function activeId(): string | null {
  return ensureShelf().activeId
}

/** 指定 id 优先，否则用当前在读书 */
function target(bookId?: string | null): { id: string; s: ReadingState } | null {
  const id = bookId ?? activeId()
  if (!id) return null
  const s = loadBook(id)
  return s ? { id, s } : null
}

function requireTarget(bookId?: string | null): { id: string; s: ReadingState } {
  const t = target(bookId)
  if (!t) throw new Error('还没有导入书')
  return t
}

// ---------------------------------------------------------------- 位置工具

/** 段落绝对偏移：章起点 + 前面段落长度之和 */
export function paraOffset(book: Book, chapterIndex: number, paraIndex: number): number {
  const ch = book.chapters[chapterIndex]
  if (!ch) return 0
  let off = ch.start
  for (let i = 0; i < paraIndex && i < ch.paragraphs.length; i++) {
    off += ch.paragraphs[i].length + 1
  }
  return off
}

/** 绝对偏移 -> {chapterIndex, paraIndex} */
export function locate(book: Book, pos: number): { chapterIndex: number; paraIndex: number } {
  let ci = 0
  for (let i = 0; i < book.chapters.length; i++) {
    if (book.chapters[i].start <= pos) ci = i
    else break
  }
  const ch = book.chapters[ci]
  let off = ch.start
  let pi = 0
  while (pi < ch.paragraphs.length && off + ch.paragraphs[pi].length < pos) {
    off += ch.paragraphs[pi].length + 1
    pi++
  }
  return { chapterIndex: ci, paraIndex: Math.min(pi, Math.max(0, ch.paragraphs.length - 1)) }
}

function chapterLen(ch: Chapter): number {
  return ch.paragraphs.reduce((s, p) => s + p.length + 1, 0)
}

/** 他能读到的最远处：只比她领先 LEAD_CHARS 字 */
function aheadCap(book: Book, userPos: number): number {
  return Math.min(book.totalChars, userPos + LEAD_CHARS)
}

function pct(pos: number, total: number): number {
  return Math.round((pos / Math.max(1, total)) * 100)
}

// ---------------------------------------------------------------- 书架

export function listBooks(): ShelfEntry[] {
  const shelf = ensureShelf()
  const out: ShelfEntry[] = []
  for (const id of shelf.ids) {
    const s = loadBook(id)
    if (!s?.book) continue
    const book = s.book
    out.push({
      id,
      title: book.title,
      author: book.author,
      source: book.source,
      chapters: book.chapters.length,
      totalChars: book.totalChars,
      charPct: pct(s.charPos, book.totalChars),
      userPct: pct(s.userPos, book.totalChars),
      unread: s.notes.filter((n) => !n.read).length,
      notes: s.notes.length,
      importedAt: s.importedAt,
      active: id === shelf.activeId,
    })
  }
  return out.sort((a, b) => b.importedAt - a.importedAt)
}

export function activateBook(id: string): void {
  const shelf = ensureShelf()
  if (!loadBook(id)) throw new Error('这本书不存在')
  shelf.activeId = id
  writeIndex()
}

export interface ImportPayload {
  title: string
  author?: string
  source?: string
  chapters: { title: string; paragraphs: string[] }[]
}

export interface ImportResult {
  id: string
  title: string
  chapters: number
  totalChars: number
}

export function importBook(payload: ImportPayload): ImportResult {
  const chapters: Chapter[] = []
  let total = 0
  for (const c of payload.chapters) {
    const paragraphs = c.paragraphs.map((p) => p.trim()).filter(Boolean)
    if (paragraphs.length === 0) continue
    chapters.push({ title: c.title.slice(0, 60) || '正文', paragraphs, start: total })
    total += paragraphs.reduce((s, p) => s + p.length + 1, 0)
  }
  if (chapters.length === 0) throw new Error('没有找到可阅读的段落')
  const shelf = ensureShelf()
  const id = uid()
  const book: Book = {
    id,
    title: payload.title.slice(0, 60) || '未命名',
    author: payload.author?.slice(0, 40),
    source: payload.source?.slice(0, 120),
    chapters,
    totalChars: total,
  }
  const s = freshState(book)
  books.set(id, s)
  writeStateFile(id, s)
  shelf.ids.push(id)
  // 第一本书直接成为在读书
  if (!shelf.activeId) shelf.activeId = id
  writeIndex()
  return { id, title: book.title, chapters: chapters.length, totalChars: total }
}

export function deleteBook(bookId?: string | null): void {
  const shelf = ensureShelf()
  const id = bookId ?? shelf.activeId
  if (!id || !safeId(id)) return
  books.delete(id)
  shelf.ids = shelf.ids.filter((x) => x !== id)
  if (shelf.activeId === id) shelf.activeId = shelf.ids[shelf.ids.length - 1] ?? null
  writeIndex()
  try {
    rmSync(stateFile(id), { force: true })
  } catch (e) {
    console.error('[reading] 删除书文件失败：', e instanceof Error ? e.message : e)
  }
}

export interface BookView extends ReadingState {
  id: string | null
  unread: number
}

export function getBookState(bookId?: string | null): BookView {
  const t = target(bookId)
  if (!t) return { ...emptyState(), id: null, unread: 0 }
  return { ...t.s, id: t.id, unread: t.s.notes.filter((n) => !n.read).length }
}

export function setUserPos(pos: number, bookId?: string | null): BookView {
  const t = requireBook(bookId)
  const next = Math.max(0, Math.min(t.s.book!.totalChars, Math.floor(pos)))
  // 只前进不后退：回翻重读不把进度（和他的追赶目标）拉回去
  if (next > t.s.userPos) {
    t.s.userPos = next
    t.s.lastUserAdvanceAt = Date.now()
  }
  persist(t.id)
  return getBookState(t.id)
}

function requireBook(bookId?: string | null): { id: string; s: ReadingState; book: Book } {
  const t = requireTarget(bookId)
  if (!t.s.book) throw new Error('还没有导入书')
  return { id: t.id, s: t.s, book: t.s.book }
}

// ---------------------------------------------------------------- 批注

export function addUserNote(
  chapterIndex: number,
  paraIndex: number,
  text: string,
  parentId?: string,
  bookId?: string | null,
): BookView {
  const { id, s } = requireBook(bookId)
  const clean = text.trim().slice(0, 300)
  if (!clean) throw new Error('批注不能为空')
  if (parentId) {
    // 回复某条批注（通常是他的）
    const parent = s.notes.find((n) => n.id === parentId)
    if (!parent) throw new Error('要回复的批注不存在')
    parent.replies.push({ author: 'user', text: clean, createdAt: Date.now() })
  } else {
    s.notes.push({
      id: uid(),
      chapterIndex,
      paraIndex,
      author: 'user',
      text: clean,
      createdAt: Date.now(),
      read: true,
      replies: [],
    })
  }
  // 延迟回复：1-5 分钟后（若已过冷却），否则等冷却结束
  const delay = randBetween(60_000, 5 * 60_000)
  s.nextReplyAt = Math.max(s.nextReplyAt, Date.now()) + delay
  persist(id)
  return getBookState(id)
}

export function markNotesRead(bookId?: string | null): BookView {
  const t = target(bookId)
  if (!t) return getBookState(null)
  for (const n of t.s.notes) n.read = true
  persist(t.id)
  return getBookState(t.id)
}

/** 删除一条批注（含它的回复） */
export function deleteNote(id: string, bookId?: string | null): BookView {
  const t = requireTarget(bookId)
  const idx = t.s.notes.findIndex((n) => n.id === id)
  if (idx === -1) throw new Error('批注不存在')
  t.s.notes.splice(idx, 1)
  persist(t.id)
  return getBookState(t.id)
}

// ---------------------------------------------------------------- LLM 生成

function characterLine() {
  const c = getCharacter()
  if (!c) throw new Error('还没有注册角色')
  return c
}

/**
 * 共读场景的 system 头：人设 / 文风 / 性别约定 / 事实 / 底稿 / 好感度。
 * 以前这里只拼了 persona + style + GENDER_NOTE，等于他在书页上写批注的时候
 * 完全不知道你们之间的底稿，也不知道她最近在忙什么 —— 批注就只能是泛泛的感想。
 * 检索查询用书里的原文，而不是「她昨天聊了什么」。
 */
async function readingHead(me: ReturnType<typeof characterLine>, query: string): Promise<string> {
  const { blocks } = await assembleContext('character', {
    scene: 'character',
    payload: { ...me, query },
  })
  return blocks.join('\n\n')
}

/** 最近批注摘要（控制在 ~300 字内），作为他的「阅读记忆」 */
function notesDigest(s: ReadingState): string {
  const recent = s.notes.slice(-8)
  let text = recent
    .map((n) => {
      const who = n.author === 'char' ? '我' : '她'
      return `${who}：${n.text}`
    })
    .join('\n')
  if (text.length > 300) text = text.slice(-300)
  return text
}

/** 他所在位置附近的段落窗口（±2 段） */
function windowText(s: ReadingState, pos: number): string {
  const book = s.book!
  const { chapterIndex, paraIndex } = locate(book, pos)
  const ch = book.chapters[chapterIndex]
  const lines: string[] = []
  for (let i = Math.max(0, paraIndex - 2); i <= Math.min(ch.paragraphs.length - 1, paraIndex + 2); i++) {
    lines.push(i === paraIndex ? `>>> ${ch.paragraphs[i]}` : ch.paragraphs[i])
  }
  return `【${ch.title}】\n${lines.join('\n')}`
}

/** 模型偶尔会把 >>> 标记或引号一起抄进批注 */
function tidy(text: string): string {
  return text
    .trim()
    .replace(/^>>>?\s*/, '')
    .replace(/^["「『]/, '')
    .replace(/["」』]$/, '')
    .trim()
    .slice(0, 120)
}

async function generateNote(s: ReadingState): Promise<void> {
  const book = s.book!
  const me = characterLine()
  const head = await readingHead(me, windowText(s, s.charPos))
  const raw = await complete({
    temperature: 1.0,
    priority: 'later',
    label: '共读批注',
    messages: [
      {
        role: 'system',
        content:
          `${head}\n\n` +
          `你和恋人正在共读《${book.title}》。你们各自读，并随手在书页上写批注，她能看到。\n` +
          `现在你读到了下面这段（>>> 标记的是你正停下的位置）。请写一条批注，就像随手写在书页空白处：\n` +
          `- 10-40 字，口语化，可以感叹、吐槽、联想、或轻声问她一句；\n` +
          `- 只针对眼前内容，不要剧透后面；\n` +
          `- 不要复述原文，不要写「批注」二字，不要署名，不要出现 >>> 符号。\n` +
          (s.notes.length ? `你们最近的批注（别重复语气和观点）：\n${notesDigest(s)}\n` : '') +
          `直接输出批注内容。`,
      },
      { role: 'user', content: windowText(s, s.charPos) },
    ],
  })
  const text = tidy(raw.content)
  if (!text) return
  const { chapterIndex: ci, paraIndex } = locate(book, s.charPos)
  s.notes.push({
    id: uid(),
    chapterIndex: ci,
    paraIndex,
    author: 'char',
    text,
    createdAt: Date.now(),
    read: false,
    replies: [],
  })
  console.log(`[reading] 他写了新批注：${text}`)
}

async function generateReply(s: ReadingState): Promise<void> {
  const book = s.book!
  // 找最近一条「她写的、后面还没有我的回应」的内容：可能是批注本身，也可能是某条回复
  let pending: { pos: number; text: string; onReply: (text: string) => void } | null = null
  outer: for (let i = s.notes.length - 1; i >= 0; i--) {
    const n = s.notes[i]
    const pos = paraOffset(book, n.chapterIndex, n.paraIndex)
    if (n.replies.length > 0) {
      const last = n.replies[n.replies.length - 1]
      if (last.author === 'user') {
        pending = { pos, text: last.text, onReply: (t) => n.replies.push({ author: 'char', text: t, createdAt: Date.now() }) }
        break outer
      }
      continue
    }
    if (n.author === 'user') {
      pending = { pos, text: n.text, onReply: (t) => n.replies.push({ author: 'char', text: t, createdAt: Date.now() }) }
      break outer
    }
  }
  if (!pending) return
  const me = characterLine()
  const head = await readingHead(me, `${pending.text}\n${windowText(s, pending.pos)}`)
  const raw = await complete({
    temperature: 1.0,
    priority: 'later',
    label: '共读回应',
    messages: [
      {
        role: 'system',
        content:
          `${head}\n\n` +
          `你和恋人正在共读《${book.title}》。她在书页上写了批注（或回复了你的批注），你刚好读到附近。\n` +
          `请写一条回复，直接回应她说的内容：\n` +
          `- 5-30 字，口语化，像恋人之间的小声接话；\n` +
          `- 不要重复她的原话，不要署名。\n` +
          `直接输出回复内容。`,
      },
      {
        role: 'user',
        content: `她写的：${pending.text}\n\n附近的原文：\n${windowText(s, pending.pos)}`,
      },
    ],
  })
  const text = tidy(raw.content)
  if (!text) return
  pending.onReply(text)
  console.log(`[reading] 他回复了批注：${text}`)
}

// ---------------------------------------------------------------- 推进逻辑

/**
 * 节奏模型：以她的进度为锚点。
 * - 落后：在 CATCHUP_WINDOW 内匀速补上（按剩余时间分配步长），不立刻贴上来
 * - 读平：她还在活跃期才小步预读，最多领先 LEAD_CHARS 字
 * - 她长时间没读：停在领先上限处等她，不再自己推进
 */
function advance(s: ReadingState) {
  const book = s.book!
  if (s.charPos >= book.totalChars) return
  const now = Date.now()
  // 她长时间没读了：他就停在原地等她，不追也不预读
  if (now - s.lastUserAdvanceAt > ACTIVE_WINDOW) return
  if (s.charPos < s.userPos) {
    // 追赶：把剩余差距摊到追赶窗口剩下的 tick 里，越接近窗口末尾步子越大
    const remainingMs = Math.max(TICK, s.lastUserAdvanceAt + CATCHUP_WINDOW - now)
    const ticksLeft = Math.max(1, Math.floor(remainingMs / TICK))
    const gap = s.userPos - s.charPos
    const step = Math.min(gap, Math.max(60, Math.min(STEP_MAX, gap / ticksLeft)))
    s.charPos += Math.max(1, Math.floor(step * randBetween(0.7, 1.3)))
  } else {
    // 预读：只比她领先一点点，到上限就不动了
    const cap = aheadCap(book, s.userPos)
    if (s.charPos < cap) s.charPos = Math.min(cap, s.charPos + Math.floor(randBetween(40, 240)))
  }
  // 旧数据里他可能领先很多（老的 LEAD_MAX），不往回拽，只是不再继续推进
  s.charPos = Math.max(0, Math.min(book.totalChars, s.charPos))
}

/** 里程碑：他读完一章 -> 发一封信 */
async function checkMilestones(s: ReadingState) {
  const book = s.book!
  // 已读完的章数（章末尾 <= 他的位置）
  let done = 0
  for (const ch of book.chapters) {
    if (ch.start + chapterLen(ch) <= s.charPos) done++
    else break
  }
  if (done <= s.mailedChapter + 1) return
  const doneIdx = Math.min(done, book.chapters.length) - 1
  s.mailedChapter = doneIdx
  const ch = book.chapters[doneIdx]
  const last = doneIdx >= book.chapters.length - 1
  persist(book.id)
  try {
    await generateMail(
      last
        ? `你们一起读完了《${book.title}》！聊聊你的感受，回忆一下你们共读的时光`
        : `你们共读的《${book.title}》刚读完《${ch.title}》，说说你对这一章的想法，或者猜猜后面会发生什么`,
    )
    console.log(`[reading] 里程碑信件已发送（《${book.title}》第 ${doneIdx + 1} 章）`)
  } catch (e) {
    console.error('[reading] 里程碑信件失败：', e instanceof Error ? e.message : e)
  }
}

let ticking = false

/** 推进当前在读书的进度并处理到期的批注/回复；幂等、防重入 */
export async function tick(): Promise<void> {
  if (ticking) return
  const t = target()
  if (!t?.s.book) return
  const s = t.s
  const book = s.book!
  ticking = true
  try {
    const before = s.charPos
    advance(s)
    // 没推进就不落盘、不广播：他停着等她的时候，前端不该收到任何 book 事件
    if (s.charPos !== before) persist(t.id)

    const now = Date.now()
    if (!currentConfig().apiKey || !getCharacter()) return

    // 写新批注：距离 + 冷却 + 概率三重闸门
    if (
      s.charPos - s.lastNotePos >= s.noteDistance &&
      now >= s.nextNoteAt &&
      s.charPos < book.totalChars
    ) {
      if (Math.random() < NOTE_PROBABILITY) {
        try {
          await generateNote(s)
          s.lastNotePos = s.charPos
          s.noteDistance = randDistance()
        } catch (e) {
          console.error('[reading] 批注生成失败：', e instanceof Error ? e.message : e)
        }
      }
      s.nextNoteAt = now + NOTE_COOLDOWN
      persist(t.id)
    }

    // 回复她的批注或回复
    const hasPending = s.notes.some(
      (n) =>
        (n.author === 'user' && n.replies.length === 0) ||
        (n.replies.length > 0 && n.replies[n.replies.length - 1].author === 'user'),
    )
    if (hasPending && now >= s.nextReplyAt) {
      try {
        await generateReply(s)
      } catch (e) {
        console.error('[reading] 回复生成失败：', e instanceof Error ? e.message : e)
      }
      s.nextReplyAt = Date.now() + REPLY_COOLDOWN
      persist(t.id)
    }

    if (s.charPos !== before) await checkMilestones(s)
  } finally {
    ticking = false
  }
}

/** 聊天时注入的共读上下文；没有在读书则返回 null */
export function buildChatContext(): string | null {
  const t = target()
  if (!t?.s.book) return null
  const s = t.s
  const book = s.book!
  const { chapterIndex, paraIndex } = locate(book, s.charPos)
  const ch = book.chapters[chapterIndex]
  const recentNotes = s.notes
    .slice(-5)
    .map((n) => `${n.author === 'char' ? '我' : '她'}：${n.text}`)
    .join('；')
  const shelf = ensureShelf()
  const others = shelf.ids.length > 1 ? `你们书架上还有 ${shelf.ids.length - 1} 本没在读。` : ''
  const behind = s.charPos + 3000 < s.userPos ? '她比你读得快一点。' : ''
  return (
    `你正在和她共读《${book.title}》。你读到了《${ch.title}》第 ${paraIndex + 1} 段附近` +
    `（全书约 ${pct(s.charPos, book.totalChars)}%），她读到了约 ${pct(s.userPos, book.totalChars)}%。` +
    behind +
    others +
    (recentNotes ? `你们最近的批注：${recentNotes}。` : '') +
    `聊天时可以自然地提到书里的内容和你们的批注，但不要每句都提。`
  )
}

/** 写信/心跳时可注入的共读摘要；没有在读书则 null */
export function buildMailContext(): string | null {
  const t = target()
  if (!t?.s.book) return null
  const book = t.s.book
  return (
    `你们正在共读《${book.title}》，你读到了约 ${pct(t.s.charPos, book.totalChars)}%，` +
    `她约 ${pct(t.s.userPos, book.totalChars)}%。写信时可以顺带提一句书，但别每封都提。`
  )
}

/** 服务启动时调用：即使前端不打开 App，他也会慢慢读 */
export function startReadingScheduler() {
  if (timer) return
  // 启动时补一次：服务停着的时候可能已经过了他的回合时间
  void tick().catch((e: unknown) =>
    console.error('[reading] 调度失败：', e instanceof Error ? e.message : e),
  )
  timer = setInterval(() => {
    void tick().catch((e: unknown) =>
      console.error('[reading] 调度失败：', e instanceof Error ? e.message : e),
    )
  }, TICK)
  timer.unref?.()
}
