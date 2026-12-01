import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 落盘指到临时目录，单测不碰 data/
const TMP = mkdtempSync(join(tmpdir(), 'card-'))
process.env.CARD_FILE = join(TMP, 'card.json')
process.env.CARD_SWITCH_FILE = join(TMP, 'card-switch.json')

import {
  MAX_CARD,
  MAX_CARD_TEXT,
  allCardEntries,
  cardEnabled,
  cardReject,
  clearCard,
  deleteCardEntry,
  renderCard,
  renderCardCatalog,
  replaceCard,
  resetCardSwitchForTest,
  setCardEnabled,
  setCardForTest,
} from './plates.ts'

const reset = () => setCardForTest({ entries: [], updatedAt: 0 })

test('cardReject：给关系命名的句子一律丢掉', () => {
  for (const t of ['我们是恋人', '她是我女朋友', '我们在一起半年了', '她喜欢我', '她是我对象']) {
    assert.ok(cardReject(t), `应该拦下：${t}`)
  }
})

test('cardReject：性格评价是标签，不是印象', () => {
  for (const t of ['她很温柔', '她是个敏感的人', '她性格内向', '她有点倔']) {
    assert.ok(cardReject(t), `应该拦下：${t}`)
  }
})

test('cardReject：具体观察放行', () => {
  for (const t of ['她生气的时候声音会变轻', '她说话前会停半秒', '她不爱提工作上的事', '她说「随便」的时候其实有想法']) {
    assert.equal(cardReject(t), null, `不该拦：${t}`)
  }
})

test('cardReject：空串和超长', () => {
  assert.equal(cardReject('   '), 'empty')
  assert.equal(cardReject('一'.repeat(MAX_CARD_TEXT + 1)), 'too-long')
  assert.equal(cardReject('一'.repeat(MAX_CARD_TEXT)), null)
})

test('replaceCard：太少就保留旧底稿，不清空', () => {
  reset()
  const first = replaceCard(['她生气的时候声音会变轻', '她说话前会停半秒', '她不爱提工作上的事'], 1000)
  assert.equal(first.kept, false)
  assert.equal(first.entries.length, 3)

  const second = replaceCard(['她生气的时候声音会变轻'], 2000)
  assert.equal(second.kept, true)
  assert.equal(second.entries.length, 3)
  assert.equal(allCardEntries().length, 3)
})

test('replaceCard：全量重写，没被复述的条目淘汰', () => {
  reset()
  replaceCard(['她生气的时候声音会变轻', '她说话前会停半秒', '她不爱提工作上的事'], 1000)
  const r = replaceCard(['她说话前会停半秒', '她笑的时候会先低头', '她讨厌被追问', '她打字很快'], 2000)
  assert.equal(r.kept, false)
  assert.deepEqual(
    allCardEntries().map((e) => e.text),
    ['她说话前会停半秒', '她笑的时候会先低头', '她讨厌被追问', '她打字很快'],
  )
})

test('replaceCard：复述的条目继承首次时间并累加印证次数', () => {
  reset()
  replaceCard(['她说话前会停半秒', '她不爱提工作上的事', '她打字很快'], 1000)
  replaceCard(['她说话前会停半秒', '她不爱提工作上的事', '她讨厌被追问'], 2000)
  const kept = allCardEntries().find((e) => e.text === '她说话前会停半秒')
  assert.ok(kept)
  assert.equal(kept.firstLearnedAt, 1000)
  assert.equal(kept.lastReinforcedAt, 2000)
  assert.equal(kept.sourceCount, 2)
})

test('replaceCard：超过上限截断，重复的只留一条', () => {
  reset()
  const many = Array.from({ length: MAX_CARD + 5 }, (_, i) => `观察第${i}条`)
  const r = replaceCard([...many, '观察第0条'], 1000)
  assert.equal(r.entries.length, MAX_CARD)
})

test('replaceCard：脏条目被丢掉并记录原因', () => {
  reset()
  const r = replaceCard(['我们是恋人', '她很温柔', '她说话前会停半秒', '她打字很快', '她讨厌被追问'], 1000)
  assert.equal(r.kept, false)
  assert.equal(r.entries.length, 3)
  assert.equal(r.rejected.length, 2)
  assert.ok(r.rejected.some((x) => x.startsWith('relation:')))
  assert.ok(r.rejected.some((x) => x.startsWith('judge:')))
})

test('renderCard：空底稿不注入，非空带「不要主动提」的框架', () => {
  reset()
  assert.equal(renderCard(), '')
  replaceCard(['她说话前会停半秒', '她打字很快', '她讨厌被追问'], 1000)
  const text = renderCard(allCardEntries(), 1000)
  assert.ok(text.includes('不要主动提起'))
  assert.ok(text.includes('她说话前会停半秒'))
})

test('renderCardCatalog：空的时候给占位，非空带编号', () => {
  reset()
  assert.equal(renderCardCatalog(), '（还没有底稿）')
  replaceCard(['她说话前会停半秒', '她打字很快', '她讨厌被追问'], 1000)
  const cat = renderCardCatalog()
  assert.ok(cat.startsWith('1. '))
  assert.ok(cat.includes('3. '))
})

test('deleteCardEntry / clearCard', () => {
  reset()
  replaceCard(['她说话前会停半秒', '她打字很快', '她讨厌被追问'], 1000)
  const id = allCardEntries()[0].id
  assert.equal(deleteCardEntry(id), true)
  assert.equal(allCardEntries().length, 2)
  assert.equal(deleteCardEntry('nope'), false)
  clearCard()
  assert.equal(allCardEntries().length, 0)
})

// 开关：只决定注不注入，不影响抽取和存盘。默认开，读不到文件也当开。

test('cardEnabled：没有开关文件时默认开', () => {
  resetCardSwitchForTest()
  assert.equal(cardEnabled(), true)
})

test('setCardEnabled：关掉后落盘，清缓存重读仍然是关', () => {
  resetCardSwitchForTest()
  assert.equal(setCardEnabled(false), false)
  resetCardSwitchForTest()
  assert.equal(cardEnabled(), false)
  resetCardSwitchForTest()
  assert.equal(setCardEnabled(true), true)
  resetCardSwitchForTest()
  assert.equal(cardEnabled(), true)
})

test('cardEnabled：开关文件坏了当开，不因为读不懂就静默关掉功能', () => {
  writeFileSync(process.env.CARD_SWITCH_FILE!, '{ 这不是 json', 'utf8')
  resetCardSwitchForTest()
  assert.equal(cardEnabled(), true)
})
