import { useCallback, useEffect, useState } from 'react'
import { getMusic, markMusicSeen, pickMusic, stopMusic } from '../lib/api'
import type { MusicStatus } from '../lib/api'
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

function fmtAgo(ts: number): string {
  const diff = Date.now() - ts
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
