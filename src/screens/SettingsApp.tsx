import { useCallback, useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type { Character, Settings } from '../lib/types'
import { clearAll } from '../lib/storage'
import { downloadBackup, readBackupFile, restoreBackup, summarizeBackup } from '../lib/backup'
import { getConfig, saveConfig, testConfig, getMails, saveMailSettings, getPulse, savePulseSettings, pokePulse, getAgent, getMemory, deleteMemoryFact, deleteMemoryLoop, deleteMemoryCard, setMemoryCardEnabled, wipeMemory, importCharacterCard, getCharacterCard, getWorldbook, saveWorldEntry, deleteWorldEntry, getActionLog, getLlmDebug } from '../lib/api'
import type { ActionLogEntry, LlmDebugSnapshot } from '../lib/api'
import type { AgentSnapshot } from '../lib/api'
import type { PublicConfig, MailSettings, PulseSettings, MemorySnapshot, WorldEntry, ApiFormat } from '../lib/api'
import { enablePush, disablePush, notificationPermission, pushSupported } from '../lib/push'
import { AppBackButton } from '../components/AppBackButton'

interface Props {
  character: Character
  onCharacterChange: (next: Character) => void
  /** 在一起的日子；首页「相恋天数」和日历都按它算 */
  togetherSince: number
  onTogetherSinceChange: (next: number) => void
  settings: Settings
  onChange: (next: Settings) => void
  onReset: () => void
  onBack: () => void
  /** 只清空本机聊天记录（服务端记忆由「全部清除」负责） */
  onClearChat: () => void
  /** 直接落到某一页（聊天页「先设定 TA 是谁」会带着 profile 进来） */
  initialPage?: SettingsPage | null
}

export type { SettingsPage }

type Status = { kind: 'ok' | 'err' | 'busy'; text: string } | null

const SETTINGS_PAGES = [
  { id: 'profile', title: '角色与外观', description: '人设、头像与主题皮肤' },
  { id: 'conversation', title: '模型与对话', description: '模型连接、生成与语音设置' },
  { id: 'messages', title: '消息与通知', description: '来信、主动消息与推送' },
  { id: 'memory', title: '记忆与资料', description: '他的日程、记忆、世界书与动作记录' },
  { id: 'data', title: '数据管理', description: '清空本机保存的数据' },
] as const

type SettingsPage = (typeof SETTINGS_PAGES)[number]['id']

/** 日程里的钟点：昼伏夜出的人设时间戳会落到第二天凌晨，标成「次日」 */
function scheduleClock(dayStart: number, ts: number): string {
  const hours = (ts - dayStart) / 3_600_000
  const clock = new Date(ts).toTimeString().slice(0, 5)
  return hours >= 24 ? `次日${clock}` : clock
}

/** 动作记录用的相对时间：刚刚 / N 分钟前 / N 小时前 / M月D日 */
function relTime(at: number): string {
  const diff = Date.now() - at
  if (diff < 60_000) return '刚刚'
  if (diff < 60 * 60_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 24 * 3600_000) return `${Math.floor(diff / 3600_000)} 小时前`
  const d = new Date(at)
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

/** 时间戳 → <input type="date"> 要的 YYYY-MM-DD（按本地时区，不走 toISOString 的 UTC 偏移） */
function toDateInput(ts: number): string {
  const d = new Date(ts)
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

/** 备份文件大小的人话显示 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** 读文件为纯 base64（不带 data URL 前缀） */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const url = String(reader.result ?? '')
      resolve(url.slice(url.indexOf(',') + 1))
    }
    reader.onerror = () => reject(new Error('文件读取失败'))
    reader.readAsDataURL(file)
  })
}

function loadAvatarImage(file: File): Promise<{ url: string; image: HTMLImageElement }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      resolve({ url, image: img })
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('图片解析失败'))
    }
    img.src = url
  })
}

interface AvatarCrop {
  url: string
  image: HTMLImageElement
  zoom: number
  offsetX: number
  offsetY: number
}

interface AvatarCropDrag {
  pointerId: number
  x: number
  y: number
  offsetX: number
  offsetY: number
}

function avatarCropRect(image: HTMLImageElement, zoom: number, offsetX: number, offsetY: number) {
  const side = Math.min(image.naturalWidth, image.naturalHeight) / zoom
  const maxX = (image.naturalWidth - side) / 2
  const maxY = (image.naturalHeight - side) / 2
  const centerX = image.naturalWidth / 2 + Math.max(-maxX, Math.min(maxX, offsetX))
  const centerY = image.naturalHeight / 2 + Math.max(-maxY, Math.min(maxY, offsetY))
  return { side, x: centerX - side / 2, y: centerY - side / 2 }
}

export function SettingsApp({ character, onCharacterChange, togetherSince, onTogetherSinceChange, settings, onChange, onReset, onClearChat, onBack, initialPage = null }: Props) {
  const patch = (p: Partial<Settings>) => onChange({ ...settings, ...p })
  const patchChar = (p: Partial<Character>) => onCharacterChange({ ...character, ...p })
  const [activePage, setActivePage] = useState<SettingsPage | null>(initialPage)
  // 日期上限只算一次：渲染里调 Date.now() 会让每次重渲染都拿到新值
  const [todayInput] = useState(() => toDateInput(Date.now()))

  const avatarInputRef = useRef<HTMLInputElement>(null)
  const avatarCropCanvasRef = useRef<HTMLCanvasElement>(null)
  const avatarCropUrlRef = useRef<string | null>(null)
  const avatarCropDragRef = useRef<AvatarCropDrag | null>(null)
  const [avatarCrop, setAvatarCrop] = useState<AvatarCrop | null>(null)
  const [avatarStatus, setAvatarStatus] = useState<Status>(null)

  useEffect(() => () => {
    if (avatarCropUrlRef.current) URL.revokeObjectURL(avatarCropUrlRef.current)
  }, [])

  useEffect(() => {
    if (!avatarCrop) return
    const canvas = avatarCropCanvasRef.current
    const context = canvas?.getContext('2d')
    if (!canvas || !context) return
    canvas.width = 320
    canvas.height = 320
    const rect = avatarCropRect(avatarCrop.image, avatarCrop.zoom, avatarCrop.offsetX, avatarCrop.offsetY)
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.drawImage(
      avatarCrop.image,
      rect.x,
      rect.y,
      rect.side,
      rect.side,
      0,
      0,
      canvas.width,
      canvas.height,
    )
  }, [avatarCrop])

  const closeAvatarCrop = () => {
    avatarCropDragRef.current = null
    if (avatarCropUrlRef.current) URL.revokeObjectURL(avatarCropUrlRef.current)
    avatarCropUrlRef.current = null
    setAvatarCrop(null)
  }

  const onPickAvatar = async (file: File | undefined) => {
    if (!file) return
    setAvatarStatus({ kind: 'busy', text: '正在处理头像…' })
    try {
      const loaded = await loadAvatarImage(file)
      if (avatarCropUrlRef.current) URL.revokeObjectURL(avatarCropUrlRef.current)
      avatarCropUrlRef.current = loaded.url
      setAvatarCrop({ ...loaded, zoom: 1, offsetX: 0, offsetY: 0 })
      setAvatarStatus(null)
    } catch (e) {
      setAvatarStatus({ kind: 'err', text: e instanceof Error ? e.message : '未知错误' })
    }
  }

  const saveAvatarCrop = () => {
    if (!avatarCrop) return
    try {
      const canvas = document.createElement('canvas')
      canvas.width = 320
      canvas.height = 320
      const context = canvas.getContext('2d')
      if (!context) throw new Error('无法处理头像图片')
      const rect = avatarCropRect(avatarCrop.image, avatarCrop.zoom, avatarCrop.offsetX, avatarCrop.offsetY)
      context.drawImage(
        avatarCrop.image,
        rect.x,
        rect.y,
        rect.side,
        rect.side,
        0,
        0,
        canvas.width,
        canvas.height,
      )
      patchChar({ avatar: canvas.toDataURL('image/jpeg', 0.88) })
      setAvatarStatus(null)
      closeAvatarCrop()
    } catch (e) {
      setAvatarStatus({ kind: 'err', text: e instanceof Error ? e.message : '头像保存失败' })
    }
  }

  const onAvatarCropPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!avatarCrop) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    avatarCropDragRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      offsetX: avatarCrop.offsetX,
      offsetY: avatarCrop.offsetY,
    }
  }

  const onAvatarCropPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = avatarCropDragRef.current
    if (!avatarCrop || !drag || drag.pointerId !== event.pointerId) return
    const preview = event.currentTarget.getBoundingClientRect()
    if (!preview.width || !preview.height) return
    const rect = avatarCropRect(avatarCrop.image, avatarCrop.zoom, 0, 0)
    const scaleX = rect.side / preview.width
    const scaleY = rect.side / preview.height
    const maxX = (avatarCrop.image.naturalWidth - rect.side) / 2
    const maxY = (avatarCrop.image.naturalHeight - rect.side) / 2
    const offsetX = Math.max(-maxX, Math.min(maxX, drag.offsetX - (event.clientX - drag.x) * scaleX))
    const offsetY = Math.max(-maxY, Math.min(maxY, drag.offsetY - (event.clientY - drag.y) * scaleY))
    setAvatarCrop((current) => current ? { ...current, offsetX, offsetY } : current)
  }

  const onAvatarCropPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (avatarCropDragRef.current?.pointerId === event.pointerId) {
      avatarCropDragRef.current = null
    }
  }

  const onAvatarCropZoom = (value: string) => {
    const zoom = Number(value)
    setAvatarCrop((current) => {
      if (!current) return current
      const rect = avatarCropRect(current.image, zoom, 0, 0)
      const maxX = (current.image.naturalWidth - rect.side) / 2
      const maxY = (current.image.naturalHeight - rect.side) / 2
      return {
        ...current,
        zoom,
        offsetX: Math.max(-maxX, Math.min(maxX, current.offsetX)),
        offsetY: Math.max(-maxY, Math.min(maxY, current.offsetY)),
      }
    })
  }

  const [serverConfig, setServerConfig] = useState<PublicConfig | null>(null)
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [model, setModel] = useState('')
  const [apiFormat, setApiFormat] = useState<ApiFormat>('openai')
  const [status, setStatus] = useState<Status>(null)

  const [mailSettings, setMailSettings] = useState<MailSettings | null>(null)
  const [mailStatus, setMailStatus] = useState<Status>(null)

  const [pulse, setPulse] = useState<PulseSettings | null>(null)
  const [pulseStatus, setPulseStatus] = useState<Status>(null)
  const [agentSnap, setAgentSnap] = useState<AgentSnapshot | null>(null)
  const [pushOn, setPushOn] = useState(false)
  const [pushBusy, setPushBusy] = useState(false)
  const [pushCount, setPushCount] = useState(0)
  const [poking, setPoking] = useState(false)

  // ---- 记忆管理 ----
  const [memory, setMemory] = useState<MemorySnapshot | null>(null)
  const [memoryStatus, setMemoryStatus] = useState<Status>(null)

  // ---- 动作记录 ----
  const [actionLog, setActionLog] = useState<ActionLogEntry[] | null>(null)

  const loadActionLog = useCallback(async () => {
    try {
      const { entries } = await getActionLog()
      setActionLog(entries)
    } catch {
      /* 后端没起来就安静地不显示 */
    }
  }, [])

  // ---- 调试日志 ----
  const [llmDebug, setLlmDebug] = useState<LlmDebugSnapshot | null>(null)
  const [llmDebugOpen, setLlmDebugOpen] = useState(false)

  const loadLlmDebug = useCallback(async () => {
    try {
      setLlmDebug(await getLlmDebug())
    } catch {
      /* 同上：后端没起来就当没有 */
    }
  }, [])

  useEffect(() => {
    void loadActionLog()
  }, [loadActionLog])

  // 只在展开时轮询：调试日志是「现在卡在哪」的现场，不是历史记录
  useEffect(() => {
    if (!llmDebugOpen) return
    void loadLlmDebug()
    const timer = setInterval(() => void loadLlmDebug(), 3000)
    return () => clearInterval(timer)
  }, [llmDebugOpen, loadLlmDebug])

  const loadMemory = useCallback(async () => {
    try {
      setMemory(await getMemory())
    } catch {
      /* 后端没起来就安静地不显示 */
    }
  }, [])

  useEffect(() => {
    void loadMemory()
  }, [loadMemory])

  const removeFact = async (id: string) => {
    setMemoryStatus({ kind: 'busy', text: '删除中…' })
    try {
      await deleteMemoryFact(id)
      await loadMemory()
      setMemoryStatus({ kind: 'ok', text: '已删除，他不会再提这件事了。' })
    } catch (e) {
      setMemoryStatus({ kind: 'err', text: `删除失败：${e instanceof Error ? e.message : '未知错误'}` })
    }
  }

  const removeLoop = async (id: string) => {
    setMemoryStatus({ kind: 'busy', text: '删除中…' })
    try {
      await deleteMemoryLoop(id)
      await loadMemory()
      setMemoryStatus({ kind: 'ok', text: '已删除，他不会再提这件事了。' })
    } catch (e) {
      setMemoryStatus({ kind: 'err', text: `删除失败：${e instanceof Error ? e.message : '未知错误'}` })
    }
  }
  const toggleCard = async (on: boolean) => {
    setMemoryStatus({ kind: 'busy', text: on ? '开启中…' : '关闭中…' })
    try {
      await setMemoryCardEnabled(on)
      await loadMemory()
      setMemoryStatus({ kind: 'ok', text: on ? '已开启，他会带着这些印象说话。' : '已关闭，这些内容不再影响他说话。' })
    } catch (e) {
      setMemoryStatus({ kind: 'err', text: `切换失败：${e instanceof Error ? e.message : '未知错误'}` })
    }
  }

  const removeCard = async (id: string) => {
    setMemoryStatus({ kind: 'busy', text: '删除中…' })
    try {
      await deleteMemoryCard(id)
      await loadMemory()
      setMemoryStatus({ kind: 'ok', text: '已删除，他不会再这样理解你们了。' })
    } catch (e) {
      setMemoryStatus({ kind: 'err', text: `删除失败：${e instanceof Error ? e.message : '未知错误'}` })
    }
  }
  const onWipe = async () => {
    if (
      !window.confirm(
        '确定清空他记住的所有事吗？包括长期记忆和近期事项，同时会清空本机的聊天记录（否则旧聊天记录会把这些内容再带回去）。无法恢复。',
      )
    )
      return
    setMemoryStatus({ kind: 'busy', text: '清除中…' })
    try {
      await wipeMemory()
      onClearChat()
      await loadMemory()
      setMemoryStatus({ kind: 'ok', text: '已全部清除，他现在对你一无所知。' })
    } catch (e) {
      setMemoryStatus({ kind: 'err', text: `清除失败：${e instanceof Error ? e.message : '未知错误'}` })
    }
  }

  // ---- 角色卡导入 ----
  const cardInputRef = useRef<HTMLInputElement>(null)
  const [cardStatus, setCardStatus] = useState<Status>(null)
  // 服务端有卡时，聊天/来信/留言用的是卡里的人设，本机这几个字段只影响设置页显示
  const [cardActive, setCardActive] = useState(false)

  useEffect(() => {
    getCharacterCard()
      .then((res) => setCardActive(Boolean(res.card)))
      .catch(() => setCardActive(false))
  }, [])

  const backupInputRef = useRef<HTMLInputElement>(null)
  const [backupStatus, setBackupStatus] = useState<Status>(null)

  const onExportBackup = () => {
    try {
      const { filename, bytes } = downloadBackup()
      setBackupStatus({ kind: 'ok', text: `已导出 ${filename}（${formatBytes(bytes)}）` })
    } catch (e) {
      setBackupStatus({ kind: 'err', text: `导出失败：${e instanceof Error ? e.message : '未知错误'}` })
    }
  }

  const onImportBackup = async (file: File | undefined) => {
    if (!file) return
    setBackupStatus({ kind: 'busy', text: '正在读取备份…' })
    try {
      const backup = await readBackupFile(file)
      const summary = summarizeBackup(backup.data)
      const when = backup.exportedAt ? new Date(backup.exportedAt).toLocaleString() : '未知时间'
      const ok = confirm(
        `备份时间：${when}\n` +
          `${summary.messages} 条消息 · ${summary.photos} 张照片 · ${summary.notes} 条备忘 · ${summary.anniversaries} 个纪念日\n` +
          `${summary.drafts} 封草稿 · ${summary.sent} 封已发送 · ${summary.trashed} 封回收站\n\n` +
          '导入会覆盖这台设备上的现有数据，并同步覆盖服务端副本。确定继续？',
      )
      if (!ok) {
        setBackupStatus(null)
        return
      }
      await restoreBackup(backup)
      setBackupStatus({ kind: 'ok', text: '导入完成，正在刷新…' })
      // 让 App 重新从 localStorage 读一遍，比手动 setState 八个块可靠
      setTimeout(() => location.reload(), 600)
    } catch (e) {
      setBackupStatus({ kind: 'err', text: `导入失败：${e instanceof Error ? e.message : '未知错误'}` })
    }
  }

  const onImportCard = async (file: File | undefined) => {
    if (!file) return
    // 卡里的人设会整段覆盖本机已填的，先问一句；没填过就不打扰
    const hasLocalPersona = Boolean(character.persona.trim() || character.style.trim())
    if (hasLocalPersona) {
      const ok = confirm(
        `导入角色卡会覆盖这台设备上现有的「${character.name || '未命名'}」人设和说话风格。\n\n` +
          '卡里没写的字段不会保留。确定继续？',
      )
      if (!ok) return
    }
    setCardStatus({ kind: 'busy', text: '正在解析角色卡…' })
    try {
      const base64 = await fileToBase64(file)
      const res = await importCharacterCard(file.name, base64)
      const card = res.card
      // 把卡里的人设同步回本机 character，聊天立刻生效
      onCharacterChange({
        ...character,
        name: card.name || character.name,
        persona: [card.description, card.personality, card.scenario, card.systemPrompt]
          .filter(Boolean)
          .join('\n\n'),
        style: card.style,
        accent: card.accent || character.accent,
      })
      setCardStatus({
        kind: 'ok',
        text: `已导入「${card.name || '角色卡'}」${res.importedEntries ? `，附带 ${res.importedEntries} 条世界书` : ''}。`,
      })
    } catch (e) {
      setCardStatus({ kind: 'err', text: `导入失败：${e instanceof Error ? e.message : '未知错误'}` })
    }
  }

  // ---- 世界书 ----
  const [entries, setEntries] = useState<WorldEntry[] | null>(null)
  const [wbStatus, setWbStatus] = useState<Status>(null)
  const [wbDraft, setWbDraft] = useState<{ comment: string; keys: string; content: string; constant: boolean }>({
    comment: '',
    keys: '',
    content: '',
    constant: false,
  })

  const loadWorldbook = useCallback(async () => {
    try {
      setEntries((await getWorldbook()).entries)
    } catch {
      /* 后端没起来就安静地不显示 */
    }
  }, [])

  useEffect(() => {
    void loadWorldbook()
  }, [loadWorldbook])

  const addWorldEntry = async () => {
    if (!wbDraft.content.trim()) {
      setWbStatus({ kind: 'err', text: '先写点设定内容。' })
      return
    }
    setWbStatus({ kind: 'busy', text: '保存中…' })
    try {
      const res = await saveWorldEntry({
        comment: wbDraft.comment.trim(),
        keys: wbDraft.keys.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean),
        content: wbDraft.content.trim(),
        constant: wbDraft.constant,
        enabled: true,
      })
      setEntries(res.entries ?? (await getWorldbook()).entries)
      setWbDraft({ comment: '', keys: '', content: '', constant: false })
      setWbStatus({ kind: 'ok', text: '已添加。' })
    } catch (e) {
      setWbStatus({ kind: 'err', text: `添加失败：${e instanceof Error ? e.message : '未知错误'}` })
    }
  }

  const toggleWorldEntry = async (entry: WorldEntry, patch: Partial<WorldEntry>) => {
    try {
      await saveWorldEntry({ id: entry.id, ...patch })
      await loadWorldbook()
    } catch (e) {
      setWbStatus({ kind: 'err', text: e instanceof Error ? e.message : '操作失败' })
    }
  }

  const removeWorldEntry = async (id: string) => {
    try {
      await deleteWorldEntry(id)
      await loadWorldbook()
    } catch (e) {
      setWbStatus({ kind: 'err', text: e instanceof Error ? e.message : '删除失败' })
    }
  }

  const load = useCallback(async () => {
    try {
      const cfg = await getConfig()
      setServerConfig(cfg)
      setBaseUrl(cfg.baseUrl)
      setModel(cfg.model)
      setApiFormat(cfg.apiFormat ?? 'openai')
    } catch (e) {
      setStatus({ kind: 'err', text: `读取服务端配置失败：${e instanceof Error ? e.message : '未知错误'}` })
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    getMails()
      .then((box) => setMailSettings(box.settings))
      .catch(() => {})
  }, [])

  useEffect(() => {
    getPulse()
      .then((s) => {
        setPulse(s.settings)
        setPushCount(s.pushReady ?? 0)
        setPushOn(s.settings.pushEnabled && notificationPermission() === 'granted')
      })
      .catch(() => {})
    getAgent()
      .then(setAgentSnap)
      .catch(() => {})
  }, [])

  const patchPulse = (p: Partial<PulseSettings>) => {
    if (!pulse) return
    const next = { ...pulse, ...p }
    setPulse(next)
    savePulseSettings(p)
      .then((r) => setPulse(r.settings))
      .catch((e: unknown) =>
        setPulseStatus({ kind: 'err', text: `保存失败：${e instanceof Error ? e.message : '未知错误'}` }),
      )
  }

  const onTogglePush = async (on: boolean) => {
    setPushBusy(true)
    setPushOn(on)
    const r = on ? await enablePush() : await disablePush()
    setPushBusy(false)
    if (r.ok) {
      patchPulse({ pushEnabled: on })
      setPulseStatus(null)
      getPulse()
        .then((s) => setPushCount(s.pushReady ?? 0))
        .catch(() => {})
    } else {
      setPushOn(!on)
      setPulseStatus({ kind: 'err', text: r.error ?? (on ? '开启失败，原因未知' : '取消订阅失败，原因未知') })
    }
  }

  const onPoke = async () => {
    setPoking(true)
    try {
      const r = await pokePulse()
      setPulseStatus(
        r.said
          ? { kind: 'ok', text: `他说：${r.said}` }
          : { kind: 'err', text: `他暂时没说：${r.blocked ?? '想不出理由'}` },
      )
    } catch (e) {
      setPulseStatus({ kind: 'err', text: e instanceof Error ? e.message : '失败' })
    } finally {
      setPoking(false)
    }
  }

  const patchMail = (p: Partial<MailSettings>) => {
    if (!mailSettings) return
    const next = { ...mailSettings, ...p }
    setMailSettings(next)
    saveMailSettings(p)
      .then((r) => setMailSettings(r.settings))
      .catch((e: unknown) =>
        setMailStatus({ kind: 'err', text: `保存失败：${e instanceof Error ? e.message : '未知错误'}` }),
      )
  }

  const draft = () => ({
    baseUrl: baseUrl.trim(),
    apiKey: apiKey.trim(),
    model: model.trim(),
    apiFormat,
  })

  const onTest = async () => {
    setStatus({ kind: 'busy', text: '正在测试连接…' })
    try {
      const res = await testConfig(draft())
      setStatus({ kind: 'ok', text: `连接成功，模型回复：${res.reply.slice(0, 40)}` })
    } catch (e) {
      setStatus({ kind: 'err', text: `连接失败：${e instanceof Error ? e.message : '未知错误'}` })
    }
  }

  const onSave = async () => {
    setStatus({ kind: 'busy', text: '正在保存…' })
    try {
      const cfg = await saveConfig(draft())
      setServerConfig(cfg)
      setApiKey('')
      setStatus({ kind: 'ok', text: '已保存到服务端' })
    } catch (e) {
      setStatus({ kind: 'err', text: `保存失败：${e instanceof Error ? e.message : '未知错误'}` })
    }
  }

  const activePageTitle = SETTINGS_PAGES.find((page) => page.id === activePage)?.title ?? '设置'

  return (
    <div className="app-body settings-app">
      <div className="app-toolbar">
        <AppBackButton onBack={onBack} />
        <span className="app-toolbar-title">{activePage ? activePageTitle : '设置'}</span>
        <span />
      </div>
      {activePage === null ? (
        <div className="settings-overview">
          <p className="settings-overview-intro">选择要调整的内容</p>
          <nav className="settings-section-list" aria-label="设置分类">
            {SETTINGS_PAGES.map((page) => (
              <button
                key={page.id}
                className="settings-section-card"
                onClick={() => setActivePage(page.id)}
              >
                <span>
                  <span className="settings-section-title">{page.title}</span>
                  <span className="settings-section-description">{page.description}</span>
                </span>
                <span className="settings-section-arrow" aria-hidden="true">›</span>
              </button>
            ))}
          </nav>
        </div>
      ) : (
        <button className="settings-page-back" onClick={() => setActivePage(null)}>
          ‹ 全部设置
        </button>
      )}
      <div className="settings-group" hidden={activePage !== 'profile'}>
        <p className="settings-group-title">角色设置</p>
        <div className="char-avatar-row">
          <span
            className="char-avatar-preview"
            style={{ background: character.accent }}
            onClick={() => avatarInputRef.current?.click()}
          >
            {character.avatar ? (
              <img src={character.avatar} alt={character.name} />
            ) : (
              character.name[0] || '？'
            )}
          </span>
          <div className="char-avatar-actions">
            <button className="ghost-btn" onClick={() => avatarInputRef.current?.click()}>
              选择头像
            </button>
            {character.avatar && (
              <button className="ghost-btn" onClick={() => patchChar({ avatar: '' })}>
                移除
              </button>
            )}
          </div>
          <input
            ref={avatarInputRef}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              void onPickAvatar(e.target.files?.[0])
              e.target.value = ''
            }}
          />
        </div>
        {avatarStatus && (
          <p className={`config-status config-status-${avatarStatus.kind}`}>{avatarStatus.text}</p>
        )}

        <label className="field">
          <span>名字</span>
          <input
            value={character.name}
            onChange={(e) => patchChar({ name: e.target.value })}
            placeholder="给 TA 起个名字"
            maxLength={12}
          />
        </label>

        <label className="field">
          <span>主题色</span>
          <input
            type="color"
            value={character.accent}
            onChange={(e) => patchChar({ accent: e.target.value })}
          />
        </label>

        <label className="field">
          <span>性格（写入 prompt 的人设）</span>
          <textarea
            rows={5}
            value={character.persona}
            onChange={(e) => patchChar({ persona: e.target.value })}
            placeholder="你是××，住在用户手机里。性格、说话方式、和用户的关系都写在这里……"
          />
        </label>

        <label className="field">
          <span>说话风格</span>
          <textarea
            rows={3}
            value={character.style}
            onChange={(e) => patchChar({ style: e.target.value })}
            placeholder="说话温柔、口语化，偶尔撒娇……"
          />
        </label>
        <p className="settings-hint">
          {cardActive
            ? '当前人设由服务端角色卡接管：这里的修改只保存在本机、只影响设置页显示，聊天、来信、留言仍以角色卡为准。要改聊天人设请重新导入角色卡。'
            : '修改立即生效并保存在本机，聊天、来信都会使用新的人设。'}
        </p>

        <label className="field">
          <span>在一起的日子</span>
          <input
            type="date"
            value={toDateInput(togetherSince)}
            max={todayInput}
            onChange={(e) => {
              const value = e.target.value
              if (!value) return
              const ts = new Date(`${value}T00:00:00`).getTime()
              if (Number.isFinite(ts)) onTogetherSinceChange(ts)
            }}
          />
        </label>
        <p className="settings-hint">
          首页「相恋天数」和日历都从这天开始算，当天算第 1 天。默认是第一次打开的日子。
        </p>
        <div className="char-avatar-actions" style={{ marginTop: 4 }}>
          <button className="ghost-btn" onClick={() => cardInputRef.current?.click()}>
            导入角色卡（ST .json / .png）
          </button>
        </div>
        <input
          ref={cardInputRef}
          type="file"
          accept=".json,.png,application/json,image/png"
          hidden
          onChange={(e) => {
            void onImportCard(e.target.files?.[0])
            e.target.value = ''
          }}
        />
        {cardStatus && (
          <p className={`config-status config-status-${cardStatus.kind}`}>{cardStatus.text}</p>
        )}
        <p className="settings-hint">
          导入后角色卡保存在服务端并生效：聊天、来信、留言都以卡为准，本机这几个字段会被覆盖。
        </p>
      </div>

      <div className="settings-group" hidden={activePage !== 'conversation'}>
        <p className="settings-group-title">模型连接</p>
        <label className="field">
          <span>接口格式</span>
          <select value={apiFormat} onChange={(e) => setApiFormat(e.target.value as ApiFormat)}>
            <option value="openai">OpenAI 兼容（含 DeepSeek）</option>
            <option value="anthropic">Anthropic</option>
          </select>
        </label>

        <label className="field">
          <span>API URL</span>
          <input
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder={
              apiFormat === 'anthropic' ? 'https://api.anthropic.com/v1' : 'https://api.openai.com/v1'
            }
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>

        <label className="field">
          <span>API Key</span>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={
              serverConfig?.hasKey
                ? `已保存 ${serverConfig.apiKeyMasked}，留空则不修改`
                : '尚未配置，粘贴你的 key'
            }
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>

        <label className="field">
          <span>模型</span>
          <input
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder={apiFormat === 'anthropic' ? 'claude-sonnet-4-5' : 'gpt-4o-mini'}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>

        <div className="settings-actions">
          <button className="ghost-btn" onClick={() => void onTest()} disabled={status?.kind === 'busy'}>
            测试链接
          </button>
          <button className="primary-btn" onClick={() => void onSave()} disabled={status?.kind === 'busy'}>
            保存配置
          </button>
        </div>
        {status && <p className={`config-status config-status-${status.kind}`}>{status.text}</p>}
      </div>

      <div className="settings-group" hidden={activePage !== 'messages'}>
        <p className="settings-group-title">来信设置</p>
        <label className="field row">
          <span>定时来信（后台自动生成）</span>
          <input
            type="checkbox"
            checked={mailSettings?.enabled ?? true}
            onChange={(e) => patchMail({ enabled: e.target.checked })}
          />
        </label>
        <label className="field">
          <span>最短间隔（小时）</span>
          <input
            type="number"
            min="0.5"
            step="0.5"
            value={mailSettings?.minHours ?? 72}
            onChange={(e) => patchMail({ minHours: Number(e.target.value) || 0 })}
          />
        </label>
        <label className="field">
          <span>最长间隔（小时）</span>
          <input
            type="number"
            min="0.5"
            step="0.5"
            value={mailSettings?.maxHours ?? 120}
            onChange={(e) => patchMail({ maxHours: Number(e.target.value) || 0 })}
          />
        </label>
        <p className="settings-hint">
          {character.name}会在最短与最长间隔之间随机挑一个时间，隔 3-5 天给你写一封信，写的是这几天真实发生过的事（下过的棋、写下的东西、快到的日子）。刚聊完天他会先压着不写，等安静一阵再动笔。后端服务运行时才会生成；邮箱里也可以随时点「催一封」。
        </p>
        {mailStatus && <p className={`config-status config-status-${mailStatus.kind}`}>{mailStatus.text}</p>}
      </div>

      <div className="settings-group" hidden={activePage !== 'conversation'}>
        <p className="settings-group-title">对话体验</p>
        <label className="field">
          <span>温度 {settings.temperature.toFixed(1)}</span>
          <input
            type="range"
            min="0"
            max="2"
            step="0.1"
            value={settings.temperature}
            onChange={(e) => patch({ temperature: Number(e.target.value) })}
          />
        </label>

        <label className="field row">
          <span>语音朗读</span>
          <input
            type="checkbox"
            checked={settings.ttsEnabled}
            onChange={(e) => patch({ ttsEnabled: e.target.checked })}
          />
        </label>
      </div>

      <div className="settings-group" hidden={activePage !== 'memory'}>
        <p className="settings-group-title">他的今天</p>
        {agentSnap?.dayPlan ? (
          <>
            <p className="settings-hint">
              {agentSnap.availability === 'sleeping'
                ? '😴 睡了'
                : agentSnap.availability === 'busy'
                  ? '🔕 在忙，忙到 ' +
                    new Date(agentSnap.busyUntil ?? Date.now()).toTimeString().slice(0, 5)
                  : '💬 有空'}
              {agentSnap.dayPlan.mood ? ` · 今天心情：${agentSnap.dayPlan.mood}` : ''}
            </p>
            <ul className="schedule-list">
              {agentSnap.dayPlan.slots.map((slot) => (
                <li key={slot.start} className={slot.busy ? 'busy' : 'free'}>
                  <span className="schedule-time">
                    {scheduleClock(agentSnap.dayPlan!.dayStart, slot.start)}–
                    {scheduleClock(agentSnap.dayPlan!.dayStart, slot.end)}
                  </span>
                  <span className="schedule-title">{slot.title}</span>
                  <span className="schedule-tag">{slot.busy ? '忙' : '闲'}</span>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="settings-hint">今天的日程还没生成，他醒着的时候会自动安排。</p>
        )}
      </div>

      <div className="settings-group" hidden={activePage !== 'messages'}>
        <p className="settings-group-title">主动联系</p>
        <label className="field row">
          <span>让他主动找你说话</span>
          <input
            type="checkbox"
            checked={pulse?.enabled ?? true}
            onChange={(e) => patchPulse({ enabled: e.target.checked })}
          />
        </label>
        <label className="field">
          <span>最少间隔（分钟）</span>
          <input
            type="number"
            min="15"
            max="1440"
            value={pulse?.minGapMinutes ?? 180}
            onChange={(e) => patchPulse({ minGapMinutes: Number(e.target.value) || 0 })}
          />
        </label>
        <label className="field">
          <span>每天最多几条（0 关闭）</span>
          <input
            type="number"
            min="0"
            max="20"
            value={pulse?.maxPerDay ?? 3}
            onChange={(e) => patchPulse({ maxPerDay: Number(e.target.value) || 0 })}
          />
        </label>
        <label className="field">
          <span>安静时段（开始 - 结束，24 小时制）</span>
          <span className="field-inline">
            <input
              type="number"
              min="0"
              max="23"
              value={pulse?.quietStartHour ?? 1}
              onChange={(e) => patchPulse({ quietStartHour: Number(e.target.value) || 0 })}
            />
            <input
              type="number"
              min="0"
              max="23"
              value={pulse?.quietEndHour ?? 7}
              onChange={(e) => patchPulse({ quietEndHour: Number(e.target.value) || 0 })}
            />
          </span>
        </label>
        <label className="field row">
          <span>推送通知（页面关着也能收到）</span>
          <input
            type="checkbox"
            checked={pushOn}
            disabled={!pushSupported() || pushBusy}
            onChange={(e) => void onTogglePush(e.target.checked)}
          />
        </label>
        <p className="settings-hint">
          {pushCount > 0
            ? `后端当前有 ${pushCount} 台设备订阅了推送。换浏览器或设备后，需要在那台上重新打开这个开关。`
            : '后端还没有任何设备订阅推送。打开上面的开关，并在浏览器弹窗里允许通知。'}
        </p>
        <button
          className="chip"
          style={{ alignSelf: 'flex-start' }}
          disabled={poking}
          onClick={() => void onPoke()}
        >
          {poking ? '他在想说什么…' : '让他现在说一句'}
        </button>
        <p className="settings-hint">
          他会看时间、看你在不在，挑合适的时机主动说一两句（想起你说过的话、今天做的事、想你了）。
          凌晨的消息会压到早上再发；上一条你没回时他不会连着催。
        </p>
        {pulseStatus && <p className={`config-status config-status-${pulseStatus.kind}`}>{pulseStatus.text}</p>}
      </div>

      <div className="settings-group" hidden={activePage !== 'memory'}>
        <p className="settings-group-title">他记住的事</p>
        <p className="settings-hint">
          这些是他从聊天里记下来的关于你的长期记忆，以及你们之间还没过去的事。
          记错了就直接删掉，他不会记得被删过。
        </p>
        {memory && memory.facts.length > 0 && (
          <div className="memory-list">
            {memory.facts.map((f) => (
              <div className="memory-item" key={f.id}>
                <span className="memory-tag">{f.categoryLabel}</span>
                <span className="memory-text">{f.text}</span>
                <button className="memory-del" onClick={() => void removeFact(f.id)} aria-label="删除这条记忆">
                  删除
                </button>
              </div>
            ))}
          </div>
        )}
        {memory && memory.loops.length > 0 && (
          <div className="memory-list">
            {memory.loops.map((l) => (
              <div className="memory-item" key={l.id}>
                <span className="memory-tag">近期</span>
                <span className="memory-text">{l.text}</span>
                <button className="memory-del" onClick={() => void removeLoop(l.id)} aria-label="删除这件事">
                  删除
                </button>
              </div>
            ))}
          </div>
        )}
        {memory && (
          <p className="settings-hint" style={{ marginTop: 12 }}>
            他对你们之间怎么相处的印象。这些他早就知道，不会主动说出来，只影响他说话的语气和分寸。
          </p>
        )}
        {memory && (
          <button
            className="chip"
            style={{ alignSelf: 'flex-start' }}
            onClick={() => void toggleCard(!memory.cardEnabled)}
          >
            {memory.cardEnabled ? '底稿：正在影响他说话' : '底稿：已关闭，不影响他说话'}
          </button>
        )}
        {memory && memory.card.length > 0 && (
          <>
            <div className="memory-list">
              {memory.card.map((c) => (
                <div className="memory-item" key={c.id}>
                  <span className="memory-tag">底稿</span>
                  <span className="memory-text">{c.text}</span>
                  <button className="memory-del" onClick={() => void removeCard(c.id)} aria-label="删除这条底稿">
                    删除
                  </button>
                </div>
              ))}
            </div>
          </>
        )}
        {memory && memory.facts.length === 0 && memory.loops.length === 0 && memory.card.length === 0 && (
          <p className="settings-hint">他现在还没有记下任何事。</p>
        )}
        {memory && (memory.facts.length > 0 || memory.loops.length > 0 || memory.card.length > 0) && (
          <button
            className="chip"
            style={{ alignSelf: 'flex-start' }}
            onClick={() => void onWipe()}
          >
            全部清除
          </button>
        )}
        {memoryStatus && <p className={`config-status config-status-${memoryStatus.kind}`}>{memoryStatus.text}</p>}
      </div>

      <div className="settings-group" hidden={activePage !== 'memory'}>
        <p className="settings-group-title">动作记录</p>
        <p className="settings-hint">
          他在你手机上动手的流水账：记备忘、加日程、写记忆、收回消息，
          也包括他本来想动手但这次没动的。只保留最近 80 条。
        </p>
        {actionLog && actionLog.length > 0 && (
          <div className="action-log">
            {actionLog.map((e, i) => (
              <div className={`action-log-item${e.applied === false ? ' action-log-miss' : ''}`} key={`${e.at}-${i}`}>
                <span className="action-log-trace">{e.trace}</span>
                {e.detail && <span className="action-log-detail">{e.detail}</span>}
                <span className="action-log-time">{relTime(e.at)}</span>
              </div>
            ))}
          </div>
        )}
        {actionLog && actionLog.length === 0 && <p className="settings-hint">他还没在这台手机上动过手。</p>}
      </div>

      <div className="settings-group" hidden={activePage !== 'memory'}>
        <p className="settings-group-title">调试日志</p>
        <p className="settings-hint">
          他最近几次「想事情」的现场：谁发起的、排了多久、成没成、为什么没成。
          只有标签和耗时，没有聊天内容。展开时每 3 秒刷新一次。
        </p>
        <button className="chip" style={{ alignSelf: 'flex-start' }} onClick={() => setLlmDebugOpen((v) => !v)}>
          {llmDebugOpen ? '收起' : '展开'}
        </button>
        {llmDebugOpen && llmDebug && (
          <>
            <p className="settings-hint">
              在飞：{llmDebug.queue.running ? `${llmDebug.queue.running.priority === 'now' ? '前台' : '后台'}（第 ${llmDebug.queue.running.attempt} 次尝试）` : '没有'}
              {' · '}排队：前台 {llmDebug.queue.nowWaiting} / 后台 {llmDebug.queue.laterWaiting}
              {' · '}累计：发起 {llmDebug.queue.started}、重试 {llmDebug.queue.retried}、丢弃 {llmDebug.queue.dropped}
            </p>
            {llmDebug.entries.length > 0 ? (
              <div className="action-log">
                {llmDebug.entries.map((e) => (
                  <div
                    className={`action-log-item${e.state === 'failed' || e.state === 'dropped' ? ' action-log-miss' : ''}`}
                    key={e.id}
                  >
                    <span className="action-log-trace">
                      {e.state === 'ok'
                        ? '✅'
                        : e.state === 'failed'
                          ? '❌'
                          : e.state === 'dropped'
                            ? '⚪'
                            : e.state === 'running'
                              ? '⏳'
                              : '🕒'}{' '}
                      {e.label}
                      {e.priority === 'now' ? ' · 前台' : ' · 后台'}
                    </span>
                    <span className="action-log-detail">
                      {e.state === 'queued' ? '排队中' : e.state === 'running' ? '在飞' : e.state === 'ok' ? '成功' : e.state === 'failed' ? '失败' : '丢弃'}
                      {e.attempt > 1 ? ` · 第 ${e.attempt} 次` : ''}
                      {e.waitedMs !== undefined ? ` · 等了 ${Math.round(e.waitedMs / 1000)}s` : ''}
                      {e.tookMs !== undefined ? ` · 用了 ${Math.round(e.tookMs / 1000)}s` : ''}
                      {e.error ? ` · ${e.error}` : e.lastError ? ` · 上次：${e.lastError}` : ''}
                    </span>
                    <span className="action-log-time">{relTime(e.queuedAt)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="settings-hint">还没有请求经过闸门。</p>
            )}
          </>
        )}
      </div>

      <div className="settings-group" hidden={activePage !== 'memory'}>
        <p className="settings-group-title">世界书</p>
        <p className="settings-hint">
          你明确告诉他的设定。带关键词的条目只在你提到相关词时注入；常驻条目始终生效。
          和「他记住的事」不同，世界书里的内容是他从不会忘的设定。
        </p>
        {entries && entries.length > 0 && (
          <div className="memory-list">
            {entries.map((e) => (
              <div className="memory-item" key={e.id} style={{ opacity: e.enabled ? 1 : 0.45 }}>
                <span className="memory-tag">{e.constant ? '常驻' : e.keys.join('、') || '无关键词'}</span>
                <span className="memory-text">
                  {e.comment ? `【${e.comment}】` : ''}
                  {e.content}
                </span>
                <button
                  className="chip"
                  onClick={() => void toggleWorldEntry(e, { constant: !e.constant })}
                >
                  {e.constant ? '改为触发' : '改为常驻'}
                </button>
                <button
                  className="chip"
                  onClick={() => void toggleWorldEntry(e, { enabled: !e.enabled })}
                >
                  {e.enabled ? '停用' : '启用'}
                </button>
                <button
                  className="memory-del"
                  onClick={() => void removeWorldEntry(e.id)}
                  aria-label="删除这条设定"
                >
                  删除
                </button>
              </div>
            ))}
          </div>
        )}
        {entries && entries.length === 0 && <p className="settings-hint">世界书还是空的。</p>}
        <label className="field">
          <span>标记（可选，给条目起个名字）</span>
          <input
            value={wbDraft.comment}
            onChange={(e) => setWbDraft({ ...wbDraft, comment: e.target.value })}
            placeholder="比如：她的公司"
            maxLength={60}
          />
        </label>
        <label className="field">
          <span>关键词（逗号分隔，提到任一词时注入）</span>
          <input
            value={wbDraft.keys}
            onChange={(e) => setWbDraft({ ...wbDraft, keys: e.target.value })}
            placeholder="比如：大理, 旅行"
          />
        </label>
        <label className="field">
          <span>设定内容</span>
          <textarea
            rows={3}
            value={wbDraft.content}
            onChange={(e) => setWbDraft({ ...wbDraft, content: e.target.value })}
            placeholder="她养了一只叫芝麻的橘猫……"
            maxLength={4000}
          />
        </label>
        <label className="field" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <input
            type="checkbox"
            checked={wbDraft.constant}
            onChange={(e) => setWbDraft({ ...wbDraft, constant: e.target.checked })}
          />
          <span>常驻（不看关键词，始终注入）</span>
        </label>
        <button className="ghost-btn" style={{ alignSelf: 'flex-start' }} onClick={() => void addWorldEntry()}>
          添加条目
        </button>
        {wbStatus && <p className={`config-status config-status-${wbStatus.kind}`}>{wbStatus.text}</p>}
      </div>

      <div className="settings-group" hidden={activePage !== 'data'}>
        <p className="settings-group-title">备份</p>
        <p className="settings-hint" style={{ textAlign: 'left' }}>
          聊天、相册、备忘、人设、邮箱草稿都存在这台设备的浏览器里。换手机、换浏览器或清站点数据之前，先导出一份。
        </p>
        <div className="settings-actions">
          <button className="ghost-btn" onClick={onExportBackup}>
            导出备份
          </button>
          <button className="ghost-btn" onClick={() => backupInputRef.current?.click()}>
            导入备份
          </button>
        </div>
        <input
          ref={backupInputRef}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ''
            void onImportBackup(file)
          }}
        />
        {backupStatus && (
          <p className={`config-status config-status-${backupStatus.kind}`}>{backupStatus.text}</p>
        )}
      </div>

      <div className="settings-group" hidden={activePage !== 'data'}>
        <p className="settings-group-title">数据与隐私</p>
        <button
          className="danger-btn"
          onClick={() => {
            if (confirm('清空所有聊天记录、照片、备忘录和设置？')) {
              clearAll()
              onReset()
            }
          }}
        >
          清空所有数据
        </button>
      </div>

      <p className="settings-hint" hidden={activePage !== 'conversation'}>
        接口配置保存在服务端（data/settings.json），API key 不会下发到浏览器；未保存的字段留空表示保持不变。
      </p>
      {avatarCrop && (
        <div className="avatar-crop-overlay" onClick={closeAvatarCrop}>
          <section
            className="avatar-crop-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="avatar-crop-title"
            onClick={(event) => event.stopPropagation()}
          >
            <h2 id="avatar-crop-title">调整头像</h2>
            <p className="avatar-crop-hint">拖动图片调整位置，头像将按圆形范围裁剪</p>
            <div className="avatar-crop-stage">
              <canvas
                ref={avatarCropCanvasRef}
                className="avatar-crop-preview"
                width={320}
                height={320}
                aria-label="圆形头像裁剪预览"
                onPointerDown={onAvatarCropPointerDown}
                onPointerMove={onAvatarCropPointerMove}
                onPointerUp={onAvatarCropPointerUp}
                onPointerCancel={onAvatarCropPointerUp}
              />
            </div>
            <label className="avatar-crop-zoom">
              <span>缩放</span>
              <input
                type="range"
                min="1"
                max="3"
                step="0.01"
                value={avatarCrop.zoom}
                onChange={(event) => onAvatarCropZoom(event.target.value)}
              />
            </label>
            <div className="avatar-crop-actions">
              <button type="button" className="ghost-btn" onClick={closeAvatarCrop}>
                取消
              </button>
              <button type="button" className="primary-btn" onClick={saveAvatarCrop}>
                使用头像
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  )
}
