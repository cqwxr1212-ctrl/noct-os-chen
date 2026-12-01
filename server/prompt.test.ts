import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildSystemPrompt, cleanReply, parseExtraction } from './prompt.ts'

// 只测抽取输出的解析：三段标记的边界切分和 SHARED 段的容错。

test('三段齐全：OPS / EVENTS / SHARED 各归各段', () => {
  const raw = [
    '<<<OPS>>>',
    'A|pref|喜欢吃桂花糕',
    '<<<EVENTS>>>',
    '- 她说明天面试|24|1',
    '<<<SHARED>>>',
    'S|story|4|一起演完了AU《雨夜出租车》',
  ].join('\n')
  const { ops, loops, shared } = parseExtraction(raw)
  assert.equal(ops.length, 1)
  assert.equal(ops[0].text, '喜欢吃桂花糕')
  assert.equal(loops.length, 1)
  assert.equal(loops[0].text, '她说明天面试')
  assert.equal(shared.length, 1)
  assert.equal(shared[0].kind, 'story')
  assert.equal(shared[0].weight, 4)
  assert.ok(shared[0].text.includes('雨夜出租车'))
})

test('SHARED 行容错：坏类型、坏权重、缺列都跳过', () => {
  const raw = [
    '<<<OPS>>>',
    '<<<SHARED>>>',
    'S|story|4|正常的一条',
    'S|nonsense|3|类型不对',
    'S|game|abc|权重不对',
    'S|game|3|',
    'X|game|3|前缀不对',
    'S|game|9|权重越界要夹住',
    'S|Game|1|大小写不敏感、下限夹住',
  ].join('\n')
  const { shared } = parseExtraction(raw)
  assert.deepEqual(
    shared.map((s) => [s.kind, s.weight]),
    [
      ['story', 4],
      ['game', 5],
      ['game', 1],
    ],
  )
})

test('缺 EVENTS 段：SHARED 仍然解析', () => {
  const raw = '<<<OPS>>>\nA|pref|爱喝美式\n<<<SHARED>>>\nS|reading|3|一起读了《小森林》'
  const { ops, loops, shared } = parseExtraction(raw)
  assert.equal(ops.length, 1)
  assert.equal(loops.length, 0)
  assert.equal(shared.length, 1)
  assert.equal(shared[0].kind, 'reading')
})

test('没有 SHARED 标记：shared 为空，EVENTS 吃到结尾', () => {
  const raw = '<<<OPS>>>\n<<<EVENTS>>>\n- 她周五搬家|72'
  const { loops, shared } = parseExtraction(raw)
  assert.equal(loops.length, 1)
  assert.equal(shared.length, 0)
})

test('SHARED 最多收 4 条', () => {
  const lines = Array.from({ length: 6 }, (_, i) => `S|journal|2|第${i}条`)
  const { shared } = parseExtraction(['<<<SHARED>>>', ...lines].join('\n'))
  assert.equal(shared.length, 4)
})

// cleanReply：模型会把历史消息的 [时间戳] 前缀抄进自己的回复，出口处要剥干净。
// 他连发几条时戳落在每一段的段首，只剥整条开头会漏掉第二段往后的。

test('cleanReply：剥掉整条开头的时间戳', () => {
  assert.equal(cleanReply('[23:29] 我这儿盯着。'), '我这儿盯着。')
})

test('cleanReply：剥掉每一段段首的时间戳', () => {
  const raw = '二也收着了。\n[23:29] 我这儿盯着，手机一亮就知道是你。'
  assert.equal(cleanReply(raw), '二也收着了。\n我这儿盯着，手机一亮就知道是你。')
})

test('cleanReply：日期 / 昨天 / 中文冒号形式的时间戳都剥', () => {
  assert.equal(cleanReply('[10月25日 08:30] 早。'), '早。')
  assert.equal(cleanReply('[昨天 08:30] 早。'), '早。')
  assert.equal(cleanReply('[23：29] 早。'), '早。')
})

test('cleanReply：正文里的方括号不动', () => {
  assert.equal(cleanReply('他说[别等了]就走了。'), '他说[别等了]就走了。')
})

// 刚醒提示：睡着时收到的消息，醒来才回。没有这块，模型会把半夜的话当成正在聊。

const basePayload = {
  character: { name: '沈亦', persona: '话不多，习惯先听。', style: '短句' },
  messages: [{ role: 'user' as const, content: '睡了吗', createdAt: Date.now() }],
}

test('buildSystemPrompt：没带 wokeAt 时不出现刚醒提示', () => {
  const prompt = buildSystemPrompt(basePayload)
  assert.ok(!prompt.includes('刚醒（这一轮适用）'))
})

test('buildSystemPrompt：带 wokeAt 时注入刚醒提示，并标出她发消息的时刻', () => {
  const wokeAt = Date.now() - 60_000
  const prompt = buildSystemPrompt({ ...basePayload, wokeAt })
  assert.ok(prompt.includes('刚醒（这一轮适用）'))
  assert.ok(prompt.includes('你是刚醒过来才看到'))
  assert.ok(prompt.includes('别装作一直在线'))
})

// CARD 段：关系底稿。模型输出的是「整张新列表」，解析只管把行洗干净。

test('CARD 段：编号、项目符号、空行都剥掉', () => {
  const raw = [
    '<<<OPS>>>',
    '<<<CARD>>>',
    '1. 她说话前会停半秒',
    '- 她生气的时候声音会变轻',
    '• 有些事不用解释她也懂',
    '2、她不喜欢被追问',
    '',
    '   ',
  ].join('\n')
  const { card } = parseExtraction(raw)
  assert.deepEqual(card, [
    '她说话前会停半秒',
    '她生气的时候声音会变轻',
    '有些事不用解释她也懂',
    '她不喜欢被追问',
  ])
})

test('CARD 段：没有标记时为空，且不影响 OPS / SHARED', () => {
  const raw = ['<<<OPS>>>', 'A|pref|爱喝美式', '<<<SHARED>>>', 'S|story|4|一起演完了AU'].join('\n')
  const { ops, shared, card } = parseExtraction(raw)
  assert.equal(ops.length, 1)
  assert.equal(shared.length, 1)
  assert.deepEqual(card, [])
})

test('CARD 段：最多收 10 条', () => {
  const lines = Array.from({ length: 14 }, (_, i) => `第${i}条印象`)
  const { card } = parseExtraction(['<<<CARD>>>', ...lines].join('\n'))
  assert.equal(card.length, 10)
  assert.equal(card[0], '第0条印象')
})

// 模型不保证按 OPS→EVENTS→SHARED→CARD 的顺序输出。顺序一乱，
// 按固定顺序算的边界就会把下一段的内容吞进来。
test('CARD 段排在 SHARED 前面：两边都不串味', () => {
  const raw = [
    '<<<OPS>>>',
    'A|pref|爱喝美式',
    '<<<CARD>>>',
    '她说话前会停半秒',
    'S|story|4|这条长得像共同记忆，但它是底稿',
    '<<<SHARED>>>',
    'S|story|4|一起演完了AU《雨夜出租车》',
  ].join('\n')
  const { ops, shared, card } = parseExtraction(raw)
  assert.equal(ops.length, 1)
  assert.deepEqual(card, ['她说话前会停半秒', 'S|story|4|这条长得像共同记忆，但它是底稿'])
  assert.deepEqual(shared.map((s) => s.text), ['一起演完了AU《雨夜出租车》'])
})

test('CARD 段排在 EVENTS 前面：EVENTS 不吞底稿', () => {
  const raw = [
    '<<<CARD>>>',
    '她说话前会停半秒',
    '<<<EVENTS>>>',
    '- 她周五搬家|72',
  ].join('\n')
  const { loops, card } = parseExtraction(raw)
  assert.deepEqual(card, ['她说话前会停半秒'])
  assert.equal(loops.length, 1)
  assert.equal(loops[0].text, '她周五搬家')
})

test('CARD 段在最后：吃到结尾，不吞前面的 SHARED', () => {
  const raw = [
    '<<<SHARED>>>',
    'S|game|3|一起下完了那盘棋',
    '<<<CARD>>>',
    '她赢了会装作没赢',
  ].join('\n')
  const { shared, card } = parseExtraction(raw)
  assert.equal(shared.length, 1)
  assert.deepEqual(card, ['她赢了会装作没赢'])
})
