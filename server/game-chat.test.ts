import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildSystemPrompt, shouldCommentOnGameEvent } from './game-chat.ts'
import type { CharacterPayload } from './prompt.ts'

const character: CharacterPayload = { name: 'S', persona: '人设', style: '每次回复 1-3 句' }

test('对局吐槽的 system prompt 明确人称：自己是「我」，玩家是「你」', async () => {
  for (const game of ['gomoku', 'ludo', 'battleship'] as const) {
    const prompt = await buildSystemPrompt(character, game)
    assert.ok(prompt.includes('人称约定'), `${game} 的提示词缺少人称约定`)
    assert.ok(prompt.includes('「我」就是你自己'), `${game} 的提示词没说明「我」是自己`)
    assert.ok(prompt.includes('「你」就是坐在对面'), `${game} 的提示词没说明「你」是玩家`)
    assert.ok(prompt.includes('不许用「他」'), `${game} 的提示词没有禁止旁观者口吻`)
  }
})

test('关键对局事件总会触发吐槽', () => {
  assert.equal(shouldCommentOnGameEvent('gomoku', 'match-1', 'win', true), true)
  assert.equal(shouldCommentOnGameEvent('ludo', 'match-2', 'capture', true), true)
})

test('普通事件触发概率确定且保持低频', () => {
  const selected = Array.from({ length: 1_000 }, (_, i) =>
    shouldCommentOnGameEvent('gomoku', 'match-rate', `move-${i}`, false),
  )
  const repeat = Array.from({ length: 1_000 }, (_, i) =>
    shouldCommentOnGameEvent('gomoku', 'match-rate', `move-${i}`, false),
  )
  assert.deepEqual(repeat, selected, '同一局和事件序号应得到相同触发结果')
  const count = selected.filter(Boolean).length
  assert.ok(count >= 80 && count <= 160, `实际触发 ${count}/1000，应接近 12%`)
})
