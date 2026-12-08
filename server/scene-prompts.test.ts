import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 对局吐槽 / AU 角色扮演 / 共读批注这三个场景，以前各自手写 persona + style，
 * 绕开了统一装配器：模型在陪她下棋、演 AU、写批注的时候，其实不知道你们之间的底稿，
 * 也不知道她最近在忙什么。这里钉住「它们现在真的走 character 场景」这件事。
 *
 * 隔离手法同 context.golden.test.ts：先 chdir 到临时目录再动态 import。
 */

process.env.TZ = 'Asia/Shanghai'
process.chdir(mkdtempSync(join(tmpdir(), 'noct-os-scene-')))

const dataDir = join(process.cwd(), 'data')
mkdirSync(dataDir, { recursive: true })

const NOW = new Date(2026, 10, 5, 21, 30).getTime()

writeFileSync(
  join(dataDir, 'character.json'),
  JSON.stringify({
    name: '阿澈',
    description: '',
    personality: '',
    scenario: '',
    firstMes: '',
    mesExample: '',
    systemPrompt: '你扮演阿澈，是她交往半年的男朋友。',
    style: '句子短，爱用问句收尾。',
    avatar: '',
    accent: '#8fb8c9',
    createdAt: NOW,
    updatedAt: NOW,
  }),
  'utf8',
)

writeFileSync(
  join(dataDir, 'facts.json'),
  JSON.stringify({
    facts: [
      {
        id: 'f-1',
        text: '养了一只橘猫，叫芝麻',
        category: 'person',
        createdAt: NOW - 90 * 86_400_000,
        updatedAt: NOW - 30 * 86_400_000,
      },
    ],
  }),
  'utf8',
)

writeFileSync(
  join(dataDir, 'card.json'),
  JSON.stringify({
    entries: [
      { id: 'c-1', text: '她怕输，输了会假装不在意', firstLearnedAt: NOW, lastReinforcedAt: NOW, sourceCount: 1 },
      { id: 'c-2', text: '她喜欢在深夜聊天', firstLearnedAt: NOW, lastReinforcedAt: NOW, sourceCount: 1 },
      { id: 'c-3', text: '她讨厌被催', firstLearnedAt: NOW, lastReinforcedAt: NOW, sourceCount: 1 },
    ],
    updatedAt: NOW,
  }),
  'utf8',
)

const { buildSystemPrompt: buildGamePrompt } = await import('./game-chat.ts')
const { setCardEnabled } = await import('./plates.ts')

const character = { name: '阿澈', persona: '你扮演阿澈，是她交往半年的男朋友。', style: '句子短，爱用问句收尾。' }

test('对局吐槽走 character 场景：带上人设、性别约定、底稿和事实', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  setCardEnabled(true)

  const prompt = await buildGamePrompt(character, 'gomoku')

  assert.ok(prompt.includes('你扮演阿澈'), '缺少人设')
  assert.ok(prompt.includes('句子短'), '缺少文风')
  assert.ok(prompt.includes('人称设定'), '缺少性别约定')
  assert.ok(prompt.includes('她怕输'), '缺少关系底稿')
  assert.ok(prompt.includes('芝麻'), '缺少长期记忆')
  assert.ok(prompt.includes('你正在陪她玩五子棋'), '缺少对局规则')
})

test('底稿开关关掉时，对局吐槽的提示词里不出现底稿', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  setCardEnabled(false)

  const prompt = await buildGamePrompt(character, 'ludo')

  assert.ok(!prompt.includes('她怕输'), '开关关掉后不该出现底稿')
  assert.ok(prompt.includes('你正在陪她玩飞行棋'), '对局规则仍应在')
})
