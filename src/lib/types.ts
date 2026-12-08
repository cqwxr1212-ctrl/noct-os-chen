import type { CharAction } from './actions'

export type Role = 'user' | 'assistant'

export interface Message {
  id: string
  role: Role
  content: string
  createdAt: number
  /** 他这条消息里动了这台手机的哪些地方（只挂在最后一条气泡上） */
  actions?: CharAction[]
  /**
   * 用户消息专用：这条消息登记的那一轮回复。
   * 气泡上的「未读 / 已读」看它，重试也靠它知道该重发哪条。
   */
  turnId?: string
  /** 用户消息专用：这一轮生成失败时的错误文本（有它就显示重试） */
  turnError?: string
  /**
   * 助手消息专用：模型的思考过程。推理模型（DeepSeek reasoner、
   * Anthropic 扩展思考）才会给，普通模型没有这个字段，气泡也就不显示折叠区。
   */
  thinking?: string
}

export interface Character {
  id: string
  name: string
  /** 立绘 / 头像，可以是 URL 或 data URL */
  avatar: string
  /** 人设，会拼进 system prompt */
  persona: string
  /** 说话风格补充 */
  style: string
  /** 主题色 */
  accent: string
}

export interface Affection {
  /** 0 - 100 */
  score: number
  mood: string
}

export interface ChatState {
  characterId: string
  messages: Message[]
  /** 长期记忆摘要，超过阈值后由模型压缩生成 */
  memory: string
  affection: Affection
  lastActiveAt: number
}

export interface Settings {
  /** 皮肤 id，见 src/themes */
  themeId: string
  temperature: number
  ttsEnabled: boolean
}

/** 相册里的一张回忆 */
export interface Photo {
  id: string
  /** 图片地址，可为空（空则用渐变色占位） */
  src: string
  caption: string
  createdAt: number
}

/** 备忘录：他写给你的话 */
export interface Note {
  id: string
  title: string
  body: string
  createdAt: number
}

/** 纪念日 */
export interface Anniversary {
  id: string
  title: string
  /** 目标日期时间戳 */
  date: number
  /** true 表示每年重复 */
  yearly: boolean
  /**
   * 条目类型。缺省（含历史数据）= 'anniversary'，是她记的纪念日；
   * 'event' = 他自己往日历里记的「他自己的事」，不进倒计时，只当日程。
   */
  kind?: 'anniversary' | 'event'
}

export interface OsState {
  photos: Photo[]
  notes: Note[]
  anniversaries: Anniversary[]
  /** 在一起的日子 */
  togetherSince: number
}

/**
 * 镜像到服务端的本机数据。原本只存在 localStorage，PWA 被删掉就一起没了；
 * 服务端存一份副本，重装后能读回来。除前四块外还包含邮箱草稿和动作账本。
 */
export interface SyncableState {
  chat?: ChatState
  settings?: Settings
  os?: OsState
  character?: Character
  mailbox?: unknown
  appliedActions?: unknown
  reader?: unknown
}

export type AppId =
  | 'chat'
  | 'photos'
  | 'notes'
  | 'mail'
  | 'calendar'
  | 'book'
  | 'journal'
  | 'music'
  | 'settings'
  | 'games'
  | 'gomoku'
  | 'quiz'
  | 'ludo'
  | 'battleship'
  | 'roleplay'

/** 游戏文件夹里的成员（文件夹本身不是游戏） */
export type GameAppId = 'gomoku' | 'quiz' | 'ludo' | 'battleship' | 'roleplay'
