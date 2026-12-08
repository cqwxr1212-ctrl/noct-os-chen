import { useCallback, useEffect, useState } from 'react'
import { getMusic, getNowPlaying, markMusicSeen, pickMusic, saveMusicPrefs, setNowPlayingEnabled, setNowPlayingSource, stopMusic, suggestMusicPrefs } from '../lib/api'
import type { MusicPrefs, MusicStatus, NowPlayingSource } from '../lib/api'
import { onEvent } from '../lib/events'
import { AppBackButton } from '../components/AppBackButton'

interface Props {
  characterName: string
  onBack: () => void
}

function fmtDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number)
  if (!y || !m || !d) return day
  const now = new Date()
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  if (day === today) return '今天'
  return `${m}月${d}日`
}

const SOURCE_LABELS: Record<NowPlayingSource, string> = {
  auto: '自动',
  spotify: 'Spotify',
  applemusic: 'Apple Music',
  system: '系统媒体控制',
}

function fmtAgo(ts: number): string {  const diff = Date.now() - ts
  if (diff < 3_600_000) return '刚刚'
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  const days = Math.floor(diff / 86_400_000)
  if (days === 1) return '昨天'
  if (days < 30) return `${days} 天前`
  return `${Math.floor(days / 30)} 个月前`
}

/**
 * 音乐：他每天挑一首给你，附一句留言。
 *
 * 没有音频、没有封面 —— 这里只有「他挑了哪首」和「他说了什么」。
 * 推荐是懒生成的：打开这个 App 才会去要今天的，不推送、不跑定时器。
 */
export function MusicApp({ characterName, onBack }: Props) {
  const [status, setStatus] = useState<MusicStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<MusicPrefs | null>(null)
  const [saving, setSaving] = useState(false)

  const apply = useCallback((s: MusicStatus) => setStatus(s), [])

  useEffect(() => {
    let alive = true
    getMusic()
      .then((s) => {
        if (!alive) return
        apply(s)
        // 打开就算看过：清掉首页角标
        if (s.recommendation && !s.recommendation.seenAt) {
          markMusicSeen()
            .then((next) => alive && apply(next))
            .catch(() => {})
        }
      })
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : '加载失败'))
      .finally(() => alive && setLoading(false))
    const off = onEvent('music', () => {
      getMusic()
        .then((s) => alive && apply(s))
        .catch(() => {})
    })
    return () => {
      alive = false
      off()
    }
  }, [apply])

  const rec = status?.recommendation ?? null
  const current = status?.current ?? null
  const playing = current?.playing ?? false
  const history = status?.history ?? []

  const toggle = () => {
    const req = playing ? stopMusic() : pickMusic()
    req.then(apply).catch(() => {})
  }

  const prefs = status?.prefs ?? { user: [], char: [], updatedAt: 0 }
  const nowPlayingOn = status?.nowPlaying ?? false
  const source = status?.nowPlayingSource ?? 'auto'
  const [sources, setSources] = useState<NowPlayingSource[]>(['auto'])

  useEffect(() => {
    let alive = true
    getNowPlaying()
      .then((r) => alive && setSources(r.sources))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  const toggleNowPlaying = () => {
    const next = !nowPlayingOn
    setStatus((s) => (s ? { ...s, nowPlaying: next } : s))
    setNowPlayingEnabled(next)
      .then((r) => setStatus((s) => (s ? { ...s, nowPlaying: r.enabled } : s)))
      .catch((e: unknown) => {
        setStatus((s) => (s ? { ...s, nowPlaying: !next } : s))
        setError(e instanceof Error ? e.message : '设置失败')
      })
  }

  const chooseSource = (next: NowPlayingSource) => {
    if (next === source) return
    const prev = source
    setStatus((s) => (s ? { ...s, nowPlayingSource: next } : s))
    setNowPlayingSource(next)
      .then((r) => setStatus((s) => (s ? { ...s, nowPlayingSource: r.source } : s)))
      .catch((e: unknown) => {
        setStatus((s) => (s ? { ...s, nowPlayingSource: prev } : s))
        setError(e instanceof Error ? e.message : '设置失败')
      })
  }

  const startEdit = () => {
    setDraft({ ...prefs, user: [...prefs.user], char: [...prefs.char] })
    setEditing(true)
    // 第一次编辑且他自己那栏是空的：按人设生成一份，让用户改
    if (prefs.char.length === 0) {
      suggestMusicPrefs()
        .then((r) => {
          setDraft((d) => (d && d.char.length === 0 ? { ...d, char: r.char } : d))
        })
        .catch(() => {})
    }
  }

  const cancelEdit = () => {
    setEditing(false)
    setDraft(null)
  }

  const saveEdit = () => {
    if (!draft) return
    setSaving(true)
    saveMusicPrefs({ user: draft.user, char: draft.char })
      .then((s) => {
        apply(s)
        setEditing(false)
        setDraft(null)
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : '保存失败'))
      .finally(() => setSaving(false))
  }

  const addTag = (which: 'user' | 'char', text: string) => {
    const t = text.trim().slice(0, 20)
    if (!t) return
    setDraft((d) => {
      if (!d || d[which].includes(t) || d[which].length >= 8) return d
      return { ...d, [which]: [...d[which], t] }
    })
  }

  const removeTag = (which: 'user' | 'char', text: string) => {
    setDraft((d) => (d ? { ...d, [which]: d[which].filter((x) => x !== text) } : d))
  }

  if (loading) {
    return (
      <div className="app-body music-app">
        <div className="app-toolbar">
          <AppBackButton onBack={onBack} />
          <span className="app-toolbar-title">音乐</span>
          <span />
        </div>
        <div className="mail-empty">
          <span className="mail-empty-icon" aria-hidden>♪</span>
          正在翻歌单…
        </div>
      </div>
    )
  }

  return (
    <div className="app-body music-app">
      <div className="app-toolbar">
        <AppBackButton onBack={onBack} />
        <span className="app-toolbar-title">音乐</span>
        <span />
      </div>
      {error && <div className="config-status-err">{error}</div>}

      <div className="music-scroll">
        <div className="music-section-label">
          今日推荐
          {rec && <span className="music-section-day">{fmtDay(rec.day)}</span>}
        </div>

        {rec ? (
          <div className="music-rec">
            <div className="music-rec-head">
              <span className="music-rec-disc" aria-hidden>
                <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4">
                  <circle cx="12" cy="12" r="9" />
                  <circle cx="12" cy="12" r="2.6" />
                  <path d="M12 3a9 9 0 0 1 9 9" opacity="0.45" />
                </svg>
              </span>
              <div className="music-rec-meta">
                <div className="music-rec-title">{rec.title}</div>
                <div className="music-rec-artist">{rec.artist}</div>
              </div>
            </div>
            <div className="music-rec-note">{rec.note}</div>
            {rec.about && <div className="music-rec-about">{rec.about}</div>}
            <div className="music-rec-foot">
              <button className="music-play-btn" onClick={toggle}>
                {playing ? '停下' : '一起听'}
              </button>
              {playing && current && <span className="music-rec-playing">正在放《{current.title}》</span>}
            </div>
          </div>
        ) : (
          <div className="mail-empty">
            <span className="mail-empty-icon" aria-hidden>♪</span>
            <strong>今天他还没挑歌</strong>
            <span>等他挑好了，会出现在这里。</span>
          </div>
        )}

        <div className="music-section-label">
          偏好
          {!editing && (
            <button className="music-prefs-edit" onClick={startEdit}>
              {prefs.user.length || prefs.char.length ? '编辑' : '设置'}
            </button>
          )}
        </div>

        {editing && draft ? (
          <div className="music-prefs music-prefs-editing">
            <PrefRow
              label="你爱听"
              hint="他挑歌时会优先照顾这些"
              tags={draft.user}
              onAdd={(t) => addTag('user', t)}
              onRemove={(t) => removeTag('user', t)}
            />
            <PrefRow
              label="他偏爱"
              hint="他自己的口味，会带一点进来"
              tags={draft.char}
              onAdd={(t) => addTag('char', t)}
              onRemove={(t) => removeTag('char', t)}
            />
            <div className="music-prefs-actions">
              <button className="music-prefs-btn" onClick={cancelEdit} disabled={saving}>
                取消
              </button>
              <button className="music-prefs-btn music-prefs-btn-primary" onClick={saveEdit} disabled={saving}>
                {saving ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        ) : prefs.user.length || prefs.char.length ? (
          <div className="music-prefs">
            {prefs.user.length > 0 && (
              <div className="music-prefs-row">
                <span className="music-prefs-label">你爱听</span>
                <span className="music-prefs-tags">
                  {prefs.user.map((t) => (
                    <span key={t} className="music-tag">{t}</span>
                  ))}
                </span>
              </div>
            )}
            {prefs.char.length > 0 && (
              <div className="music-prefs-row">
                <span className="music-prefs-label">他偏爱</span>
                <span className="music-prefs-tags">
                  {prefs.char.map((t) => (
                    <span key={t} className="music-tag music-tag-char">{t}</span>
                  ))}
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="music-prefs music-prefs-empty">
            还没设置偏好，他只能瞎猜。
          </div>
        )}

        <div className="music-section-label">桌面播放器</div>
        <div className="music-prefs music-nowplaying">
          <div className="music-nowplaying-row">
            <div className="music-nowplaying-text">
              <span className="music-prefs-label">读取正在播放</span>
              <span className="music-prefs-hint">
                只在打开首页时读一次，不轮询。关掉后首页只显示他自己的歌单。
              </span>
            </div>
            <button
              className={`music-switch${nowPlayingOn ? ' music-switch-on' : ''}`}
              role="switch"
              aria-checked={nowPlayingOn}
              aria-label="读取桌面播放器"
              onClick={toggleNowPlaying}
            >
              <span className="music-switch-knob" />
            </button>
          </div>
          {nowPlayingOn && sources.length > 1 && (
            <div className="music-source">
              <span className="music-prefs-hint">读哪个</span>
              <div className="music-source-options">
                {sources.map((s) => (
                  <button
                    key={s}
                    className={`music-source-btn${s === source ? ' music-source-btn-on' : ''}`}
                    onClick={() => chooseSource(s)}
                  >
                    {SOURCE_LABELS[s]}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="music-section-label">一起听过的</div>
        {history.length === 0 ? (
          <div className="mail-empty">
            <span className="mail-empty-icon" aria-hidden>♪</span>
            <strong>还没有一起听过歌</strong>
            <span>点上面的「一起听」开始。</span>
          </div>
        ) : (
          <div className="note-list music-list">
            {history.map((h) => (
              <div key={`${h.title}|${h.artist}`} className="mail-card music-card">
                <div className="mail-card-content">
                  <div className="mail-card-top">
                    <span className="mail-card-sender">{fmtAgo(h.lastAt)}</span>
                    {h.count > 1 && <span className="music-count">×{h.count}</span>}
                  </div>
                  <div className="mail-card-title">{h.title}</div>
                  <div className="mail-card-preview">{h.artist || characterName || '未知歌手'}</div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

/** 一行可编辑的偏好标签：已有标签可删，输入框回车/失焦添加 */
function PrefRow({
  label,
  hint,
  tags,
  onAdd,
  onRemove,
}: {
  label: string
  hint: string
  tags: string[]
  onAdd: (text: string) => void
  onRemove: (text: string) => void
}) {
  const [text, setText] = useState('')
  const commit = () => {
    if (!text.trim()) return
    onAdd(text)
    setText('')
  }
  return (
    <div className="music-prefs-row music-prefs-row-editing">
      <div className="music-prefs-head">
        <span className="music-prefs-label">{label}</span>
        <span className="music-prefs-hint">{hint}</span>
      </div>
      <div className="music-prefs-tags">
        {tags.map((t) => (
          <button key={t} className="music-tag music-tag-removable" onClick={() => onRemove(t)}>
            {t}
            <span aria-hidden>×</span>
          </button>
        ))}
        {tags.length < 8 && (
          <input
            className="music-prefs-input"
            value={text}
            maxLength={20}
            placeholder="加一个…"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commit()
              }
            }}
            onBlur={commit}
          />
        )}
      </div>
    </div>
  )
}
