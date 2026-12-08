import type { AppId, Character, OsState } from '../lib/types'
import type { MailItem, MemoItem } from '../lib/api'
import { ClockWidget, DaysWidget, MailWidget, MemoWidget, NowPlayingWidget } from '../components/Widgets'

interface Props {
  character: Character
  os: OsState
  /** 收件箱里真正未读、且没被丢进本地回收站的邮件 */
  unreadMails: MailItem[]
  memo: MemoItem | null
  bookUnread: number
  journalUnread: number
  musicUnread: number
  onOpen: (id: AppId) => void
  /** 点「游戏」文件夹：弹出小宫格，而不是直接开某个 App */
  onOpenGames: () => void
  /** 点今日留言小组件：直接打开那条留言，而不是备忘录列表 */
  onOpenMemo: () => void
}

export function HomeScreen({ character, os, unreadMails, memo, bookUnread, journalUnread, musicUnread, onOpen, onOpenGames, onOpenMemo }: Props) {
  const unread = unreadMails.length

  return (
    <div className="home-screen">
      <div className="home-content">
        <div className="home-scroll">
          <div className="home-top-widgets">
            <ClockWidget />
            <DaysWidget os={os} />
          </div>
          <MailWidget
            mails={unreadMails}
            characterName={character.name}
            onOpenMail={() => onOpen('mail')}
          />
          <NowPlayingWidget characterName={character.name} onOpen={() => onOpen('music')} />
          <MemoWidget os={os} memo={memo} onOpenNotes={onOpenMemo} />
          <div className="app-grid home-app-grid">
            <AppShortcut id="chat" label="聊天" onOpen={onOpen}>
              <AppGlyph kind="chat" />
            </AppShortcut>
            <AppShortcut id="photos" label="相册" onOpen={onOpen}>
              <AppGlyph kind="photos" />
            </AppShortcut>
            <AppShortcut id="mail" label="邮箱" onOpen={onOpen} badge={unread || undefined}>
              <AppGlyph kind="mail" />
            </AppShortcut>
            <AppShortcut id="notes" label="备忘" onOpen={onOpen}>
              <AppGlyph kind="notes" />
            </AppShortcut>
            <AppShortcut id="calendar" label="日历" onOpen={onOpen}>
              <AppGlyph kind="calendar" />
            </AppShortcut>
            <AppShortcut id="book" label="书房" onOpen={onOpen} badge={bookUnread || undefined}>
              <AppGlyph kind="book" />
            </AppShortcut>
            <AppShortcut id="journal" label="他的日记" onOpen={onOpen} badge={journalUnread || undefined}>
              <AppGlyph kind="journal" />
            </AppShortcut>
            <AppShortcut id="music" label="音乐" onOpen={onOpen} badge={musicUnread || undefined}>
              <AppGlyph kind="music" />
            </AppShortcut>
            <button className="app-icon" onClick={onOpenGames} aria-label="游戏">
              <span className="app-icon-tile">
                <GamesGlyph />
              </span>
              <span className="app-icon-label">游戏</span>
            </button>
            <AppShortcut id="settings" label="设置" onOpen={onOpen}>
              <AppGlyph kind="settings" />
            </AppShortcut>
          </div>
        </div>

        <div className="home-indicator" />
      </div>
    </div>
  )
}

function AppShortcut({
  id,
  label,
  badge,
  onOpen,
  children,
}: {
  id: AppId
  label: string
  badge?: number
  onOpen: (id: AppId) => void
  children: React.ReactNode
}) {
  return (
    <button className="app-icon" onClick={() => onOpen(id)} aria-label={label}>
      <span className="app-icon-tile">
        {children}
        {badge !== undefined && <span className="app-badge">{badge}</span>}
      </span>
      <span className="app-icon-label">{label}</span>
    </button>
  )
}

function AppGlyph({ kind }: { kind: 'chat' | 'mail' | 'notes' | 'photos' | 'calendar' | 'book' | 'journal' | 'music' | 'settings' }) {
  switch (kind) {
    case 'chat':
      return (
        <svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
          <path d="M4 5h16v11H9l-5 4V5Z" />
          <path d="M8 9h8M8 12h5" />
        </svg>
      )
    case 'photos':
      return (
        <svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
          <rect x="3" y="5" width="18" height="14" />
          <circle cx="8.5" cy="10" r="1.6" />
          <path d="M3 17l5-5 4 4 3-3 6 6" />
        </svg>
      )
    case 'mail':
      return (
        <svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
          <rect x="3" y="5" width="18" height="14" />
          <path d="M3 8l9 6 9-6" />
        </svg>
      )
    case 'notes':
      return (
        <svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
          <rect x="4" y="3" width="16" height="18" rx="1" />
          <path d="M8 8h8M8 12h8M8 16h5" />
        </svg>
      )
    case 'calendar':
      return (
        <svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
          <rect x="4" y="5" width="16" height="16" rx="1" />
          <path d="M8 3v4M16 3v4M4 9h16" />
          <path d="M8 13h2M14 13h2M8 17h2" />
        </svg>
      )
    case 'settings':
      return (
        <SettingsGlyph size={25} />
      )
    case 'book':
      return (
        <svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
          <path d="M12 6c-2-1.6-4.7-2-8-2v14c3.3 0 6 .4 8 2 2-1.6 4.7-2 8-2V4c-3.3 0-6 .4-8 2Z" />
          <path d="M12 6v14" />
        </svg>
      )
    case 'journal':
      return (
        <svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
          <rect x="5" y="3" width="15" height="18" rx="1.5" />
          <path d="M9 3v18" />
          <path d="M12 8h5M12 12h5M12 16h3" />
        </svg>
      )
    case 'music':
      return (
        <svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
          <path d="M9 18V6l10-2v12" />
          <circle cx="6.5" cy="18" r="2.5" />
          <circle cx="16.5" cy="16" r="2.5" />
        </svg>
      )
  }
}

/** 「游戏」文件夹图标：iOS 风格的小圆角方块堆 */
function GamesGlyph() {
  return (
    <svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
      <rect x="3.5" y="3.5" width="7.5" height="7.5" rx="2" />
      <rect x="13" y="3.5" width="7.5" height="7.5" rx="2" />
      <rect x="3.5" y="13" width="7.5" height="7.5" rx="2" />
      <rect x="13" y="13" width="7.5" height="7.5" rx="2" />
    </svg>
  )
}

function SettingsGlyph({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden
    >
      <circle cx="12" cy="12" r="6" />
      <circle cx="12" cy="12" r="2.4" />
      <path d="M18 12h2.4M16.24 16.24l1.7 1.7M12 18v2.4M7.76 16.24l-1.7 1.7M6 12H3.6M7.76 7.76 6.06 6.06M12 6V3.6M16.24 7.76l1.7-1.7" />
    </svg>
  )
}
