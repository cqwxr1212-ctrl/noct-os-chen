import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 关系底稿注入位置的黄金快照。
 *
 * 和 context.golden.test.ts / character.golden.test.ts 分开，是故意的：
 * 那两份是重构护栏，夹具里底稿是空的，只证明「没有底稿时不多注入一个字」。
 * 它们证明不了「有底稿时注入在哪、长什么样」—— 而位置恰恰是最容易
 * 悄悄改坏、又最难在 review 里看出来的东西。
 *
 * 底稿必须落在人称设定之后、事实之前：
 *   - 在人称设定之后，是因为它讲的是「怎么跟她说话」，得先知道怎么称呼；
 *   - 在事实之前，是因为事实是清单，清单放前面模型会照着念，
 *     底稿放前面它先定下语气，再拿事实往里填。
 * 位置错了不会报错，只会让回复慢慢变成念档案。所以这里逐字节钉死。
 *
 * 隔离手法同 context.golden.test.ts：chdir 到临时目录再动态 import，
 * 时间用 mock.timers 钉死，TZ 固定 Asia/Shanghai。
 */

process.env.TZ = 'Asia/Shanghai'
process.chdir(mkdtempSync(join(tmpdir(), 'noct-os-card-golden-')))

const NOW = new Date(2026, 10, 5, 21, 30).getTime()
const DAY_START = new Date(2026, 10, 5).getTime()
const DAY = 86_400_000

const dataDir = join(process.cwd(), 'data')
mkdirSync(dataDir, { recursive: true })

writeFileSync(
  join(dataDir, 'character.json'),
  JSON.stringify(
    {
      name: '阿澈',
      description: '二十四岁，开一家小面馆的老板，话不多但记性好。',
      personality: '表面懒散，实际上把每个人的口味都记得清清楚楚。',
      scenario: '',
      firstMes: '',
      mesExample: '嗯，老样子？\n今天下雨，带伞了没。',
      systemPrompt: '你扮演阿澈，是她交往半年的男朋友。',
      style: '句子短，爱用问句收尾，不发消息语音。',
      avatar: '',
      accent: '#8fb8c9',
      createdAt: DAY_START,
      updatedAt: DAY_START,
    },
    null,
    2,
  ),
  'utf8',
)

writeFileSync(
  join(dataDir, 'agent.json'),
  JSON.stringify(
    {
      openLoops: [],
      retired: [],
      dayPlan: null,
      planAttempts: 0,
      affection: { score: 72, mood: '心情不错', tunedAt: '2026-11-05' },
      recent: [
        { role: 'user', content: '今天面试完啦，感觉还行', createdAt: NOW - 3 * 3_600_000 },
        { role: 'assistant', content: '面完就好，出来吃点什么没', createdAt: NOW - 3 * 3_600_000 + 60_000 },
      ],
      anniversaries: [],
      togetherSince: DAY_START - 180 * DAY,
      reasonsToday: [],
      lastUserAt: NOW - 3 * 3_600_000,
      lastSeenAt: NOW - 30 * 60_000,
      lastCharAt: NOW - 3 * 3_600_000,
      lastRead: true,
      sentToday: 0,
      sentDay: '2026-11-05',
      actionsToday: 0,
      recentActionKinds: [],
      sentMessages: [],
      nextThinkAt: NOW + 30 * 60_000,
      pending: [],
      pushSubs: [],
      lastExtractedAt: NOW - DAY,
      pendingExtract: 0,
    },
    null,
    2,
  ),
  'utf8',
)

writeFileSync(
  join(dataDir, 'facts.json'),
  JSON.stringify(
    {
      facts: [
        {
          id: 'f-1',
          text: '她在找新工作，11 月初面试了一家互联网公司',
          category: 'identity',
          createdAt: NOW - 20 * DAY,
          updatedAt: NOW - 2 * DAY,
        },
      ],
    },
    null,
    2,
  ),
  'utf8',
)

// 底稿夹具：三条，时间跨度不同，其中一条印证过多次。
// 第一条 12 天前形成 → 「1 周前」；第二条 3 天前 → 「3 天前」；第三条 40 天前 → 「1 个月前」。
writeFileSync(
  join(dataDir, 'card.json'),
  JSON.stringify(
    {
      entries: [
        {
          id: 'c-1',
          text: '她说话前会停半秒，那半秒里她在挑词',
          firstLearnedAt: NOW - 12 * DAY,
          lastReinforcedAt: NOW - 2 * DAY,
          sourceCount: 1,
        },
        {
          id: 'c-2',
          text: '她生气的时候声音会变轻，不是变大',
          firstLearnedAt: NOW - 3 * DAY,
          lastReinforcedAt: NOW - DAY,
          sourceCount: 4,
        },
        {
          id: 'c-3',
          text: '有些事不用解释她也懂，别多嘴',
          firstLearnedAt: NOW - 40 * DAY,
          lastReinforcedAt: NOW - 40 * DAY,
          sourceCount: 2,
        },
      ],
      updatedAt: NOW - DAY,
    },
    null,
    2,
  ),
  'utf8',
)

const { buildSystemPrompt } = await import('./prompt.ts')

const payload = {
  character: { name: '', persona: '', style: '' },
  affection: { score: 72, mood: '心情不错' },
  messages: [{ role: 'user' as const, content: '还没吃，在等面试结果，有点紧张', createdAt: NOW - 10 * 60_000 }],
}

const SNAPSHOT = join(import.meta.dirname!, '__snapshots__', 'card.golden.txt')

test('黄金快照：有底稿时 buildSystemPrompt 的输出逐字节钉死', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })

  const output = buildSystemPrompt(payload)
  assert.ok(output.length > 1000, '提示词不应为空')

  let expected: string | null = null
  try {
    expected = readFileSync(SNAPSHOT, 'utf8')
  } catch {
    /* 首次运行，快照还不存在 */
  }

  if (process.env.GOLDEN_UPDATE || expected === null) {
    mkdirSync(join(import.meta.dirname!, '__snapshots__'), { recursive: true })
    writeFileSync(SNAPSHOT, output, 'utf8')
    return
  }

  assert.equal(output, expected, '提示词输出与黄金快照不一致；若为有意变更，GOLDEN_UPDATE=1 重新生成并 review diff')
})

test('底稿落在人称设定之后、事实之前', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })

  const output = buildSystemPrompt(payload)
  const gender = output.indexOf('人称设定')
  const card = output.indexOf('你对你们之间的一些底稿')
  const facts = output.indexOf('长期记忆')

  assert.ok(gender >= 0, '人称设定应该在提示词里')
  assert.ok(card >= 0, '底稿应该在提示词里')
  assert.ok(facts >= 0, '事实应该在提示词里')
  assert.ok(gender < card, '底稿要排在人称设定之后')
  assert.ok(card < facts, '底稿要排在事实之前')
})

test('底稿的框架话术：不主动提、不当话题', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })

  const output = buildSystemPrompt(payload)
  assert.ok(output.includes('不要主动提起'))
  assert.ok(output.includes('也不要拿它当话题'))
})

test('底稿的相对时间与印证次数按当前时钟渲染', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })

  const output = buildSystemPrompt(payload)
  assert.ok(output.includes('她说话前会停半秒，那半秒里她在挑词（1 周前）'))
  assert.ok(output.includes('她生气的时候声音会变轻，不是变大（3 天前，印证过 4 次）'))
  assert.ok(output.includes('有些事不用解释她也懂，别多嘴（1 个月前，印证过 2 次）'))
})

test('底稿为空时整块不出现', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })

  writeFileSync(join(dataDir, 'card.json'), JSON.stringify({ entries: [], updatedAt: NOW }), 'utf8')
  const { clearCard } = await import('./plates.ts')
  clearCard()

  const output = buildSystemPrompt(payload)
  assert.ok(!output.includes('你对你们之间的一些底稿'))
  assert.ok(!output.includes('不要主动提起'))
})
