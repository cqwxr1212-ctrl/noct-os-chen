import { useEffect, useState } from 'react'
import type { Character } from '../lib/types'
import { getAgent } from '../lib/api'
import { onConnectionRestored, onEvent } from '../lib/events'

interface Props {
  character: Character
  affection: { score: number; mood: string }
  onBack: () => void
}

/** 在线状态多久对一次。服务端按「忙的时段」算，不是按秒变，问勤了没意义 */
const PRESENCE_POLL_MS = 60_000

export function ChatHeader({ character, affection, onBack }: Props) {
  const [presence, setPresence] = useState<{ online: boolean; until: number | null } | null>(null)

  useEffect(() => {
    let alive = true
    const load = () => {
      getAgent()
        .then((snap) => {
          if (alive) setPresence(snap.presence ?? null)
        })
        .catch(() => {
          // 后端没起来：不显示状态，别谎报在线
        })
    }
    load()
    const timer = setInterval(load, PRESENCE_POLL_MS)
    const offRestored = onConnectionRestored(load)
    // 他刚回完话，状态可能刚变（忙完回来了）
    const offTurn = onEvent('turn', load)
    return () => {
      alive = false
      clearInterval(timer)
      offRestored()
      offTurn()
    }
  }, [])

  const offline = presence?.online === false
  const until = offline && presence?.until ? new Date(presence.until).toTimeString().slice(0, 5) : ''

  return (
    <div className="chat-peer">
      <button className="peer-back" onClick={onBack} aria-label="返回桌面">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M14.5 5.5 8 12l6.5 6.5" />
        </svg>
      </button>
      <div className="peer-avatar">
        {character.avatar ? (
          <img src={character.avatar} alt="" />
        ) : (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
            <path d="M20.4 14.9A8.6 8.6 0 0 1 9.1 3.6a8.6 8.6 0 1 0 11.3 11.3Z" />
          </svg>
        )}
      </div>
      <div className="peer-info">
        <div className="peer-name">{character.name}</div>
        <div className={offline ? 'peer-status offline' : 'peer-status'}>
          <span className="peer-dot" />
          {offline ? `离线${until ? ` · 忙到 ${until}` : ''}` : `在线 · ${affection.mood}`}
        </div>
      </div>
      <button className="peer-action" aria-label="更多">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
          <circle cx="5" cy="12" r="1.7" />
          <circle cx="12" cy="12" r="1.7" />
          <circle cx="19" cy="12" r="1.7" />
        </svg>
      </button>
    </div>
  )
}
