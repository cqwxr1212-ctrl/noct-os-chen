/**
 * 前端唯一的后端入口。
 * 换后端 / 换部署地址只需要改 VITE_API_BASE，UI 层完全不用动。
 */
import type { CharAction } from './actions'

const BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/+$/, '')

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function unwrap<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let message = `请求失败 ${res.status}`
    try {
      const parsed = JSON.parse(text) as { error?: string }
      if (parsed.error) message = parsed.error
    } catch {
      if (text) message = `${message}: ${text.slice(0, 200)}`
    }
    throw new ApiError(message, res.status)
  }
  return (await res.json()) as T
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return unwrap<T>(res)
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`)
  return unwrap<T>(res)
}

/** 服务端保存的本机数据镜像（聊天/设置/相册/人设/邮箱草稿/动作账本） */
export interface SyncDoc {
  updatedAt: number
  rev: number
  chat?: unknown
  settings?: unknown
  os?: unknown
  character?: unknown
  mailbox?: unknown
  appliedActions?: unknown
  reader?: unknown
}

export function getSyncState() {
  return get<{ state: SyncDoc | null }>('/api/sync')
}

export function pushSyncState(state: unknown) {
  return post<{ state: SyncDoc }>('/api/sync', state)
}

export function clearSyncState() {
  return post<{ state: SyncDoc }>('/api/sync/clear', {})
}

/** 整包覆盖服务端副本（导入备份用）；和 pushSyncState 的合并语义不同 */
export function replaceSyncState(state: unknown) {
  return post<{ state: SyncDoc }>('/api/sync/replace', state)
}

export interface ChatPayload {
  character: { name: string; persona: string; style: string }
  memory?: string
  affection?: { score: number; mood: string }
  messages: { role: 'user' | 'assistant'; content: string; createdAt?: number }[]
  model?: string
  temperature?: number
  proactive?: boolean
}

/** 服务端存着、但客户端还没收到的回复（关页面/断网导致 /api/chat 的响应丢了） */
export interface UndeliveredReply {
  messageId: string
  content: string
  createdAt: number
  actions?: CharAction[]
  /** 模型的思考过程（推理模型才有），只给折叠展示用 */
  thinking?: string
  /** 这条回复属于哪一轮；前端据此判断该轮是否还在生成中 */
  turnId?: string
}

/**
 * 发一条消息。服务端只登记一个轮次就回 202，正文由它在后台生成，
 * 之后靠 getTurnStatus 取、或者靠 pendingChatReplies 补。
 */
export function chat(payload: ChatPayload) {
  return post<{
    /** 这一轮的句柄：关联状态事件、显示未读/已读都靠它 */
    turnId: string
    affection?: { score: number; mood: string }
  }>('/api/chat', payload)
}

/** 一轮回复的状态。pending=还没看到，generating=正在输入，done=说完了 */
export interface TurnStatus {
  turnId: string
  status: 'pending' | 'generating' | 'done' | 'error'
  /** 开始生成的时刻；null 表示她还没读 */
  startedAt: number | null
  /** 回复真正发出去的时刻 */
  deliverAt: number | null
  /** done 时才有：正文（已被补发队列 ack 掉的话是空串） */
  content?: string
  /** done 时才有：服务端给这条回复发的 id，客户端拿它当气泡 id */
  messageId?: string
  actions?: CharAction[]
  /** 模型的思考过程（推理模型才有），只给折叠展示用 */
  thinking?: string
  affection?: { score: number; mood: string }
  /** error 时才有 */
  error?: string
}

export function getTurnStatus(turnId: string) {
  return get<TurnStatus>(`/api/turn/${encodeURIComponent(turnId)}`)
}

/** 拉取服务端存着的未送达回复（只读，确认送达要另外调 ackChatReplies） */
export function pendingChatReplies() {
  return get<{ replies: UndeliveredReply[] }>('/api/chat/replies')
}

/** 告诉服务端这些回复客户端已经显示了，可以出队 */
export function ackChatReplies(messageIds: string[]) {
  return post<{ ok: boolean; acked: number }>('/api/chat/ack', { messageIds })
}

/** 设置页「动作记录」：服务端事件流里 action.* 那一段 */
export interface ActionLogEntry {
  at: number
  kind: string
  trace: string
  detail: string
  applied?: boolean
}

export function getActionLog() {
  return get<{ entries: ActionLogEntry[] }>('/api/actions/log')
}

/** 设置页「调试日志」：闸门最近在干什么（只有标签和耗时，没有正文） */
export interface LlmDebugEntry {
  id: number
  label: string
  priority: 'now' | 'later'
  state: 'queued' | 'running' | 'ok' | 'failed' | 'dropped'
  attempt: number
  queuedAt: number
  startedAt?: number
  endedAt?: number
  waitedMs?: number
  tookMs?: number
  error?: string
  lastError?: string
}

export interface LlmDebugSnapshot {
  at: number
  queue: {
    running: { priority: 'now' | 'later'; attempt: number } | null
    nowWaiting: number
    laterWaiting: number
    started: number
    retried: number
    dropped: number
  }
  entries: LlmDebugEntry[]
}

export function getLlmDebug() {
  return get<LlmDebugSnapshot>('/api/debug/llm')
}

export function summarize(payload: {
  previous?: string
  messages: { role: 'user' | 'assistant'; content: string }[]
  model?: string
}) {
  return post<{ memory: string }>('/api/summarize', payload)
}

/** 服务端接口配置（key 只回传脱敏提示，不会回到浏览器） */
export type ApiFormat = 'openai' | 'anthropic'

export interface PublicConfig {
  baseUrl: string
  model: string
  apiFormat: ApiFormat
  hasKey: boolean
  apiKeyMasked: string
  /** 兜底轮询间隔（毫秒），0 = 不轮询，只靠 SSE */
  fallbackPollMs?: number
}

export interface ConfigPatch {
  baseUrl?: string
  apiKey?: string
  model?: string
  apiFormat?: ApiFormat
}

export function getConfig() {
  return get<PublicConfig>('/api/config')
}

export function saveConfig(patch: ConfigPatch) {
  return post<PublicConfig>('/api/config', patch)
}

export function testConfig(patch: ConfigPatch) {
  return post<{ ok: boolean; reply: string }>('/api/config/test', patch)
}

/** 他写来的信（存在服务端，页面关着也会按时生成） */
export interface MailItem {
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
  minHours: number
  maxHours: number
}

export interface Mailbox {
  mails: MailItem[]
  nextAt: number | null
  settings: MailSettings
}

export function getMails() {
  return get<Mailbox>('/api/mail')
}

export function registerMailCharacter(character: {
  name: string
  persona: string
  style: string
  avatar?: string
  accent?: string
  memory?: string
  affection?: { score: number; mood: string }
}) {
  return post<{ ok: boolean }>('/api/mail/character', { character })
}

/** 后端保存的共享人设（不含记忆/好感度）；从未注册过时为 null */
export function getSharedCharacter() {
  return get<{
    character: {
      name: string
      persona: string
      style: string
      avatar?: string
      accent?: string
    } | null
  }>('/api/mail/character')
}

// ---------------------------------------------------------------- 角色卡

export interface CharacterCard {
  name: string
  description: string
  personality: string
  scenario: string
  firstMes: string
  mesExample: string
  systemPrompt: string
  style: string
  avatar: string
  accent: string
  createdAt: number
  updatedAt: number
}

export function getCharacterCard() {
  return get<{ card: CharacterCard | null }>('/api/character')
}

export function saveCharacterCard(patch: Partial<CharacterCard>) {
  return post<{ card: CharacterCard }>('/api/character', patch)
}

/** 导入 SillyTavern 角色卡（.json 或 .png，读成 base64 上传） */
export function importCharacterCard(filename: string, base64: string) {
  return post<{ card: CharacterCard; importedEntries: number }>('/api/character/import', {
    filename,
    base64,
  })
}

// ---------------------------------------------------------------- 世界书

export interface WorldEntry {
  id: string
  comment: string
  keys: string[]
  content: string
  constant: boolean
  enabled: boolean
  order: number
  createdAt: number
  updatedAt: number
}

export interface WorldEntryInput {
  comment?: string
  keys?: string[]
  content?: string
  constant?: boolean
  enabled?: boolean
  order?: number
}

export function getWorldbook() {
  return get<{ entries: WorldEntry[] }>('/api/worldbook')
}

export function saveWorldEntry(input: WorldEntryInput & { id?: string }) {
  return post<{ entry?: WorldEntry; entries?: WorldEntry[] }>('/api/worldbook/entry', input)
}

export function deleteWorldEntry(id: string) {
  return post<{ ok: boolean }>('/api/worldbook/delete', { id })
}

export function markMailsRead(ids: string[]) {
  return post<{ mails: MailItem[] }>('/api/mail/read', { ids })
}

// ---- 他的日记 ----

export interface JournalItem {
  id: string
  kind: 'diary' | 'dream'
  day: string
  title: string
  body: string
  createdAt: number
  read: boolean
}

export interface JournalBox {
  entries: JournalItem[]
  hidden: number
  unread: number
}

export function getJournal() {
  return get<JournalBox>('/api/journal')
}

export function markJournalRead(ids: string[]) {
  return post<JournalBox>('/api/journal/read', { ids })
}

/** 开发调试：跳过闸门立刻写一篇（解锁规则照常） */
export function devGenerateJournal(kind: 'diary' | 'dream') {
  return post<{ entry: JournalItem | null } & JournalBox>('/api/journal/dev-generate', { kind })
}

export function deleteMail(id: string) {
  return post<{ mails: MailItem[] }>('/api/mail/delete', { id })
}

export function saveMailSettings(patch: Partial<MailSettings>) {
  return post<{ settings: MailSettings }>('/api/mail/settings', patch)
}

export function generateMailNow() {
  return post<{ mail: MailItem } & Mailbox>('/api/mail/generate', {})
}

/** 把用户回信存进这封信 */
export function replyMail(id: string, text: string) {
  return post<{ mail: MailItem }>('/api/mail/reply', { id, text })
}

/** 让她回一封（结果写进这封信的 replies） */
export function generateMailReply(id: string) {
  return post<{ mail: MailItem }>('/api/mail/reply/generate', { id })
}

/** 他的内心状态：好感度、未了事件、日程、主动消息设置 */
export interface PulseSettings {
  enabled: boolean
  minGapMinutes: number
  maxPerDay: number
  quietStartHour: number
  quietEndHour: number
  idleAfterMinutes: number
  pushEnabled: boolean
}

export interface PendingMessage {
  id: string
  content: string
  createdAt: number
  deliverAt: number
  reason: string
  pushed: boolean
  /** 他想顺手落进这台手机的动作；服务端落过的带 applied，其余由前端落地 */
  actions?: CharAction[]
}

export interface OpenLoop {
  id: string
  text: string
  dueAt: number
  expiresAt: number
}

export interface ScheduleSlot {
  start: number
  end: number
  title: string
  busy: boolean
}

export interface DayPlan {
  day: string
  createdAt: number
  /** 日程基准日 00:00；昼伏夜出的人设时间戳会落到第二天凌晨 */
  dayStart: number
  wakeAt: number
  sleepAt: number
  mood: string
  slots: ScheduleSlot[]
  /** 模型没生成出来、临时顶班的兜底日程 */
  fallback?: boolean
}

export interface AgentSnapshot {
  affection: { score: number; mood: string }
  loops: OpenLoop[]
  dayPlan: DayPlan | null
  availability: 'sleeping' | 'busy' | 'free'
  busyUntil: number | null
  /** 此刻在不在线（聊天窗口顶上的灰点）；忙的时候有概率掉线，until 是忙完的点 */
  presence: { online: boolean; until: number | null }
  pulse: PulseSettings
  lastUserAt: number
  lastSeenAt: number
  lastCharAt: number
  sentToday: number
  nextThinkAt: number
  pending: PendingMessage[]
  /** 最近几轮的生成回执：前端靠它把「未读 / 已读」画在气泡上 */
  turns?: TurnReceipt[]
  pushReady: number
}

/** 一轮回复的回执（不含正文，正文走 /api/turn/:id 或补发队列） */
export interface TurnReceipt {
  id: string
  status: 'pending' | 'generating' | 'done' | 'error'
  /** 开始生成的时刻；null = 她还没看到 */
  startedAt: number | null
  deliverAt: number | null
}

export function getAgent() {
  return get<AgentSnapshot>('/api/agent')
}

/** 告诉服务端「用户现在在线」，避免他刚发完消息又被催 */
export function heartbeat() {
  return post<{ ok: boolean }>('/api/agent/heartbeat', {})
}

/** 把纪念日、在一起的时间同步给服务端，节日时他会主动提 */
export function syncTimeline(payload: {
  anniversaries: { id: string; title: string; date: number; yearly: boolean }[]
  togetherSince?: number
}) {
  return post<{ ok: boolean }>('/api/agent/timeline', payload)
}

export interface PulseStatus {
  settings: PulseSettings
  nextThinkAt: number
  sentToday: number
  blocked: string | null
  /** 已订阅推送的设备数 */
  pushReady: number
}

export function getPulse() {
  return get<PulseStatus>('/api/pulse')
}

export function savePulseSettings(patch: Partial<PulseSettings>) {
  return post<{ settings: PulseSettings }>('/api/pulse/settings', patch)
}

/** 让他立刻找理由说一句（跳过节流，调试 / 玩法用） */
export function pokePulse() {
  return post<{ said: string | null; blocked: string | null }>('/api/pulse/poke', {})
}

/** 只读拉取到期待投递的主动消息；写入聊天后需调用 ackPulseMessages */
export function pendingPulseMessages() {
  return get<{ messages: PendingMessage[] }>('/api/pulse/queue')
}

/** 告诉服务端主动消息已写入聊天，可以从待投递队列删除 */
export function ackPulseMessages(messageIds: string[]) {
  return post<{ ok: boolean; acked: number }>('/api/pulse/ack', { messageIds })
}

/** Web Push：订阅服务端推送，页面关着也能收到他的消息 */
export function pushPublicKey() {
  return get<{ key: string | null }>('/api/push/publickey')
}

export function subscribePush(sub: PushSubscriptionJSON) {
  return post<{ count: number }>('/api/push/subscribe', sub)
}

export function unsubscribePush(endpoint: string) {
  return post<{ count: number }>('/api/push/unsubscribe', { endpoint })
}

export interface MemoItem {
  title: string
  body: string
  createdAt: number
  day: string
}

/** 今日留言：后端每天生成一次；失败或未配置时 memo 为 null */
export function getMemo() {
  return get<{ memo: MemoItem | null }>('/api/memo')
}

/** 一起听歌（拟真层）：进度由服务端按真实时间现算，前端只负责本地推进 */
export interface MusicTrack {
  title: string
  artist: string
  durationMs: number
  note?: string
}

export interface MusicCurrent extends MusicTrack {
  startedAt: number
  positionMs: number
  playing: boolean
  by: 'char' | 'user'
}

export interface MusicListened extends MusicTrack {
  firstAt: number
  lastAt: number
  count: number
}

/** 他今天推的一首：note 是他说的话，about 是歌本身的注解 */
export interface MusicRecommendation {
  title: string
  artist: string
  note: string
  about?: string
  day: string
  createdAt: number
  seenAt?: number
}

/** 音乐偏好：她爱听的 / 他自己偏爱的，分开存 */
export interface MusicPrefs {
  user: string[]
  char: string[]
  updatedAt: number
}

export interface MusicStatus {
  current: MusicCurrent | null
  history: MusicListened[]
  recommendation: MusicRecommendation | null
  prefs: MusicPrefs
  /** 是否允许读桌面播放器 */
  nowPlaying: boolean
  /** 读哪个播放器 */
  nowPlayingSource: NowPlayingSource
}

export function getMusic() {
  return get<MusicStatus>('/api/music')
}

/** 看过今天的推荐了（清首页角标） */
export function markMusicSeen() {
  return post<MusicStatus>('/api/music/seen', {})
}

export function playMusic(track: { title: string; artist?: string; durationMs?: number; note?: string; by?: 'char' | 'user' }) {
  return post<MusicStatus>('/api/music/play', track)
}

export function stopMusic() {
  return post<MusicStatus>('/api/music/stop', {})
}

/** 他挑今天的一首（有歌在放就不换） */
export function pickMusic() {
  return post<MusicStatus>('/api/music/pick', {})
}

/** 覆盖式保存偏好 */
export function saveMusicPrefs(prefs: { user: string[]; char: string[] }) {
  return post<MusicStatus>('/api/music/prefs', prefs)
}

/** 按人设生成一份初始偏好（不落盘，等用户确认） */
export function suggestMusicPrefs() {
  return post<{ char: string[] }>('/api/music/prefs/suggest', {})
}

/** 桌面播放器正在放什么；读不到就是 null */
export interface NowPlaying {
  title: string
  artist: string
  durationMs?: number
  positionMs?: number
  playing: boolean
  source: string
}

/** 读哪个播放器。auto = 谁在放用谁 */
export type NowPlayingSource = 'auto' | 'spotify' | 'applemusic' | 'system'

export interface NowPlayingResult {
  enabled: boolean
  source: NowPlayingSource
  /** 当前平台能选的来源 */
  sources: NowPlayingSource[]
  nowPlaying: NowPlaying | null
}

/** 只在打开首页时调一次；服务端有缓存，不会每次都 fork 进程 */
export function getNowPlaying() {
  return get<NowPlayingResult>('/api/music/nowplaying')
}

/** 开关：关掉后首页只显示拟真层曲目 */
export function setNowPlayingEnabled(enabled: boolean) {
  return post<{ enabled: boolean }>('/api/music/nowplaying', { enabled })
}

/** 选读哪个播放器；传当前平台不支持的来源会被服务端退回 auto */
export function setNowPlayingSource(source: NowPlayingSource) {
  return post<{ source: NowPlayingSource; sources: NowPlayingSource[] }>('/api/music/nowplaying', { source })
}

/** 共读：书、批注、双方进度（都存在服务端） */
export interface BookChapter {
  title: string
  paragraphs: string[]
  start: number
}

export interface Book {
  id: string
  title: string
  author?: string
  /** 导入来源文件名 */
  source?: string
  chapters: BookChapter[]
  totalChars: number
}

export interface NoteReply {
  author: 'char' | 'user'
  text: string
  createdAt: number
}

export interface ReadingNote {
  id: string
  chapterIndex: number
  paraIndex: number
  author: 'char' | 'user'
  text: string
  createdAt: number
  read: boolean
  replies: NoteReply[]
}

export interface BookState {
  book: Book | null
  charPos: number
  userPos: number
  notes: ReadingNote[]
  unread: number
  importedAt: number
  id?: string | null
}

/** 书架上的一行 */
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

export interface InboxOutcome {
  file: string
  ok: boolean
  title?: string
  chapters?: number
  chars?: number
  error?: string
}

export interface Shelf {
  books: ShelfEntry[]
  inbox: { dir: string; pending: { name: string; size: number }[] }
}

/** 共读只看当前这本（切换书架上的书 = activate） */
export function getBook() {
  return get<BookState>('/api/book')
}

export function getShelf() {
  return get<Shelf>('/api/book/shelf')
}

/** 扫描 data/inbox，把拖进来的 EPUB/TXT 导进来 */
export function scanInbox() {
  return post<{ dir: string; outcomes: InboxOutcome[]; books: ShelfEntry[] }>(
    '/api/book/scan',
    {},
  )
}

/** 切换在读书：他只读当前这本 */
export function activateBook(bookId: string) {
  return post<{ books: ShelfEntry[]; state: BookState }>('/api/book/activate', { bookId })
}

export function setBookProgress(pos: number, bookId?: string) {
  return post<BookState>('/api/book/progress', { pos, bookId })
}

export function addBookNote(
  chapterIndex: number,
  paraIndex: number,
  text: string,
  parentId?: string,
  bookId?: string,
) {
  return post<BookState>('/api/book/note', { chapterIndex, paraIndex, text, parentId, bookId })
}

export function markBookNotesRead(bookId?: string) {
  return post<BookState>('/api/book/read', { bookId })
}

/** 删除一条批注（含它的回复），返回最新书状态 */
export function deleteBookNote(id: string, bookId?: string) {
  return post<BookState>('/api/book/note/delete', { id, bookId })
}

export function bookTick() {
  return post<BookState>('/api/book/tick', {})
}

/** 不传 bookId 就是删当前在读书 */
export function deleteBook(bookId?: string) {
  return post<{ books: ShelfEntry[]; state: BookState }>('/api/book/delete', { bookId })
}

// ------------------------------------------------------------------ 记忆管理

export interface FactItem {
  id: string
  text: string
  category: string
  categoryLabel: string
  updatedAt: number
}

export interface MemoryLoopItem {
  id: string
  text: string
  dueAt: number | null
  expiresAt: number
  nudge: boolean
}

export interface MemoryCardItem {
  id: string
  text: string
  firstLearnedAt: number
  sourceCount: number
}

export interface MemorySnapshot {
  facts: FactItem[]
  loops: MemoryLoopItem[]
  card: MemoryCardItem[]
  /** 底稿是否注入提示词。关掉只是不注入，内容照常抽取和保存 */
  cardEnabled: boolean
}

export function getMemory() {
  return get<MemorySnapshot>('/api/memory')
}

export function deleteMemoryFact(id: string) {
  return post<{ ok: boolean }>('/api/memory/facts/delete', { id })
}

export function deleteMemoryLoop(id: string) {
  return post<{ ok: boolean }>('/api/memory/loops/delete', { id })
}

export function deleteMemoryCard(id: string) {
  return post<{ ok: boolean }>('/api/memory/card/delete', { id })
}

export function setMemoryCardEnabled(enabled: boolean) {
  return post<{ enabled: boolean }>('/api/memory/card/enabled', { enabled })
}

export function wipeMemory() {
  return post<{ ok: boolean }>('/api/memory/wipe', {})
}

// ---------- 小游戏 ----------

export interface GameSummaryItem {
  game: 'gomoku' | 'quiz' | 'ludo' | 'battleship' | 'roleplay'
  plays: number
  wins: number
  losses: number
  draws: number
  quits: number
  /** 开了局还没打完 */
  playing: boolean
  lastPlayedAt: number | null
}

export function getGames() {
  return get<{ games: GameSummaryItem[] }>('/api/games')
}

// ---- 五子棋：棋盘在服务端，这里只是拿状态 / 落子 ----

export interface GomokuMoveItem {
  x: number
  y: number
  /** 1 = 先手（紫），2 = 后手（白）。谁执哪一方看 GomokuGameItem.herPlayer */
  player: 1 | 2
  at: number
}

export interface GomokuGameItem {
  id: string
  /** 225 格：0 空 / 1 先手（紫）/ 2 后手（白），行优先 */
  board: number[]
  /** 她执哪一方：1 = 她先手，2 = 她后手。缺省按 1 处理（旧存档） */
  herPlayer?: 1 | 2
  turn: 1 | 2
  moves: GomokuMoveItem[]
  aiMoveAt: number | null
  status: 'playing' | 'win' | 'lose' | 'draw' | 'quit'
  winLine: Array<[number, number]> | null
  chat?: GameChatMessage[]
  startedAt: number
  endedAt: number | null
}

export interface GameChatMessage {
  id: string
  text: string
  createdAt: number
}

export interface GomokuView {
  game: GomokuGameItem | null
  myTurn: boolean
  chatPending: boolean
  chatError: boolean
}

export function getGomoku() {
  return get<GomokuView>('/api/gomoku')
}

/** 开局选边：'me' = 她先手（紫），'him' = 她后手（白） */
export type GomokuFirst = 'me' | 'him'

export function startGomoku(first: GomokuFirst = 'me') {
  return post<GomokuView>('/api/gomoku/start', { first })
}

export function gomokuMove(x: number, y: number) {
  return post<GomokuView>('/api/gomoku/move', { x, y })
}

export function gomokuResign() {
  return post<GomokuView>('/api/gomoku/resign', {})
}

// ---- 了解度问答：题在他那边生成，这里只拿脱敏视图（没有正确答案） ----

export interface QuizQuestionView {
  prompt: string
  options: string[]
}

export interface QuizAnswerItem {
  qIndex: number
  choice: number
  correct: boolean
  at: number
}

export interface QuizGameItem {
  id: number
  total: number
  current: number
  status: 'playing' | 'waiting' | 'done' | 'quit'
  questions: QuizQuestionView[]
  answers: QuizAnswerItem[]
  score: number
  result: 'win' | 'lose' | 'draw' | 'quit' | null
  comment: string | null
  commentAt: number | null
  startedAt: number
  endedAt: number | null
}

export interface QuizView {
  game: QuizGameItem | null
  canAnswer: boolean
}

export function getQuiz() {
  return get<QuizView>('/api/quiz')
}

export function startQuiz() {
  return post<QuizView>('/api/quiz/start', {})
}

export function quizAnswer(qIndex: number, choice: number) {
  return post<QuizView>('/api/quiz/answer', { qIndex, choice })
}

export function quizGiveup() {
  return post<QuizView>('/api/quiz/giveup', {})
}

// ---------- 飞行棋 ----------

export interface LudoRollItem {
  player: 1 | 2
  dice: number
  piece: number | null
  to: number | null
  captured: number
  at: number
}

export interface LudoPendingItem {
  dice: number
  options: number[]
  extra: boolean
}

export interface LudoGameItem {
  id: string
  /** [她的 4 架, 他的 4 架] */
  pieces: [number[], number[]]
  turn: 1 | 2
  pending: LudoPendingItem | null
  sixStreak: number
  rolls: number
  history: LudoRollItem[]
  aiMoveAt: number | null
  status: 'playing' | 'win' | 'lose' | 'quit'
  chat?: GameChatMessage[]
  startedAt: number
  endedAt: number | null
}

export interface LudoView {
  game: LudoGameItem | null
  canRoll: boolean
  mustChoose: boolean
  chatPending: boolean
  chatError: boolean
}

export function getLudo() {
  return get<LudoView>('/api/ludo')
}

export function startLudo() {
  return post<LudoView>('/api/ludo/start', {})
}

export function ludoRoll() {
  return post<LudoView>('/api/ludo/roll', {})
}

export function ludoMove(piece: number) {
  return post<LudoView>('/api/ludo/move', { piece })
}

export function ludoGiveup() {
  return post<LudoView>('/api/ludo/giveup', {})
}

// ---------- 海战棋 ----------

/** 和 server/battleship-engine.ts 保持一致 */
export const BATTLESHIP_SIZE = 8
export const BATTLESHIP_FLEET = [4, 3, 3, 2]

export interface BattleshipShipView {
  len: number
  cells: number[]
  hits: number[]
}

/** 一发炮弹的结果；sunk 表示这发所在的船已经沉了 */
export interface BattleshipMark {
  cell: number
  hit: boolean
  sunk: boolean
}

export interface BattleshipVolleyItem {
  round: number
  player: 1 | 2
  shots: number[]
  hits: number[]
  sunk: number[]
  at: number
}

export interface BattleshipGameItem {
  id: string
  round: number
  turn: 1 | 2
  status: 'playing' | 'win' | 'lose' | 'draw' | 'quit'
  /** 她的舰队，含中弹情况 */
  herBoard: BattleshipShipView[]
  /** 她打出去的每一发及结果（他的船位从不下发到客户端） */
  herShots: BattleshipMark[]
  hisShots: BattleshipMark[]
  herAlive: number
  hisAlive: number
  aiMoveAt: number | null
  chat?: GameChatMessage[]
  history: BattleshipVolleyItem[]
  startedAt: number
  endedAt: number | null
}

export interface BattleshipView {
  game: BattleshipGameItem | null
  canFire: boolean
  canReshuffle: boolean
  /** 这一轮该发几炮 */
  volley: number
  chatPending: boolean
  chatError: boolean
}

export function getBattleship() {
  return get<BattleshipView>('/api/battleship')
}

export function startBattleship() {
  return post<BattleshipView>('/api/battleship/start', {})
}

export function battleshipFire(shots: number[]) {
  return post<BattleshipView>('/api/battleship/fire', { shots })
}

export function battleshipReshuffle() {
  return post<BattleshipView>('/api/battleship/reshuffle', {})
}

export function battleshipGiveup() {
  return post<BattleshipView>('/api/battleship/giveup', {})
}

// ---------- AU 短篇角色扮演 ----------

export interface RoleplayCard {
  id: string
  label: string
  detail: string
}

export interface RoleplayCardCatalog {
  backgrounds: RoleplayCard[]
  relationships: RoleplayCard[]
  genres: RoleplayCard[]
}

export type RoleplayCardCategory = keyof RoleplayCardCatalog

export type RoleplayCards = Record<RoleplayCardCategory, string>

export type RoleplayRoundType = 'user' | 'char' | 'clash' | 'final'

export interface RoleplayTurnItem {
  round: number
  type: RoleplayRoundType
  prompt: string
  userChoice: string
  charChoice: string | null
  beat: string
}

export interface RoleplayGameItem {
  id: string
  cards: RoleplayCards
  cardLabels: Record<RoleplayCardCategory, string>
  userRole: string
  charRole: string
  premise: string
  round: number
  maxRounds: number
  status: 'playing' | 'ended'
  current: {
    scene: string
    prompt: string
    userOptions: string[]
    roundType: RoleplayRoundType
    charMove: string | null
  } | null
  turns: RoleplayTurnItem[]
  ending: string | null
  roast: string | null
  startedAt: number
  endedAt: number | null
}

export interface RoleplayView {
  game: RoleplayGameItem | null
  pending: boolean
  // 后台生成失败时的一次性报错，轮询到就展示出来
  error: string | null
}

export function getRoleplayCards() {
  return get<RoleplayCardCatalog>('/api/roleplay/cards')
}

export function getRoleplay() {
  return get<RoleplayView>('/api/roleplay')
}

export function startRoleplay(cards: RoleplayCards) {
  return post<RoleplayView>('/api/roleplay/start', { cards })
}

export function chooseRoleplayOption(choice: number, round: number) {
  return post<RoleplayView>('/api/roleplay/choose', { choice, round })
}

export function endRoleplay() {
  return post<RoleplayView>('/api/roleplay/end', {})
}

export function getRoleplayHistory() {
  return get<{ games: RoleplayGameItem[] }>('/api/roleplay/history')
}

export function deleteRoleplayHistory(id: string) {
  return post<{ games: RoleplayGameItem[] }>('/api/roleplay/history/delete', { id })
}
