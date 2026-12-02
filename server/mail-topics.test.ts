import test from 'node:test'
import assert from 'node:assert/strict'
import { collectTopics, decideMail, freshnessLabel, renderTopics, nextMailAt, MAX_TOPICS } from './mail-topics.ts'
import type { GateInput, ScheduleInput, TopicEvent } from './mail-topics.ts'

// 只测纯逻辑：素材挑选、去重、以及「到点了写不写」。落盘和 LLM 调用留给端到端验证。

const DAY = 86_400_000
const NOW = new Date(2025, 3, 20, 22, 30).getTime()

function ev(kind: string, payload: Record<string, unknown>, at: number): TopicEvent {
  return { at, kind, payload }
}

function gate(over: Partial<GateInput> = {}): GateInput {
  return {
    now: NOW,
    lastMailAt: NOW - 100 * 3_600_000,
    lastChatAt: NOW - 200 * 3_600_000,
    lastUserAt: NOW - 200 * 3_600_000,
    availability: 'free',
    minHours: 72,
    maxHours: 120,
    ...over,
  }
}

test('素材：下棋的结果进清单，胜负都算', () => {
  const plan = collectTopics({
    now: NOW,
    events: [ev('game.end', { game: 'gomoku', result: 'lose' }, NOW - 2 * DAY)],
  })
  assert.equal(plan.candidates.length, 1)
  assert.match(plan.candidates[0].text, /五子棋/)
  assert.match(plan.candidates[0].text, /你输了/)
})

test('素材：AU 故事带回合数，不带胜负', () => {
  const plan = collectTopics({
    now: NOW,
    events: [ev('game.end', { game: 'roleplay', result: 'draw', rounds: 6 }, NOW - DAY)],
  })
  assert.equal(plan.candidates.length, 1)
  assert.match(plan.candidates[0].text, /AU 故事/)
  assert.match(plan.candidates[0].text, /6 回合/)
  assert.doesNotMatch(plan.candidates[0].text, /平局/)
})

test('素材：打完的局不再说「正在下」', () => {
  const plan = collectTopics({
    now: NOW,
    events: [
      ev('game.start', { game: 'ludo' }, NOW - 3 * DAY),
      ev('game.end', { game: 'ludo', result: 'win' }, NOW - 3 * DAY + 3_600_000),
    ],
  })
  assert.equal(plan.candidates.length, 1)
  assert.doesNotMatch(plan.candidates[0].text, /正下着/)
})

test('素材：没打完的局保留「正在下」', () => {
  const plan = collectTopics({
    now: NOW,
    events: [ev('game.start', { game: 'gomoku' }, NOW - DAY)],
  })
  assert.equal(plan.candidates.length, 1)
  assert.match(plan.candidates[0].text, /正下着五子棋/)
})

test('素材：只取新鲜期内的，太久以前的旧事不提', () => {
  const plan = collectTopics({
    now: NOW,
    events: [
      ev('game.end', { game: 'gomoku', result: 'win' }, NOW - 30 * DAY),
      ev('game.end', { game: 'quiz', result: 'win' }, NOW - 2 * DAY),
    ],
  })
  assert.equal(plan.candidates.length, 1)
  assert.match(plan.candidates[0].text, /问答游戏/)
})

test('素材：未来的事件（开发时改过系统时间）不当素材', () => {
  const plan = collectTopics({
    now: NOW,
    events: [ev('game.end', { game: 'gomoku', result: 'win' }, NOW + 400 * DAY)],
  })
  assert.deepEqual(plan.candidates, [])
})

test('素材：备忘、日程、照片各算一条，loop_close 不算', () => {
  const plan = collectTopics({
    now: NOW,
    events: [
      ev('action.memo_write', { body: '周五之前把方案发出去' }, NOW - DAY),
      ev('action.calendar_add', { title: '体检' }, NOW - DAY),
      ev('action.photo', { caption: '窗外的雨' }, NOW - DAY),
      ev('action.loop_close', { match: '体检' }, NOW - DAY),
      ev('action.recall', { id: 'x' }, NOW - DAY),
    ],
  })
  assert.equal(plan.candidates.length, MAX_TOPICS)
  assert.ok(!plan.candidates.some((c) => c.kind === 'action.loop_close'))
})

test('素材：最多三条，最新的排最前', () => {
  const plan = collectTopics({
    now: NOW,
    events: [
      ev('game.end', { game: 'gomoku', result: 'win' }, NOW - 5 * DAY),
      ev('action.memo_write', { body: '买猫粮' }, NOW - 4 * DAY),
      ev('game.end', { game: 'ludo', result: 'lose' }, NOW - 3 * DAY),
      ev('game.end', { game: 'quiz', result: 'win' }, NOW - DAY),
    ],
  })
  assert.equal(plan.candidates.length, MAX_TOPICS)
  assert.match(plan.candidates[0].text, /问答游戏/)
  assert.match(plan.candidates[1].text, /飞行棋/)
  assert.match(plan.candidates[2].text, /买猫粮/)
})

test('素材：最近信里写过的说法不再当素材', () => {
  const plan = collectTopics({
    now: NOW,
    events: [
      ev('game.end', { game: 'gomoku', result: 'lose' }, NOW - 2 * DAY),
      ev('game.end', { game: 'ludo', result: 'win' }, NOW - DAY),
    ],
    recentMailText: ['那盘棋我输了\n五子棋你赢了，其实我故意让你一子的，别得意。'],
  })
  assert.equal(plan.candidates.length, 1)
  assert.match(plan.candidates[0].text, /飞行棋/)
  assert.ok(plan.filtered.some((f) => f.startsWith('写过：')))
})

test('素材：聊天里已经说过的不再当素材', () => {
  const plan = collectTopics({
    now: NOW,
    events: [ev('action.memo_write', { body: '周五之前把方案发出去' }, NOW - DAY)],
    recentChat: ['她：周五之前把方案发出去，别忘了\n他：知道啦'],
  })
  assert.deepEqual(plan.candidates, [])
  assert.ok(plan.filtered.some((f) => f.startsWith('聊过：')))
})

test('素材：聊天里只提过「棋」这个字，不算提过这局棋', () => {
  const plan = collectTopics({
    now: NOW,
    events: [ev('game.end', { game: 'gomoku', result: 'lose' }, NOW - DAY)],
    recentChat: ['她：我不想下棋了，困了'],
  })
  assert.equal(plan.candidates.length, 1)
})

test('素材：日记/梦境事件进清单，解锁时刻在明天也算今天的素材', () => {
  const plan = collectTopics({
    now: NOW,
    events: [
      ev('journal.dream', { title: '会飞的阳台', day: '2025-04-20' }, NOW + 9 * 3_600_000),
      ev('journal.diary', { title: '深夜的厨房', day: '2025-04-19' }, NOW - 20 * 3_600_000),
    ],
  })
  assert.equal(plan.candidates.length, 2)
  assert.equal(plan.candidates[0].kind, 'journal')
  assert.match(plan.candidates[0].text, /你昨晚做了个梦：会飞的阳台/)
  assert.match(plan.candidates[1].text, /你写了篇日记：深夜的厨房/)
})

test('素材：解锁时刻超过一天的日记还没到她能知道的时候，不进清单', () => {
  const plan = collectTopics({
    now: NOW,
    events: [ev('journal.diary', { title: '后天的日记' }, NOW + 2 * DAY)],
  })
  assert.equal(plan.candidates.length, 0)
})

test('素材：extras 是背景，事件够三条时挤不进来', () => {
  const plan = collectTopics({
    now: NOW,
    events: [
      ev('game.end', { game: 'gomoku', result: 'win' }, NOW - 3 * DAY),
      ev('game.end', { game: 'ludo', result: 'win' }, NOW - 2 * DAY),
      ev('game.end', { game: 'quiz', result: 'win' }, NOW - DAY),
    ],
    extras: ['你们共读的书看到第三章了'],
  })
  assert.equal(plan.candidates.length, MAX_TOPICS)
  assert.ok(!plan.candidates.some((c) => c.kind === 'extra'))
})

test('素材：事件一条都没有时，extras 顶上', () => {
  const plan = collectTopics({
    now: NOW,
    events: [],
    extras: ['你们共读的书看到第三章了'],
  })
  assert.equal(plan.candidates.length, 1)
  assert.equal(plan.candidates[0].kind, 'extra')
})

test('渲染：有素材才出清单，没素材是空串', () => {
  const empty = collectTopics({ now: NOW, events: [] })
  assert.equal(renderTopics(empty, NOW), '')
  const plan = collectTopics({ now: NOW, events: [ev('game.end', { game: 'gomoku', result: 'win' }, NOW - DAY)] })
  const text = renderTopics(plan, NOW)
  assert.match(text, /昨天：.*五子棋/)
  assert.match(text, /只准写这些/)
})

test('新鲜度：今天 / 昨天 / 前天 / N 天前', () => {
  assert.equal(freshnessLabel(NOW, NOW), '今天')
  assert.equal(freshnessLabel(NOW - DAY, NOW), '昨天')
  assert.equal(freshnessLabel(NOW - 2 * DAY, NOW), '前天')
  assert.equal(freshnessLabel(NOW - 5 * DAY, NOW), '5 天前')
})

test('闸门：没到最短间隔就不写', () => {
  const d = decideMail(gate({ lastMailAt: NOW - 10 * 3_600_000 }))
  assert.equal(d.write, false)
})

test('闸门：他在睡觉就不写', () => {
  const d = decideMail(gate({ availability: 'sleeping' }))
  assert.equal(d.write, false)
  assert.match(d.reason, /睡觉/)
})

test('闸门：刚聊过天就不写（信不该插话）', () => {
  const d = decideMail(gate({ lastChatAt: NOW - 5 * 3_600_000, lastUserAt: NOW - 5 * 3_600_000 }))
  assert.equal(d.write, false)
  assert.match(d.reason, /刚聊过/)
})

test('闸门：安静够了才写，且不算超时', () => {
  const d = decideMail(gate({ lastChatAt: NOW - 90 * 3_600_000, lastUserAt: NOW - 90 * 3_600_000 }))
  assert.equal(d.write, true)
  if (d.write) assert.equal(d.overdue, false)
})

test('闸门：拖过最长间隔，聊天再热也写（兜底）', () => {
  const d = decideMail(
    gate({ lastMailAt: NOW - 130 * 3_600_000, lastChatAt: NOW - 3_600_000, lastUserAt: NOW - 3_600_000 }),
  )
  assert.equal(d.write, true)
  if (d.write) assert.equal(d.overdue, true)
})

test('闸门：第一封信不受「距上一封」限制', () => {
  const d = decideMail(gate({ lastMailAt: 0, lastChatAt: NOW - 90 * 3_600_000, lastUserAt: NOW - 90 * 3_600_000 }))
  assert.equal(d.write, true)
})

test('闸门：她很久没来，即使聊过天也写', () => {
  const d = decideMail(gate({ lastChatAt: NOW - 80 * 3_600_000, lastUserAt: NOW - 100 * 3_600_000 }))
  assert.equal(d.write, true)
})

// —— 排期：nextMailAt 必须和 decideMail 的时间条件对得上 ——

const H = 3_600_000

function sched(over: Partial<ScheduleInput> = {}): ScheduleInput {
  return { ...gate(), ...over }
}

/** 排出来的时间点上（假设那时人已醒），闸门应该放行 */
function opensAt(input: ScheduleInput) {
  const t = nextMailAt(input)
  assert.ok(t >= input.now, '排期不能排在现在之前')
  const d = decideMail({ ...input, now: t, availability: 'free' })
  assert.equal(d.write, true, `排到 ${new Date(t).toISOString()} 仍被挡：${d.reason}`)
  return t
}

test('排期：第一封时间上随时可写', () => {
  assert.equal(nextMailAt(sched({ lastMailAt: 0 })), NOW)
})

test('排期：距上一封没满，排到满的那一刻（含一分钟余量）', () => {
  // 线上事故场景：nextAt 到点时距上一封才 71.8h（minHours=72），必被挡
  const t = nextMailAt(sched({ lastMailAt: NOW - 71.8 * H }))
  assert.ok(t > NOW, '不能排在现在，否则到点又被挡')
  assert.ok(t - NOW < 30 * 60_000, '也不该多等半小时以上')
  opensAt(sched({ lastMailAt: NOW - 71.8 * H }))
})

test('排期：默认场景（邮件闸门早已满）现在就排得出去', () => {
  assert.equal(nextMailAt(sched()), NOW)
  opensAt(sched())
})

test('排期：刚聊过天，排到聊天凉下来或超时兜底（取早的）', () => {
  const t = opensAt(sched({ lastChatAt: NOW - 10 * H, lastUserAt: NOW - 10 * H }))
  // 聊天凉下来要 NOW+62h，超时兜底在 NOW+20h —— 该取兜底
  assert.equal(t, NOW + 20 * H + 60_000)
})

test('排期：她常来，排到她真的一阵没来', () => {
  const t = opensAt(sched({ lastMailAt: NOW - 60 * H, lastChatAt: NOW - 100 * H, lastUserAt: NOW - 10 * H }))
  // 邮件满（NOW+12h）、聊天满（NOW-28h）都过了，卡在 lastUserAt+48h
  assert.equal(t, NOW + 38 * H + 60_000)
})

test('排期：睡觉时至少排到醒来', () => {
  const wake = NOW + 3 * H
  assert.equal(nextMailAt(sched({ availability: 'sleeping', busyUntil: wake })), wake)
  // 没有排班信息也要往后推，不能排在现在
  assert.ok(nextMailAt(sched({ availability: 'sleeping', busyUntil: null })) > NOW)
})

test('排期：忙的时候不写信，排到忙完', () => {
  assert.equal(nextMailAt(sched({ availability: 'busy', busyUntil: NOW + 5 * H })), NOW + 5 * H)
  // 没有忙完的时间也要往后推，不能排在现在
  assert.ok(nextMailAt(sched({ availability: 'busy', busyUntil: null })) > NOW)
})
