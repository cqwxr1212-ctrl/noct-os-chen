import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 拟真层不碰音频，只维护「一首歌 + 开始时间」，进度全靠 startedAt 现算。
// 这里测的就是这条时间线：点歌、重复点歌不重开、放完、停止、按天确定性挑歌。
const sandbox = mkdtempSync(join(tmpdir(), 'noct-os-music-'))

const MIN = 60_000

/**
 * music.ts 把状态缓存在内存里，且 data/ 路径在模块加载时按 cwd 定死。
 * 每个场景换一个 cwd + 换 query 重新 import，才能拿到干净的模块和干净的数据文件。
 */
async function fresh(seed: string) {
  const dir = join(sandbox, seed)
  mkdirSync(join(dir, 'data'), { recursive: true })
  process.chdir(dir)
  return import(`./music.ts?case=${seed}`)
}

test('play：点歌后 current 有歌，history 记一条', async () => {
  const m = await fresh('play')
  const t0 = 1_700_000_000_000
  m.play({ title: 'Moon River', artist: 'Audrey Hepburn' }, 'char', t0)

  const s = m.musicStatus(t0)
  assert.equal(s.current?.title, 'Moon River')
  assert.equal(s.current?.by, 'char')
  assert.equal(s.current?.positionMs, 0)
  assert.equal(s.current?.playing, true)
  assert.equal(s.history.length, 1)
  assert.equal(s.history[0].count, 1)
})

test('play：同一首歌正在放时重复点，不重开也不重复记历史', async () => {
  const m = await fresh('dedupe')
  const t0 = 1_700_000_000_000
  m.play({ title: 'Moon River', artist: 'Audrey Hepburn' }, 'char', t0)
  m.play({ title: 'Moon River', artist: 'Audrey Hepburn' }, 'char', t0 + 30_000)

  const s = m.musicStatus(t0 + 30_000)
  assert.equal(s.current?.startedAt, t0)
  assert.equal(s.current?.positionMs, 30_000)
  assert.equal(s.history.length, 1)
  assert.equal(s.history[0].count, 1)
})

test('play：放完之后再点同一首，算新的一次共听', async () => {
  const m = await fresh('replay')
  const t0 = 1_700_000_000_000
  m.play({ title: 'Moon River', artist: 'Audrey Hepburn', durationMs: 2 * MIN }, 'char', t0)
  m.play({ title: 'Moon River', artist: 'Audrey Hepburn', durationMs: 2 * MIN }, 'char', t0 + 3 * MIN)

  const s = m.musicStatus(t0 + 3 * MIN)
  assert.equal(s.current?.startedAt, t0 + 3 * MIN)
  assert.equal(s.history.length, 1)
  assert.equal(s.history[0].count, 2)
})

test('musicStatus：进度按真实时间推进，放完 playing 变 false 且进度封顶', async () => {
  const m = await fresh('progress')
  const t0 = 1_700_000_000_000
  m.play({ title: 'City of Stars', artist: 'Ryan Gosling', durationMs: 3 * MIN }, 'char', t0)

  const mid = m.musicStatus(t0 + MIN)
  assert.equal(mid.current?.positionMs, MIN)
  assert.equal(mid.current?.playing, true)

  const done = m.musicStatus(t0 + 10 * MIN)
  assert.equal(done.current?.positionMs, 3 * MIN)
  assert.equal(done.current?.playing, false)
})

test('stop：清掉 current，历史保留', async () => {
  const m = await fresh('stop')
  const t0 = 1_700_000_000_000
  m.play({ title: '夜空中最亮的星', artist: '逃跑计划' }, 'char', t0)
  m.stop(t0 + MIN)

  const s = m.musicStatus(t0 + MIN)
  assert.equal(s.current, null)
  assert.equal(s.history.length, 1)
})

test('play：歌名为空抛错', async () => {
  const m = await fresh('empty')
  assert.throws(() => m.play({ title: '   ', artist: '' }, 'char', 1_700_000_000_000), /缺少歌名/)
})

test('pickForToday：同一天挑同一首，且当前有歌在放时不换', async () => {
  const m = await fresh('pick')
  const t0 = 1_700_000_000_000
  const first = m.pickForToday(t0).current
  assert.ok(first?.title)

  const again = m.pickForToday(t0 + 60_000).current
  assert.equal(again?.title, first.title)
  assert.equal(again?.startedAt, first.startedAt)
})

test('recentListenedText：按最近听的排序，带次数', async () => {
  const m = await fresh('recent')
  const t0 = 1_700_000_000_000
  m.play({ title: 'A', artist: 'x', durationMs: MIN }, 'char', t0)
  m.play({ title: 'B', artist: 'y', durationMs: MIN }, 'char', t0 + 2 * MIN)

  const text = m.recentListenedText(5)
  assert.match(text, /《B》/)
  assert.ok(text.indexOf('《B》') < text.indexOf('《A》'))
  assert.match(text, /一起听过 1 次/)
})

// ---- 今日推荐 ----
// 测试环境没有角色也没有 apiKey，ensureRecommendation 一定走兜底分支：
// 这正好把「确定性 + 一天一首 + 看过标记」这三条钉死。

test('ensureRecommendation：没有模型时走兜底，同一天同一首', async () => {
  const m = await fresh('rec-fallback')
  const t0 = 1_700_000_000_000
  const a = await m.ensureRecommendation(t0)
  assert.ok(a.title)
  assert.ok(a.note)
  const d = new Date(t0)
  const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  assert.equal(a.day, key)

  const b = await m.ensureRecommendation(t0 + 3_600_000)
  assert.equal(b.title, a.title)
  assert.equal(b.createdAt, a.createdAt)
})

test('ensureRecommendation：换一天就换一首（或至少重新生成）', async () => {
  const m = await fresh('rec-day')
  const t0 = 1_700_000_000_000
  const a = await m.ensureRecommendation(t0)
  const b = await m.ensureRecommendation(t0 + 86_400_000)
  assert.notEqual(b.day, a.day)
  assert.notEqual(b.createdAt, a.createdAt)
})

test('ensureRecommendation：结果落盘，重新加载后还在', async () => {
  const m = await fresh('rec-persist')
  const t0 = 1_700_000_000_000
  const a = await m.ensureRecommendation(t0)
  const s = m.musicStatus(t0)
  assert.equal(s.recommendation?.title, a.title)
  assert.equal(s.recommendation?.day, a.day)
})

test('markRecommendationSeen：只写一次 seenAt，重复调用不改时间', async () => {
  const m = await fresh('rec-seen')
  const t0 = 1_700_000_000_000
  await m.ensureRecommendation(t0)
  assert.equal(m.recommendationUnread(t0), true)

  m.markRecommendationSeen(t0 + 1000)
  assert.equal(m.recommendationUnread(t0 + 1000), false)
  const first = m.musicStatus(t0 + 1000).recommendation?.seenAt
  assert.equal(first, t0 + 1000)

  m.markRecommendationSeen(t0 + 5000)
  assert.equal(m.musicStatus(t0 + 5000).recommendation?.seenAt, first)
})

test('recommendationUnread：昨天的推荐不算今天的未读', async () => {
  const m = await fresh('rec-stale')
  const t0 = 1_700_000_000_000
  await m.ensureRecommendation(t0)
  assert.equal(m.recommendationUnread(t0 + 86_400_000), false)
})

test('setPrefs：两边分开存，去重、去空白、截断到 20 字、最多 8 条', async () => {
  const m = await fresh('prefs-set')
  const t0 = 1_700_000_000_000
  const p = m.setPrefs(
    {
      user: ['民谣', ' 民谣 ', '', '后摇', 'x'.repeat(40)],
      char: ['老爵士', '深夜电台'],
    },
    t0,
  )
  assert.deepEqual(p.user, ['民谣', '后摇', 'x'.repeat(20)])
  assert.deepEqual(p.char, ['老爵士', '深夜电台'])
  assert.equal(p.updatedAt, t0)

  const many = m.setPrefs({ user: Array.from({ length: 12 }, (_, i) => `t${i}`), char: [] }, t0)
  assert.equal(many.user.length, 8)
})

test('setPrefs：覆盖式保存，不是追加', async () => {
  const m = await fresh('prefs-overwrite')
  const t0 = 1_700_000_000_000
  m.setPrefs({ user: ['民谣', '后摇'], char: ['老爵士'] }, t0)
  const p = m.setPrefs({ user: ['电子'], char: [] }, t0 + 1)
  assert.deepEqual(p.user, ['电子'])
  assert.deepEqual(p.char, [])
})

test('getPrefs：没设置过时返回两个空数组，prefsEmpty 为 true', async () => {
  const m = await fresh('prefs-empty')
  const p = m.getPrefs()
  assert.deepEqual(p.user, [])
  assert.deepEqual(p.char, [])
  assert.equal(m.prefsEmpty(p), true)
  assert.equal(m.musicStatus(1_700_000_000_000).prefs.user.length, 0)
})

test('setPrefs：落盘，重新加载后还在', async () => {
  const m = await fresh('prefs-persist')
  m.setPrefs({ user: ['民谣'], char: ['老爵士'] }, 1_700_000_000_000)
  const again = await import(`./music.ts?case=${'prefs-persist'}b`)
  assert.deepEqual(again.getPrefs().user, ['民谣'])
  assert.deepEqual(again.getPrefs().char, ['老爵士'])
})

test('inferPrefs：v1 未实现，返回 null', async () => {
  const m = await fresh('prefs-infer')
  assert.equal(m.inferPrefs(), null)
})

test('suggestCharPrefs：没有角色 / 没有 key 时给兜底偏好', async () => {
  const m = await fresh('prefs-suggest')
  const list = await m.suggestCharPrefs(1_700_000_000_000)
  assert.ok(list.length > 0)
  assert.ok(list.every((x: string) => x.length <= 20))
})

test('buildChatContext：什么都没有时返回 null', async () => {
  const m = await fresh('ctx-empty')
  assert.equal(m.buildChatContext(1_700_000_000_000), null)
})

test('buildChatContext：有推荐时带上歌名、留言和「还没听」', async () => {
  const m = await fresh('ctx-rec')
  const t0 = 1_700_000_000_000
  await m.ensureRecommendation(t0)
  const rec = m.musicStatus(t0).recommendation
  const text = m.buildChatContext(t0)
  assert.ok(text.includes(rec.title))
  assert.ok(text.includes(rec.note))
  assert.ok(text.includes('还没点开听'))
  assert.ok(text.includes('不要每句都往歌上带'))
})

test('buildChatContext：她听过之后改成「听了」，并带次数', async () => {
  const m = await fresh('ctx-heard')
  const t0 = 1_700_000_000_000
  await m.ensureRecommendation(t0)
  const rec = m.musicStatus(t0).recommendation
  m.play({ title: rec.title, artist: rec.artist }, 'user', t0 + 60_000)
  m.play({ title: rec.title, artist: rec.artist }, 'user', t0 + 3_600_000)
  const text = m.buildChatContext(t0 + 3_700_000)
  assert.ok(text.includes('点开听了'))
  assert.ok(text.includes('2 次'))
  assert.ok(!text.includes('还没点开听'))
})

test('buildChatContext：只有偏好时也返回上下文', async () => {
  const m = await fresh('ctx-prefs')
  m.setPrefs({ user: ['民谣', '后摇'], char: ['老爵士'] })
  const text = m.buildChatContext(1_700_000_000_000)
  assert.ok(text.includes('她平时爱听：民谣、后摇'))
  assert.ok(text.includes('你自己偏爱：老爵士'))
  assert.ok(!text.includes('挑了'))
})

test('nowPlaying：默认关闭，开关能落盘并读回', async () => {
  const m = await fresh('nowplaying-switch')
  const t0 = 1_700_000_000_000
  assert.equal(m.musicStatus(t0).nowPlaying, false)
  assert.equal(m.nowPlayingEnabled(), false)

  assert.equal(m.setNowPlayingEnabled(true), true)
  assert.equal(m.musicStatus(t0).nowPlaying, true)

  // 重新加载模块（同一 cwd）应该从 data/music.json 读回开关
  const reload = 'nowplaying-switch-reload'
  const again = await import(`./music.ts?case=${reload}`)
  assert.equal(again.nowPlayingEnabled(), true)
})

test('nowPlayingSource：默认 auto，能落盘，平台不支持的退回 auto', async () => {
  const m = await fresh('nowplaying-source')
  const t0 = 1_700_000_000_000
  assert.equal(m.musicStatus(t0).nowPlayingSource, 'auto')

  const saved = m.setNowPlayingSource('spotify')
  assert.equal(saved, process.platform === 'darwin' ? 'spotify' : 'auto')
  assert.equal(m.musicStatus(t0).nowPlayingSource, saved)

  // 垃圾输入退回 auto
  assert.equal(m.setNowPlayingSource('netease'), 'auto')
})
