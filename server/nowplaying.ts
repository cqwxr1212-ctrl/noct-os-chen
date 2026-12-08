/**
 * 桌面播放器读取：问一下系统「现在在放什么」。
 *
 * 只在打开首页时查一次，不轮询、不跑定时器 —— 一次探测就是 fork 一个进程，
 * 定时跑会明显费电。结果在服务端缓存几秒，避免双开标签页重复 fork。
 *
 * 平台差异：
 *   macOS   osascript 问 Spotify / Apple Music（有 AppleScript 字典）
 *   Windows PowerShell + WinRT 的 SMTC，一次覆盖所有注册了系统媒体控制的播放器
 *
 * 读不到（没装、没在放、没权限、超时）一律返回 null，由调用方回落到拟真层。
 */

import { execFile } from 'node:child_process'

export interface NowPlaying {
  title: string
  artist: string
  /** 毫秒；播放器没给就是 undefined */
  durationMs?: number
  /** 毫秒；播放器没给就是 undefined */
  positionMs?: number
  playing: boolean
  /** 来源播放器，给 UI 显示用 */
  source: string
}

/** 探测超时：超时就当没读到，绝不拖住首页。冷启动要加载 AppleScript 字典，给宽一点 */
const PROBE_TIMEOUT_MS = 4000
/** 缓存窗口：同一时刻只 fork 一次 */
const CACHE_MS = 8000

let cache: { key: string; at: number; value: NowPlaying | null } | null = null
let inflight: { key: string; promise: Promise<NowPlaying | null> } | null = null

function run(cmd: string, args: string[], timeout = PROBE_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 64 * 1024, windowsHide: true }, (err, stdout) => {
      resolve(err ? '' : String(stdout ?? ''))
    })
  })
}

/** 一行一个字段，空行表示「没在放」 */
function parseLines(out: string): string[] | null {
  const lines = out.split('\n').map((x) => x.trim())
  if (lines.length < 2 || !lines[0]) return null
  return lines
}

function toMs(seconds: string): number | undefined {
  const n = Number(seconds)
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : undefined
}

/** Spotify 的 duration 是毫秒，player position 是秒 —— 两个单位不一样，别混 */
function msDirect(value: string): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
}

// ------------------------------------------------------------------ macOS

const SPOTIFY_SCRIPT = `
tell application "Spotify"
  if player state is stopped then return ""
  set t to name of current track
  set a to artist of current track
  set d to duration of current track
  set p to player position
  set s to (player state as text)
  return t & "\\n" & a & "\\n" & d & "\\n" & p & "\\n" & s
end tell
`

const MUSIC_SCRIPT = `
tell application "Music"
  if player state is stopped then return ""
  set t to name of current track
  set a to artist of current track
  set d to duration of current track
  set p to player position
  set s to (player state as text)
  return t & "\\n" & a & "\\n" & d & "\\n" & p & "\\n" & s
end tell
`

async function probeMac(script: string, source: string): Promise<NowPlaying | null> {
  const out = await run('osascript', ['-e', script])
  const lines = parseLines(out)
  if (!lines) return null
  const [title, artist, duration, position, state] = lines
  if (!title) return null
  return {
    title,
    artist: artist ?? '',
    durationMs: msDirect(duration ?? ''),
    positionMs: toMs(position ?? ''),
    playing: (state ?? '').toLowerCase() === 'playing',
    source,
  }
}

// ------------------------------------------------------------------ Windows

const SMTC_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  [void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
  $task = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()
  $task.Wait(-1) | Out-Null
  $mgr = $task.Result
  $session = $mgr.GetCurrentSession()
  if ($null -eq $session) { exit 0 }
  $infoTask = $session.TryGetMediaPropertiesAsync()
  $infoTask.Wait(-1) | Out-Null
  $info = $infoTask.Result
  $playback = $session.GetPlaybackInfo()
  $timeline = $session.GetTimelineProperties()
  $state = $playback.PlaybackStatus.ToString()
  $app = $session.SourceAppUserModelId
  $dur = [int64]$timeline.EndTime.TotalMilliseconds
  $pos = [int64]$timeline.Position.TotalMilliseconds
  Write-Output ($info.Title)
  Write-Output ($info.Artist)
  Write-Output $dur
  Write-Output $pos
  Write-Output $state
  Write-Output $app
} catch {
  exit 0
}
`

/** 从 AUMID 里猜一个好看的播放器名 */
function prettySource(aumid: string): string {
  const s = aumid.toLowerCase()
  if (s.includes('spotify')) return 'Spotify'
  if (s.includes('cloudmusic') || s.includes('netease')) return '网易云音乐'
  if (s.includes('applemusic') || s.includes('itunes')) return 'Apple Music'
  if (s.includes('qqmusic')) return 'QQ音乐'
  if (s.includes('kugou')) return '酷狗音乐'
  if (s.includes('foobar')) return 'foobar2000'
  if (s.includes('vlc')) return 'VLC'
  return aumid.split('!')[0] || '播放器'
}

async function probeWindows(): Promise<NowPlaying | null> {
  const out = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SMTC_SCRIPT],
    PROBE_TIMEOUT_MS * 2,
  )
  const lines = parseLines(out)
  if (!lines) return null
  const [title, artist, duration, position, state, app] = lines
  if (!title) return null
  const dur = Number(duration)
  const pos = Number(position)
  return {
    title,
    artist: artist ?? '',
    durationMs: Number.isFinite(dur) && dur > 0 ? dur : undefined,
    positionMs: Number.isFinite(pos) && pos >= 0 ? pos : undefined,
    playing: (state ?? '').toLowerCase() === 'playing',
    source: prettySource(app ?? ''),
  }
}

// ------------------------------------------------------------------ 对外

/** 读哪个播放器。auto = 谁在放用谁 */
export type NowPlayingSource = 'auto' | 'spotify' | 'applemusic' | 'system'

export const NOW_PLAYING_SOURCES: readonly NowPlayingSource[] = ['auto', 'spotify', 'applemusic', 'system']

/** 当前平台能选的来源：macOS 没有系统媒体控制，Windows 没有 AppleScript */
export function availableSources(platform = process.platform): NowPlayingSource[] {
  if (platform === 'darwin') return ['auto', 'spotify', 'applemusic']
  if (platform === 'win32') return ['auto', 'system']
  return ['auto']
}

/** 把任意输入收敛成当前平台可用的来源；不认识或不可用就退回 auto */
export function normalizeSource(input: unknown, platform = process.platform): NowPlayingSource {
  const allowed = availableSources(platform)
  const value = typeof input === 'string' ? (input as NowPlayingSource) : 'auto'
  return allowed.includes(value) ? value : 'auto'
}

async function probeMacAuto(): Promise<NowPlaying | null> {
  // 两个都问一遍：谁在放就用谁。没装的播放器 osascript 会直接失败，很快返回。
  const [spotify, music] = await Promise.all([
    probeMac(SPOTIFY_SCRIPT, 'Spotify'),
    probeMac(MUSIC_SCRIPT, 'Apple Music'),
  ])
  if (spotify?.playing) return spotify
  if (music?.playing) return music
  return spotify ?? music
}

async function probe(source: NowPlayingSource): Promise<NowPlaying | null> {
  try {
    if (process.platform === 'darwin') {
      if (source === 'spotify') return await probeMac(SPOTIFY_SCRIPT, 'Spotify')
      if (source === 'applemusic') return await probeMac(MUSIC_SCRIPT, 'Apple Music')
      return await probeMacAuto()
    }
    if (process.platform === 'win32') return await probeWindows()
    return null
  } catch {
    return null
  }
}

/**
 * 读一次桌面播放器状态。
 *
 * 缓存 CACHE_MS，并发调用共用同一个 inflight，保证同一时刻最多 fork 一次。
 * 缓存按 source 分开存 —— 切了来源不能拿到旧来源的结果。
 * 读不到返回 null —— 调用方回落到拟真层，不要当成错误。
 */
export function readNowPlaying(source: NowPlayingSource = 'auto', now = Date.now()): Promise<NowPlaying | null> {
  const key = normalizeSource(source)
  if (cache && cache.key === key && now - cache.at < CACHE_MS) return Promise.resolve(cache.value)
  if (inflight && inflight.key === key) return inflight.promise
  const promise = probe(key)
    .then((value) => {
      cache = { key, at: Date.now(), value }
      return value
    })
    .finally(() => {
      if (inflight?.promise === promise) inflight = null
    })
  inflight = { key, promise }
  return promise
}

/** 测试用：清掉缓存 */
export function resetNowPlayingCache() {
  cache = null
  inflight = null
}
