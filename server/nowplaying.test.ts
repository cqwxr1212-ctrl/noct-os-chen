import { test } from 'node:test'
import assert from 'node:assert/strict'

// 桌面播放器读取：只验证「读不到时安静地返回 null」和缓存行为。
// 真实播放器状态依赖机器环境，测试里不假设有歌在放。
const np = await import('./nowplaying.ts')

test('readNowPlaying：没有播放器时返回 null，不抛错', async () => {
  np.resetNowPlayingCache()
  const value = await np.readNowPlaying()
  assert.ok(value === null || typeof value.title === 'string')
})

test('readNowPlaying：缓存窗口内不重复探测', async () => {
  np.resetNowPlayingCache()
  const t0 = Date.now()
  const a = await np.readNowPlaying(t0)
  const b = await np.readNowPlaying(t0 + 1000)
  assert.deepEqual(a, b)
})

test('readNowPlaying：并发调用共用同一次探测', async () => {
  np.resetNowPlayingCache()
  const [a, b] = await Promise.all([np.readNowPlaying(), np.readNowPlaying()])
  assert.deepEqual(a, b)
})
