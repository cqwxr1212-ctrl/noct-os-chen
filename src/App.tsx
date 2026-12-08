import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Anniversary, AppId, Character, ChatState, Note, OsState, Settings } from './lib/types'
import {
  createInitialChat,
  createInitialOs,
  loadChat,
  loadCharacter,
  loadOs,
  loadSettings,
  saveChat,
  saveCharacter,
  saveOs,
  saveSettings,
} from './lib/storage'
import { isCharacterReady } from './lib/character'
import type { ActionContext, CharAction } from './lib/actions'
import { resolveActions } from './lib/actions'
import { HomeScreen } from './screens/HomeScreen'
import { ChatScreen } from './screens/ChatScreen'
import { PhotosApp } from './screens/PhotosApp'
import { NotesApp } from './screens/NotesApp'
import { MailApp } from './screens/MailApp'
import { CalendarApp } from './screens/CalendarApp'
import { SettingsApp } from './screens/SettingsApp'
import {
  getBook,
  getJournal,
  getMusic,
  getMails,
  getMemo,
  getSharedCharacter,
  registerMailCharacter,
  pendingPulseMessages,
  ackPulseMessages,
  pendingChatReplies,
  ackChatReplies,
  heartbeat,
  syncTimeline,
} from './lib/api'
import type { MailItem, MemoItem } from './lib/api'
import {
  MAIL_CHANGED_EVENT,
  clearLocalMailbox,
  loadLocalMailbox,
  unreadInboxMails,
} from './lib/mailbox'
import type { LocalMailbox } from './lib/mailbox'
import {
  clearServerSyncState,
  flushPush,
  pullSync,
  schedulePush,
  SYNC_CHAT_UPDATED_EVENT,
} from './lib/sync'
import { clearAppliedActions, stripActions } from './lib/actions'
import { splitBubbles, typingDelay, sleep, renderedReplies } from './lib/bubbles'
import { isConnected, onConnectionRestored, onEvent } from './lib/events'
import { fallbackPollMs, useFallbackPoll } from './lib/useFallbackPoll'
import { speak } from './lib/speech'
import { repairPush } from './lib/push'
import { BookApp } from './screens/BookApp'
import { JournalApp } from './screens/JournalApp'
import { MusicApp } from './screens/MusicApp'
import { GamesFolder } from './screens/GamesFolder'
import { LudoApp } from './screens/LudoApp'
import { BattleshipApp } from './screens/BattleshipApp'
import { GomokuApp } from './screens/GomokuApp'
import { QuizApp } from './screens/QuizApp'
import { RoleplayApp } from './screens/RoleplayApp'
import type { GameAppId } from './lib/types'
import { AppShell } from './components/AppShell'
import { Wallpaper } from './components/PixelArt'
import { applyTheme, getTheme } from './themes'
import './App.css'
import './glass.css'

/** 通知里的 ?open=xxx → 要打开的 App；不认识的就忽略 */
function openTarget(url: string): AppId | null {
  // 通知带的是完整路径（如 "/?open=mail"），location.search 则自带 "?"，统一成 query 再解析
  const query = url.includes('?') ? url.slice(url.indexOf('?') + 1) : ''
  const name = new URLSearchParams(query).get('open')
  if (name === 'chat' || name === 'mail' || name === 'gomoku' || name === 'battleship' || name === 'music') return name
  return null
}

function uid() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36)
}

/**
 * 两条纪念日是「同一个」吗。
 * 每年重复的只看月日（他说「我们的纪念日」时给的时间戳通常不是同一年）；
 * 一次性的精确到分钟，避免同一件事被记成两条。
 */
function sameSlot(a: number, b: number, yearly: boolean): boolean {
  if (yearly) {
    const x = new Date(a)
    const y = new Date(b)
    return x.getMonth() === y.getMonth() && x.getDate() === y.getDate()
  }
  return Math.abs(a - b) < 60 * 60 * 1000
}

export default function App() {
  const [chat, setChat] = useState<ChatState>(() => loadChat())
  const chatRef = useRef(chat)
  const [settings, setSettings] = useState<Settings>(() => loadSettings())
  // 补发回复是异步的（要按打字节奏一条条冒），回调里读不到最新的 settings，
  // 用 ref 兜住，免得「关掉语音」之后补发的旧回复还在念
  const settingsRef = useRef(settings)
  useEffect(() => {
    settingsRef.current = settings
  }, [settings])
  // 补发队列串行排空；处理中到达的新事件会触发下一轮读取。
  const ingestingRepliesRef = useRef(false)
  const ingestRepliesAgainRef = useRef(false)
  const [os, setOs] = useState<OsState>(() => loadOs())
  // 他一次回复里可能连带动两个动作（记两条备忘、或者记完又加日程），
  // 而 setState 是异步的：直接读 os 会让第二个动作看到旧数据、把重复的写进去。
  // 所以落地一律以 osRef 为准，写完立刻同步它，再交给 setOs 持久化。
  const osRef = useRef(os)
  useEffect(() => {
    osRef.current = os
  }, [os])
  const [character, setCharacter] = useState<Character>(() => loadCharacter())
  const [active, setActive] = useState<AppId | null>(null)
  // 「游戏」文件夹的浮层小宫格（只在桌面上出现）
  const [gamesFolderOpen, setGamesFolderOpen] = useState(false)
  const [mails, setMails] = useState<MailItem[]>([])
  // 草稿/已发送/回收站只存在本地，首页要跟着它过滤掉「已删除」的邮件
  const [mailbox, setMailbox] = useState<LocalMailbox>(() => loadLocalMailbox())
  const [bookUnread, setBookUnread] = useState(0)
  const [journalUnread, setJournalUnread] = useState(0)
  const [musicUnread, setMusicUnread] = useState(0)
  const [memo, setMemo] = useState<MemoItem | null>(null)
  // 共享人设同步完成前不向后端推送本地人设，避免覆盖另一台设备已同步的人设
  const [personaSynced, setPersonaSynced] = useState(false)
  // 服务端镜像拉取完成前，不去动本机数据，也不推送
  const [syncReady, setSyncReady] = useState(false)

  const applyPulledSync = useCallback((result: Awaited<ReturnType<typeof pullSync>>) => {
    if (result.restored) {
      setChat(loadChat())
      setSettings(loadSettings())
      const restoredOs = loadOs()
      osRef.current = restoredOs
      setOs(restoredOs)
      setCharacter(loadCharacter())
      setMailbox(loadLocalMailbox())
    } else if (result.chatChanged) {
      setChat(loadChat())
    }
  }, [])

  // 启动时合并服务端聊天；重装 PWA 时还会复原其它镜像数据
  useEffect(() => {
    let alive = true
    pullSync()
      .then((r) => {
        if (alive) applyPulledSync(r)
      })
      .catch((e: unknown) => console.error('[sync] 启动同步失败：', e))
      .finally(() => {
        if (alive) setSyncReady(true)
      })
    return () => {
      alive = false
    }
  }, [applyPulledSync])

  useEffect(() => {
    const onChatUpdated = () => setChat(loadChat())
    window.addEventListener(SYNC_CHAT_UPDATED_EVENT, onChatUpdated)
    return () => window.removeEventListener(SYNC_CHAT_UPDATED_EVENT, onChatUpdated)
  }, [])

  useEffect(() => {
    applyTheme(getTheme(settings.themeId))
  }, [settings.themeId])

  // 启动时先拉取后端共享人设：已有则采用（各端保持一致），没有则视为本机首次注册
  useEffect(() => {
    if (!syncReady) return
    let alive = true
    getSharedCharacter()
      .then((r) => {
        if (!alive || !r.character?.persona) return
        const c = r.character
        setCharacter((prev) => ({
          ...prev,
          name: c.name || prev.name,
          persona: c.persona,
          style: c.style,
          avatar: c.avatar ?? prev.avatar,
          accent: c.accent ?? prev.accent,
        }))
      })
      .catch(() => {})
      .finally(() => {
        if (alive) setPersonaSynced(true)
      })
    return () => {
      alive = false
    }
  }, [syncReady])

  // 注册角色给后端（写信用、每日留言等），角色或记忆/好感度变化时重新注册
  useEffect(() => {
    if (!personaSynced) return
    registerMailCharacter({
      name: character.name,
      persona: character.persona,
      style: character.style,
      avatar: character.avatar || undefined,
      accent: character.accent || undefined,
      memory: chat.memory,
      affection: chat.affection,
    }).catch(() => {})
  }, [character, chat.memory, chat.affection, personaSynced])

  // 今日留言（首页备忘录小组件）
  useEffect(() => {
    let alive = true
    getMemo()
      .then((r) => alive && setMemo(r.memo))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [character])

  // 推送自愈：服务端开关开着但订阅被清掉过（如 VAPID 密钥更换后的清理），启动时静默补订阅
  useEffect(() => {
    repairPush()
  }, [])

  // 兜底轮询间隔：正常靠 SSE 推，这个只在连接断了/事件漏了时补一刀；0 = 关掉
  const [pollMs, setPollMs] = useState<number | null>(null)
  useEffect(() => {
    void fallbackPollMs().then(setPollMs)
  }, [])

  // 拉取信箱（未读数显示在小组件和角标上）；邮箱里的已读/删除操作会立刻触发重取，
  // 他那边写了新信则由 SSE 的 mail 事件触发，不必等轮询
  useEffect(() => {
    let alive = true
    const poll = () => {
      getMails()
        .then((box) => alive && setMails(box.mails))
        .catch(() => {})
    }
    const onMailChanged = () => {
      setMailbox(loadLocalMailbox())
      poll()
    }
    poll()
    window.addEventListener(MAIL_CHANGED_EVENT, onMailChanged)
    const off = onEvent('mail', poll)
    return () => {
      alive = false
      off()
      window.removeEventListener(MAIL_CHANGED_EVENT, onMailChanged)
    }
  }, [])

  const unreadMails = useMemo(() => unreadInboxMails(mails, mailbox), [mails, mailbox])

  // 拉取共读状态（未读批注数显示在书房角标上）；他写新批注时 SSE 会推 book
  const pollBook = useCallback(() => {
    getBook()
      .then((s) => setBookUnread(s.unread))
      .catch(() => {})
  }, [])
  useEffect(() => {
    pollBook()
    return onEvent('book', pollBook)
  }, [pollBook])
  useFallbackPoll(pollBook, pollMs)

  // 拉取他的日记（未读篇数显示在日记角标上）；他写完一篇 SSE 会推 journal
  const pollJournal = useCallback(() => {
    getJournal()
      .then((box) => setJournalUnread(box.unread))
      .catch(() => {})
  }, [])
  useEffect(() => {
    pollJournal()
    return onEvent('journal', pollJournal)
  }, [pollJournal])
  useFallbackPoll(pollJournal, pollMs)

  // 今日推荐角标：只在「今天有推荐且还没看过」时亮。GET /api/music 会懒生成，
  // 所以这里不能主动拉 —— 只在 SSE 推 music 时刷新，避免首页一开就触发模型。
  const pollMusic = useCallback(() => {
    getMusic()
      .then((s) => {
        const rec = s.recommendation
        const today = new Date()
        const key = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
        setMusicUnread(rec && rec.day === key && !rec.seenAt ? 1 : 0)
      })
      .catch(() => {})
  }, [])
  useEffect(() => onEvent('music', pollMusic), [pollMusic])

  useEffect(() => {
    chatRef.current = chat
    saveChat(chat)
    schedulePush()
  }, [chat])
  useEffect(() => {
    saveSettings(settings)
    schedulePush()
  }, [settings])
  useEffect(() => {
    saveOs(os)
    schedulePush()
  }, [os])
  useEffect(() => {
    saveCharacter(character)
    schedulePush()
  }, [character])

  // 邮箱草稿/已发送/回收站只存在本机，跟着一起镜像；页面收起时补推一次
  useEffect(() => {
    const onMailChanged = () => schedulePush()
    const onHide = () => flushPush()
    window.addEventListener(MAIL_CHANGED_EVENT, onMailChanged)
    window.addEventListener('pagehide', onHide)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      window.removeEventListener(MAIL_CHANGED_EVENT, onMailChanged)
      window.removeEventListener('pagehide', onHide)
      document.removeEventListener('visibilitychange', onHide)
    }
  }, [])

  // 他把东西落到这台手机上（备忘录 / 日历）。服务端落的那两样不经过这里。
  const actionCtx = useMemo<ActionContext>(
    () => ({
      addNote: (body) => {
        const current = osRef.current
        if (current.notes.some((n) => n.body.trim() === body)) return false
        const note: Note = { id: uid(), title: '', body, createdAt: Date.now() }
        const next = { ...current, notes: [note, ...current.notes] }
        osRef.current = next
        setOs(next)
        return true
      },
      addAnniversary: (title, at, yearly) => {
        const current = osRef.current
        const dup = current.anniversaries.some(
          (a) => a.title.trim() === title && sameSlot(a.date, at, yearly),
        )
        if (dup) return false
        // 他记的都是「他自己的事」，标成 event，日历里不进倒计时
        const item: Anniversary = { id: uid(), title, date: at, yearly, kind: 'event' }
        const next = { ...current, anniversaries: [...current.anniversaries, item] }
        osRef.current = next
        setOs(next)
        return true
      },
    }),
    [],
  )

  // 落地一批动作，返回带 applied 标记的副本，气泡按它决定留痕是「实」还是「虚」
  const landActions = useCallback(
    (actions: CharAction[]) => resolveActions(actions, actionCtx),
    [actionCtx],
  )

  // ---- 他的主动消息 ----
  // 服务端按「理由 + 节流」决定什么时候说话，前端只负责到点取货。
  // 页面开着时由 SSE 触发读取；页面关着时走 Web Push，下次打开再补。
  const ingestPending = useCallback(async () => {
    try {
      const { messages } = await pendingPulseMessages()
      if (!messages.length) return
      const current = chatRef.current
      const knownIds = new Set(current.messages.map((m) => m.id))
      const additions = messages
        .filter((m) => !knownIds.has(`pulse-${m.id}`))
        .map((m) => {
          // 他主动开口时顺手挂的动作，收到时才落地（幂等由 appliedActions 台账保证）
          const actions = m.actions?.length ? landActions(m.actions) : undefined
          return {
            id: `pulse-${m.id}`,
            role: 'assistant' as const,
            content: m.content,
            createdAt: Math.max(m.deliverAt, m.createdAt),
            ...(actions ? { actions } : {}),
          }
        })
      if (additions.length) {
        const next = {
          ...current,
          messages: [...current.messages, ...additions],
          lastActiveAt: Date.now(),
        }
        chatRef.current = next
        saveChat(next)
        setChat(next)
      }
      await ackPulseMessages(messages.map((m) => m.id))
    } catch (e) {
      console.error('[pulse] 主动消息接收失败：', e)
    }
  }, [landActions])

  // 补回「没送达的回复」：发完消息就把页面关掉，他的回复其实还在服务端存着，
  // 只是那次 HTTP 响应没人接。这里按服务端原始 id 补上气泡（recall 才找得到），
  // 显示成功后再 ack 出队 —— 读一次就删的话，中途再崩一次就真的丢了。
  const ingestReplies = useCallback(async () => {
    // 上一趟还在连发气泡（中间有 await sleep），这一趟直接让路：
    // 记下需要再排空一次，避免新到的 reply 事件被防重入闸门吞掉
    if (ingestingRepliesRef.current) {
      ingestRepliesAgainRef.current = true
      return
    }
    ingestingRepliesRef.current = true
    try {
      do {
        ingestRepliesAgainRef.current = false
        try {
          const { replies } = await pendingChatReplies()
          if (!replies.length) continue
          const acked: string[] = []
          for (const r of replies) {
            // 没有 id 就没法去重也没法 ack，不显示，交给服务端 TTL 清掉
            if (!r.messageId) continue
            acked.push(r.messageId)
            // 实时那条路已经渲染过这一轮了：只 ack 出队，别再冒一遍气泡
            if (renderedReplies.has(r.messageId)) continue
            renderedReplies.add(r.messageId)
            // 和实时回复走同一套节奏：剥动作块、拆气泡、连发、留痕、念出来。
            // 少了这一段，补发的回复会一次性糊成一大坨，跟刚聊完的那几条不像同一个人
            const text = stripActions(r.content)
            const bubbles = splitBubbles(text)
            if (!bubbles.length) continue
            speak(text, settingsRef.current.ttsEnabled)
            const actions = r.actions?.length ? landActions(r.actions) : undefined
            const recalled = (actions ?? []).filter(
              (a) => a.kind === 'recall' && a.applied && typeof (a.payload as { id?: string }).id === 'string',
            )
            const recalledIds = new Set(recalled.map((a) => (a.payload as { id: string }).id))
            for (let i = 0; i < bubbles.length; i++) {
              if (i > 0) await sleep(typingDelay(bubbles[i - 1]))
              const last = i === bubbles.length - 1
              setChat((prev) => {
                const kept = recalledIds.size
                  ? prev.messages.filter((m) => !recalledIds.has(m.id))
                  : prev.messages
                // 气泡 id 只在最后一条用服务端 id（recall 的句柄），前面的加后缀免得撞
                const id = last ? r.messageId : `${r.messageId}#${i}`
                if (kept.some((m) => m.id === id)) return { ...prev, messages: kept }
                return {
                  ...prev,
                  messages: [
                    ...kept,
                    {
                      id,
                      role: 'assistant' as const,
                      content: bubbles[i],
                      createdAt: r.createdAt,
                      ...(last && actions ? { actions } : {}),
                      ...(last && r.thinking ? { thinking: r.thinking } : {}),
                    },
                  ],
                  lastActiveAt: Date.now(),
                }
              })
            }
          }
          if (acked.length) {
            await ackChatReplies(acked).catch((e: unknown) =>
              console.error('[chat] 回复已显示，但服务端回执失败：', e),
            )
          }
        } catch (e) {
          console.error('[chat] 补发回复失败：', e)
        }
      } while (ingestRepliesAgainRef.current)
    } finally {
      ingestingRepliesRef.current = false
    }
  }, [landActions])

  // 他发了主动消息 / 回了话，服务端立刻推 pulse / reply，这里只管去取；
  // 兜底轮询只在 SSE 断着的时候才跑，免得连接好好的还白问一遍
  const ingest = useCallback(() => {
    if (document.visibilityState !== 'visible') return
    void ingestPending()
    void ingestReplies()
  }, [ingestPending, ingestReplies])

  const syncFromServer = useCallback(() => {
    void pullSync()
      .then(applyPulledSync)
      .catch((e: unknown) => console.error('[sync] 多端聊天同步失败：', e))
  }, [applyPulledSync])

  useEffect(() => {
    const offPulse = onEvent('pulse', ingest)
    const offReply = onEvent('reply', ingest)
    const offSync = onEvent('sync', syncFromServer)
    const refresh = () => {
      ingest()
      if (document.visibilityState === 'visible') syncFromServer()
    }
    const offConnection = onConnectionRestored(() => {
      ingest()
      syncFromServer()
    })
    ingest()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      offPulse()
      offReply()
      offSync()
      offConnection()
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [ingest, syncFromServer])

  useFallbackPoll(() => {
    if (!isConnected()) ingest()
  }, pollMs)

  // 纪念日同步给服务端，节日时他才会主动提
  useEffect(() => {
    const id = setTimeout(() => {
      syncTimeline({
        anniversaries: os.anniversaries.map((a) => ({
          id: a.id,
          title: a.title,
          date: a.date,
          yearly: a.yearly,
          kind: a.kind ?? 'anniversary',
        })),
        togetherSince: os.togetherSince,
      }).catch(() => {})
    }, 1_500)
    return () => clearTimeout(id)
  }, [os.anniversaries, os.togetherSince])

  // 页面在前台 = 人在，告诉他别急着催。
  // 平时靠 SSE 连接本身报「在线」（连上时服务端就 touchUser 了），
  // 这里只在从后台切回前台时补一拍 —— 后台期间连接可能被系统掐了又重连，
  // 重连那一下未必赶得上，补一拍最稳。
  useEffect(() => {
    const beat = () => {
      if (document.visibilityState === 'visible') heartbeat().catch(() => {})
    }
    beat()
    document.addEventListener('visibilitychange', beat)
    return () => document.removeEventListener('visibilitychange', beat)
  }, [])

  // 点通知栏消息 → 打开对应 App
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; url?: string } | undefined
      if (data?.type === 'push-received') {
        ingest()
        return
      }
      if (data?.type !== 'notification-click') return
      ingest()
      const target = openTarget(String(data.url ?? ''))
      if (target) setActive(target)
    }
    navigator.serviceWorker.addEventListener('message', onMessage)
    return () => navigator.serviceWorker.removeEventListener('message', onMessage)
  }, [ingest])

  useEffect(() => {
    const target = openTarget(window.location.search)
    if (target) {
      setActive(target)
      window.history.replaceState(null, '', window.location.pathname)
    }
  }, [])

  const reset = useCallback(() => {
    // 服务端镜像也要一起清掉，否则下次打开又被当成备份复原回来
    void clearServerSyncState()
    clearLocalMailbox()
    clearAppliedActions()
    setChat(createInitialChat())
    setSettings(loadSettings())
    setOs(createInitialOs())
    setCharacter(loadCharacter())
    setMailbox(loadLocalMailbox())
    setActive(null)
  }, [])

  // 从今日留言小组件点进备忘录时 = true，备忘录直接展示那条留言
  const [notesFromMemo, setNotesFromMemo] = useState(false)

  const close = useCallback(() => {
    setActive(null)
    setNotesFromMemo(false)
  }, [])

  // 从文件夹/桌面打开任何 App 前，先收起文件夹浮层
  const openApp = useCallback((id: AppId) => {
    setGamesFolderOpen(false)
    setActive(id)
  }, [])

  const openGame = useCallback((id: GameAppId) => {
    setGamesFolderOpen(false)
    setActive(id)
  }, [])

  const openMemo = useCallback(() => {
    setNotesFromMemo(true)
    setActive('notes')
  }, [])

  // 只清聊天记录：配合服务端记忆清除，防止本地历史把旧内容再喂回去
  const clearChat = useCallback(() => setChat(createInitialChat()), [])

  // 设置页里改「在一起的日子」：日历里那条同名纪念日跟着走，否则两处会各说各的
  const setTogetherSince = useCallback((ts: number) => {
    const current = osRef.current
    const next: OsState = {
      ...current,
      togetherSince: ts,
      anniversaries: current.anniversaries.map((a) => (a.id === 'together' ? { ...a, date: ts } : a)),
    }
    osRef.current = next
    setOs(next)
  }, [])

  const renderApp = () => {
    switch (active) {
      case 'chat':
        return (
          <ChatScreen
            character={character}
            chat={chat}
            settings={settings}
            onChange={setChat}
            onActions={landActions}
            onBack={close}
            onSetupCharacter={() => setActive('settings')}
          />
        )
      case 'photos':
        return <PhotosApp os={os} onChange={setOs} onBack={close} />
      case 'notes':
        return <NotesApp os={os} onChange={setOs} character={character} memo={memo} onBack={close} initialMemoView={notesFromMemo} />
      case 'mail':
        return <MailApp character={character} onBack={close} />
      case 'calendar':
        return <CalendarApp os={os} onChange={setOs} onBack={close} />
      case 'book':
        return <BookApp character={character} onBack={close} />
      case 'journal':
        return <JournalApp onBack={close} />
      case 'music':
        return <MusicApp characterName={character.name} onBack={close} />
      case 'gomoku':
        return <GomokuApp onBack={close} />
      case 'quiz':
        return <QuizApp onBack={close} />
      case 'ludo':
        return <LudoApp onBack={close} />
      case 'battleship':
        return <BattleshipApp onBack={close} />
      case 'roleplay':
        return <RoleplayApp onBack={close} />
      case 'settings':
        return (
          <SettingsApp
            character={character}
            onCharacterChange={setCharacter}
            togetherSince={os.togetherSince}
            onTogetherSinceChange={setTogetherSince}
            settings={settings}
            onChange={setSettings}
            onReset={reset}
            onClearChat={clearChat}
            onBack={close}
            initialPage={isCharacterReady(character) ? null : 'profile'}
          />
        )
      default:
        return null
    }
  }

  return (
    <div className="stage">
      <div className="phone">
        <div className="phone-screen">
          {/* 壁纸是全局背景：桌面小组件和打开的应用都半透明地浮在它之上 */}
          <Wallpaper />
          <HomeScreen
            character={character}
            os={os}
            unreadMails={unreadMails}
            memo={memo}
            bookUnread={bookUnread}
            journalUnread={journalUnread}
            musicUnread={musicUnread}
            onOpen={openApp}
            onOpenGames={() => setGamesFolderOpen(true)}
            onOpenMemo={openMemo}
          />
          {active && (
            <AppShell onClose={close}>
              {renderApp()}
            </AppShell>
          )}
          {gamesFolderOpen && !active && (
            <GamesFolder onOpenGame={openGame} onClose={() => setGamesFolderOpen(false)} />
          )}
        </div>
      </div>
    </div>
  )
}
