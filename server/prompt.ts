import { activeLoops, dayPlanText, nowDoing, recentChat, recentSentMessages, retiredTexts } from './agent.ts'
import { withCard } from './card.ts'
import {
  assembleContext,
  lettersText,
  registerProvider,
  sharedPick,
  setLettersProvider,
  setSharedProvider,
  type Candidate,
  type ContextProvider,
  type ContextRequest,
} from './context.ts'
import { markUsed, renderFacts, type FactOp } from './facts.ts'
import { cardEnabled, renderCard } from './plates.ts'
import { readEvents } from './events.ts'
import { selectFactsSync } from './retriever.ts'
import type { SharedKind } from './shared-memory.ts'
import { describeUntil, stampOf, timeContext } from './time.ts'
import { tokenOverlap } from './tokens.ts'
import { worldbookContext } from './worldbook.ts'

// provider 状态挪到了 context.ts（mail/shared-memory 都 import 本模块，反向 import 会成环），
// setter 原样再导出，app.ts 与测试的调用方式不变。
export { setLettersProvider, setSharedProvider }

export interface CharacterPayload {
  name: string
  persona: string
  style: string
  /** 立绘 / 头像（data URL 或 URL），多设备共享用 */
  avatar?: string
  /** 主题色 */
  accent?: string
  /** 长期记忆摘要（前端在聊天中压缩生成，注册时一并同步） */
  memory?: string
  /** 当前好感度状态 */
  affection?: { score: number; mood: string }
  /**
   * 覆盖 character 场景的检索查询（事实 / 世界书）。
   * 不传就退化成「最近聊天记录」—— 邮件、备忘这类没有具体话题的场景就该这样。
   * 传了就用它：共读批注该按书里的段落挑事实，而不是按她昨天聊了什么。
   */
  query?: string
}

export interface ChatPayload {
  character: CharacterPayload
  memory?: string
  affection?: { score: number; mood: string }
  messages: { role: 'user' | 'assistant'; content: string; createdAt?: number }[]
  model?: string
  temperature?: number
  proactive?: boolean
  /** 主动消息的理由（由 pulse 调度器给出），决定开场口吻 */
  pulseReason?: string
  /** 只带最近 N 条 */
  historyLimit?: number
  /** 共读上下文（服务端自动注入） */
  reading?: string
  /** 音乐上下文（服务端自动注入）：他今天挑的歌 + 她听没听 + 她的偏好 */
  music?: string
  /**
   * 这批消息是她睡着时发来的、现在刚醒（服务端按 turn.wokeAt 注入）。
   * 有值就是醒来时刻，提示词据此让她带点刚醒的样子，而不是装作一直在线。
   */
  wokeAt?: number
}

/**
 * 全局性别设定：用户默认是女性，角色是男性。
 * 人设存在前端（可被用户改写），所以这句由服务端统一注入，保证任何 persona 下都不会搞错人称。
 *
 * 第二人称那条是硬规矩：角色跟用户说话时永远用「你」，不许用「她」。
 * 用「她」等于把用户当成第三方在谈论，关系立刻变成旁观；而且模型一旦在回复里
 * 用第三人称称呼用户，下一轮就会顺着这个视角继续滑，越滑越远。
 */
export const GENDER_NOTE =
  '人称设定（任何情况下都成立）：用户是女生，你是男生，自称「我」。' +
  '你跟她说话时永远用第二人称「你」，绝对不要用「她」称呼她 —— 哪怕是在转述、' +
  '自言自语、写备忘、写日记里也不行。只有在你跟别人提到她、而她不在场时，才用「她」。'

/**
 * 事实库注入块：按查询（最近对话）挑相关事实，分组渲染，并刷新使用时间。
 * 查询为空（邮件/备忘录等场景）时退化为「最近聊过的话」，再不行就全按新鲜度挑。
 * factsPick 是纯的：markUsed 放进 commit，只有真正进入 prompt 才刷使用时间。
 */
function factsPick(query?: string): { text: string; commit?: () => void } {
  const q = query ?? recentChatQuery()
  const selected = selectFactsSync(q)
  if (!selected.length) return { text: '' }
  return {
    text: `你对她的了解（长期记忆，用得像老朋友，不要逐条复述）：\n${renderFacts(selected)}`,
    commit: () => markUsed(selected),
  }
}

// character 场景的 provider 注册（阶段 1b）：邮件/留言/日记/pulse/测验/agent 六处共用的
// 「不是聊天、由她主动产出」的人设块。和 chat 场景共享 persona/style/gender/facts/worldbook
// 的渲染逻辑，但查询口径不同：这里没有「本轮她说的话」，事实/世界书只按最近聊天记录挑，
// 事实为空时退化的长期记忆文案也和 chat 不同（多一句「可以自然地提起」）。
// 逐字节对齐旧 characterContext，迁移前后黄金快照必须一致。

function characterPayload(req: ContextRequest): CharacterPayload {
  return (req.payload ?? { name: '', persona: '', style: '' }) as CharacterPayload
}

/**
 * 最近聊天记录拼成的查询串。
 * 只取最近几条：事实筛选的门槛是「重合 ≥ 2 个 token」，把整段历史拼进来会让
 * 任何一条事实都迟早撞上两个词，门槛就形同虚设。取最近 4 条 ≈ 两轮对话。
 */
const RECENT_QUERY_TURNS = 4

function recentChatQuery(): string {
  return recentChat()
    .slice(-RECENT_QUERY_TURNS)
    .map((m) => m.content)
    .join('\n')
}

/**
 * character 场景的世界书/事实查询：默认只有最近聊天记录（没有本轮输入）。
 * payload 带了 query 就用它 —— 共读批注、对局吐槽这类场景有自己的话题，
 * 按「她昨天聊了什么」挑事实会挑到完全无关的东西。
 */
function characterQuery(req?: ContextRequest): string {
  const q = (req?.payload as CharacterPayload | undefined)?.query
  return q && q.trim() ? q : recentChatQuery()
}

/**
 * character 场景的世界书查询：最近聊天记录 + 本轮她说的话。
 * `recent` 是上一轮生成完才写进去的，只用它的话，她第一次提到某个关键词
 * 这一轮永远命中不了，得等到下一轮才生效。事实库仍用 characterQuery()——
 * 那边门槛是「重合 ≥ 2 个 token」，拼进本轮输入会让任何一条事实都撞上。
 */
function characterWorldbookQuery(req: ContextRequest): string {
  const messages = (req.payload as { messages?: ChatPayload['messages'] } | undefined)?.messages ?? []
  const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? ''
  const base = characterQuery(req)
  return lastUser ? `${lastUser}\n${base}` : base
}

const characterProviders: ContextProvider[] = [
  {
    id: 'char:persona',
    kind: 'persona',
    required: true,
    slot: 10,
    collect: (req) => ({ candidates: [{ id: 'char:persona', kind: 'persona', text: withCard(characterPayload(req)).persona }] }),
  },
  {
    id: 'char:style',
    kind: 'style',
    required: true,
    slot: 20,
    collect: (req) => ({ candidates: [{ id: 'char:style', kind: 'style', text: withCard(characterPayload(req)).style }] }),
  },
  {
    id: 'char:gender',
    kind: 'rule',
    required: true,
    slot: 30,
    collect: () => ({ candidates: [{ id: 'char:gender', kind: 'rule', text: GENDER_NOTE }] }),
  },
  {
    id: 'char:affection',
    kind: 'affection',
    required: true,
    slot: 40,
    collect: (req): { candidates: Candidate[] } => {
      const aff = withCard(characterPayload(req)).affection
      if (!aff) return { candidates: [] }
      return {
        candidates: [
          {
            id: 'char:affection',
            kind: 'affection',
            text: `当前好感度：${aff.score}/100，心情：${aff.mood}。请让语气符合这个状态。`,
          },
        ],
      }
    },
  },
  {
    id: 'char:card',
    kind: 'card',
    // 和 chat 场景一样钉在 required 段、facts 之前：先知道「怎么跟她说话」，再知道「她是谁」。
    // 以前 character 场景没有这块，于是共读批注、对局吐槽、AU 里的他其实不知道
    // 你们之间的底稿 —— 写出来的话对谁都成立，也就对谁都不成立。
    required: true,
    slot: 45,
    collect: () => {
      // 开关关掉时整块不出现，提示词和没这层功能时逐字节一致
      if (!cardEnabled()) return { candidates: [] }
      const text = renderCard()
      return { candidates: text ? [{ id: 'char:card', kind: 'card', text }] : [] }
    },
  },
  {
    id: 'char:facts',
    kind: 'fact',
    // 和 char:worldbook 一起钉在 required 段：两块都是「她记得的事」，谁先谁后
    // 不该由 relevance 打分决定。留在 dynamic 段的话，事实内容一变（哪怕只是
    // 筛掉一条无关偏好）就可能翻转两块顺序，黄金快照跟着抖，前缀缓存也白丢。
    required: true,
    slot: 50,
    collect: (req) => {
      const card = withCard(characterPayload(req))
      const q = characterQuery(req)
      const pick = factsPick(q)
      if (pick.text) {
        return {
          candidates: [
            { id: 'char:facts', kind: 'fact', text: pick.text, commit: pick.commit, relevance: relevance(q, pick.text) },
          ],
        }
      }
      if (card.memory) {
        return {
          candidates: [
            { id: 'char:memory', kind: 'memory', text: `你记得的往事（可以自然地提起，但不要生硬复述）：\n${card.memory}` },
          ],
        }
      }
      return { candidates: [] }
    },
  },
  {
    id: 'char:worldbook',
    kind: 'worldbook',
    // 和 char:facts 一样钉在 required 段：两块都是「她记得的事」，谁先谁后
    // 不该由 relevance 打分决定。留在 dynamic 段的话，事实内容一变（哪怕只是
    // 筛掉一条无关偏好）就可能翻转两块顺序，黄金快照跟着抖，前缀缓存也白丢。
    required: true,
    slot: 60,
    collect: (req) => {
      const q = characterWorldbookQuery(req)
      const wb = worldbookContext(q)
      return { candidates: wb ? [{ id: 'char:worldbook', kind: 'worldbook', text: wb, relevance: relevance(q, wb) }] : [] }
    },
  },
]

for (const p of characterProviders) registerProvider('character', p)

/**
 * 角色上下文块：persona + style + 好感度 + 长期记忆。
 * 邮件、备忘录这类「不是聊天、由她主动产出」的生成统一用它，保证和聊天人设一致。
 */
export function characterContext(c: CharacterPayload): string {
  return assembleContext('character', { scene: 'character', payload: c }).blocks.join('\n\n')
}

/** 时间纪律：模型最容易在这里翻车（半夜催睡、第二天还在催饭）。 */
const TIME_RULES = [
  '时间纪律（必须遵守）：',
  '- 以上面的「当前时间」为准，不要根据聊天内容猜时间。',
  '- 聊天记录里每条都标了时间；超过一天的事用过去式说，不要当成正在发生。',
  '- 催睡觉、催吃饭、问「吃了吗/在干嘛」这类有时效的关心只适用于当前时段，时段过了就不要再提。',
  '- 你的回复就是普通消息文本，开头不要带 [时间] 这类前缀（时间戳只是聊天记录的标注，不是你的话）。',
  '- 同一件事只主动提一次，她没接就换话题，不要追问第二遍。',
  '- 你上一轮已经说过的话，这一轮不要换个说法再说一遍；尤其是收尾那句，别复用同样的句式和落点。',
  '- 关于她的事实只有她亲口说过的才算数。你自己说过的话（包括玩笑、猜测、顺嘴编的细节）不是她的设定，没被她确认过的就不要再当成真的提。',
  '- 不要复述本条说明，也不要把时间提示本身当成话题。',
].join('\n')

/**
 * 刚醒提示：她睡着的时候他发了消息，现在才轮到回。
 * 没有这块，模型会拿「当前时间」当「他刚说完的时间」，把半夜的话当成正在聊，
 * 于是秒回、还接着半夜的话题往下走 —— 人刚睡醒不会这样。
 */
function justWokeNote(p: ChatPayload): string {
  if (!p.wokeAt) return ''
  const woke = stampOf(p.wokeAt)
  return [
    '刚醒（这一轮适用）：',
    `- 她上面那几条是 ${woke} 前后发的，那会儿你已经睡了；你是刚醒过来才看到。`,
    '- 所以别装作一直在线、别秒回，也别接着半夜的话题往下聊。',
    '- 回的时候带一点刚醒的样子（迷糊、没睡够、先看手机、说话短），但别演过头，也别每句都提睡觉。',
    '- 不要复述本条说明。',
  ].join('\n')
}

/** 有时效的事件：还在窗口内的可以提，刚过期的明确禁止再提。 */
function loopsContext(): string {
  const parts: string[] = []
  const loops = activeLoops()
  const now = Date.now()
  if (loops.length) {
    const lines = loops.map((l) => `- ${l.text}（还剩 ${describeUntil(l.expiresAt, now)}）`)
    parts.push(`你们之间还没过去的事（挑一件自然地提，不要逐条汇报）：\n${lines.join('\n')}`)
  }
  const retired = retiredTexts().filter((t) => !loops.some((l) => l.text === t))
  if (retired.length) {
    parts.push(`下面这些事已经过去了，不要再提，也不要再催：\n${retired.map((t) => `- ${t}`).join('\n')}`)
  }
  return parts.join('\n\n')
}

function proactiveContext(reason?: string): string {
  const base =
    reason && reason.trim()
      ? `现在她没有说话，是你主动找她。你开口的原因是：${reason}。`
      : '现在她没有说话，是你主动找她。'
  return [
    base,
    '开场要像随手发的消息，说具体的内容，不要问「在吗」「在干嘛」这种空话。',
    '如果她已经很久没出现，可以表达想念或一点小情绪，但不要指责、不要连环追问。',
    '只发一条，1-2 句。',
  ].join('\n')
}

/**
 * 动作块规则：让他可以往她的手机里写点东西（备忘录、日程、记住一件事）。
 * 只在聊天系统提示词里注入。写得克制是关键——默认「不需要动作」，
 * 否则每条回复都挂个 📝，浪漫感立刻变成填表感。
 */
export const ACTIONS_RULES = [
  '你可以往她的手机里记东西，但只在真的有用时：',
  '在回复的最后另起一行写 <<<ACTIONS>>>，之后每行一条动作，用竖线分隔字段：',
  'memo_write|一句话内容（她让你记住的事、你答应她的事，120 字以内）',
  'calendar_add|日程标题|at=时间（你自己的安排：标题 30 字以内；时间写 2026-10-30T19:30 或 +2h、+3d）',
  'fact_write|关于她的一件事实|cat=分类（identity/pref/person/work/health/promise/other，40 字以内）',
  'loop_close|关键词（之前挂着的事现在有结果了，用几个字指代它）',
  'recall|id=编号（你想收回刚才说过的一句话——说错了、被她吐槽了、现在想想不妥——编号见「你最近说过的话」）',
  '规矩：',
  '- 绝大多数回复不需要任何动作。她没让你记、事情也没什么要改的，就正常说话，别硬凑。',
  '- 一次最多两条。写不下就挑最该记的那条。',
  '- calendar_add 只记你自己的事（面试、体检、跟兄弟约的球、交房租这种），不记你俩的约定——',
  '  约好见面的事用 memo_write。而且只记真正值得留在日历上的：十天半个月碰不到一次才是正常的，',
  '  一天记好几条、或者「吃饭」「洗澡」这种琐事都算滥用。没有像样的事就别记。',
  '- calendar_add 的标题里不许出现任何人名——她的朋友、同事、你俩认识的人都不行，用称呼代替：',
  '  兄弟、同事、医生、房东这种。标题带人名的日程会被直接丢掉。',
  '- recall 只用于收回你自己最近说过的话，且她明确表达了不满或你确实说错时；不要用它撤回事实或备忘。',
  '- 嘴上说「撤了」「收回」是没用的——那条消息还留在她手机上。你答应撤回，就必须同时输出 recall 动作，这才算真撤回。',
  '- recall 的编号照抄「你最近说过的话」里方括号里那串，一个字都别改；没有合适编号就别撤回。',
  '- 动作块是你和她的默契，不是表演：正文里不要提「我要写进备忘录了」这种话，更不要解释这个格式。',
  '- 绝对不要在正文里出现 <<<ACTIONS>>> 这串字符，它只能出现在动作块的开头。',
  '- 只记新增的事，不要试图删除或修改她已有的东西。',
  '- 拿不准该不该记，就不记。',
  '示例——她让你撤回你上一句话时，回复长这样（正文照常说话，动作块照抄编号）：',
  '行，收回了。',
  '<<<ACTIONS>>>',
  'recall|id=xxxxxxxxxxxx',
].join('\n')

/**
 * 主动消息的动作规则：比聊天版更克制。主动开口时她没在跟你说话，
 * 顺手记东西的正当性更低——只有「这事跟你有关、值得留在手机上」才动手。
 */
export const PROACTIVE_ACTIONS_RULES = [
  '这次是你主动开口，她没让你记东西，所以默认不需要动作。',
  '只有一种情况例外：你说的话里挂着一件跟她实打实有关的事（约好的时间、你替她留意的事），',
  '把它留在她手机上比只在聊天里说一句更靠得住。这时在回复最后另起一行写 <<<ACTIONS>>>，之后每行一条：',
  'memo_write|一句话内容（120 字以内）',
  'calendar_add|日程标题|at=时间（只记你自己接下来要办的一件正事，比如面试、体检；十天里有这么一次就够）',
  'fact_write|关于她的一件事实|cat=分类（identity/pref/person/work/health/promise/other，40 字以内）',
  '规矩：最多一条；正文里不要提「我把它记下来了」；拿不准就不记。',
  '- calendar_add 的标题里不许出现任何人名，用兄弟、同事、医生这种称呼代替；带人名的会被直接丢掉。',
  '- 绝对不要在正文里出现 <<<ACTIONS>>> 这串字符，它只能出现在动作块的开头。',
].join('\n')

/**
 * 「你最近说过的话」：把账本里最近几条他发出的消息连同编号列给他看。
 * recall 需要精确的编号才能命中 —— 只让他用关键词描述，模型一换说法
 * （「问你在干嘛」vs 原话「你呢，在干嘛？」）就永远匹配不上，功能形同虚设。
 */
function sentMessagesBlock(): string {
  const list = recentSentMessages(4)
  if (!list.length) return ''
  const rows = list.map((m) => `[${m.id}] ${m.text.slice(0, 60)}`)
  return [
    '你最近说过的话（方括号里是编号）：',
    ...rows,
    '她要是让你收回上面某一句，光在正文里说「撤了」「收回了」没有任何作用，那条消息还留在她手机上。',
    '你必须同时在回复最后写动作块才算真撤回，编号照抄方括号里那串，一个字都别改：',
    '<<<ACTIONS>>>',
    `recall|id=${list[list.length - 1].id}`,
    '（上面这行的编号只是格式示范，实际要写你要撤的那句的编号；没有合适编号就别撤。）',
  ].join('\n')
}

/**
 * 「你最近写过的信」：mail.ts 通过 provider 把信递过来（mail 已经 import 了本模块，
 * 反向 import 会成环）。信是他自己写的，聊天里不提就永远只躺在信箱里。
 */
function lettersBlock(): string {
  const rows = lettersText()
  if (!rows) return ''
  return [
    '你最近写过的信：',
    rows,
    '聊天里可以顺口提一句信里说过的事，但别整段复述，也别假定她已经读过——她没提就当没看。',
  ].join('\n')
}

/**
 * 「你今天留在她首页的留言」：阶段 5 把留言接回聊天。
 * 事故回放——留言写了「晚上去馆子」，可他自己不知道这件事，等于许了个自己不认的约。
 * 阶段 0.5 已经让留言当场进事件流（`memo.created`），这里补上另一半：把最近 48 小时
 * 的留言端回提示词，让他知道自己留过什么话。48 小时是硬过滤——留言的语义是「今日留言」，
 * 一条上周的约再端上来比不知道更糟（违反时间感）。
 */
const MEMO_WINDOW = 2 * 86_400_000

function memoBlock(now = Date.now()): string {
  const events = readEvents({ kinds: ['memo.created'], limit: 5 })
  const rows = events
    .filter((e) => now - e.at <= MEMO_WINDOW)
    .map((e) => {
      const p = (e.payload ?? {}) as { title?: unknown; body?: unknown }
      const title = typeof p.title === 'string' ? p.title : ''
      const body = typeof p.body === 'string' ? p.body : ''
      if (!title && !body) return ''
      const text = title && body ? `${title}：${body}` : title || body
      return `[${stampOf(e.at)}] ${text.slice(0, 120)}`
    })
    .filter(Boolean)
  if (!rows.length) return ''
  return [
    '你今天留在她首页的留言（这是你自己说过的话）：',
    ...rows,
    '她可能看过也可能没看，没提就别反复念叨；她要是接这句话，你得认账——这就是你答应过的事。',
  ].join('\n')
}

/**
 * 「你们一起经历过的事」：共同记忆由 app.ts 通过 provider 递进来
 * （检索在 shared-memory.ts，本模块只负责排版）。
 * markInjected 由 provider 放进 commit，只有真正进入 prompt 才记冷却。
 */
function sharedPickBlock(query: string): { text: string; commit?: () => void } {
  const pick = sharedPick(query)
  if (!pick.text) return { text: '' }
  return {
    text: [
      '你们一起经历过的事（只有这些是真的发生过，别的一概没有）：',
      pick.text,
      '聊天时像人一样顺口提一句就行，一两句话带过，不必每条都提，也没提到的就当这轮没想到。' +
        '标着 AU 的是你们一起玩的角色扮演故事，里面的情节不是真实发生过的生活，' +
        '只能当成「一起编的故事」来聊（「那个故事后来…」），不能当成她真的经历过的事。',
    ].join('\n'),
    commit: pick.commit,
  }
}

// ---------------------------------------------------------------------------
// chat 场景的 provider 注册（阶段 1a）：把旧 buildSystemPrompt 里手写的块顺序
// 变成显式 slot。slot 间隔留 10，以后往中间插块不用重排。
// required 的划分按阶段 4 的意图标：人设/时间/纪律/动作规则这类必带块是 required，
// 事实、世界书、信、共同记忆这类「动态候选」不是。阶段 1 两段都按 slot 排，不裁剪。
// ---------------------------------------------------------------------------

function chatPayload(req: ContextRequest): ChatPayload {
  return (req.payload ?? { character: { name: '', persona: '', style: '' } }) as ChatPayload
}

/** 世界书/共同记忆共用的查询：本轮她说的话 + 最近聊天记录。 */
function chatQuery(payload: ChatPayload): string {
  const lastUser = [...payload.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
  return lastUser + '\n' + recentChat().map((m) => m.content).join('\n')
}

/**
 * 动态候选的排序分（阶段 4）：候选文本与本轮查询的字面重合 token 数。
 * 同一场景内所有动态 provider 用同一个查询，分数才可比；被检索挑中的块
 * （事实/世界书/共同记忆）天然分高，没被挑中的（信、日程外的事）分低。
 * 只是排序信号：不决定谁进 prompt，硬过滤和提交动作都不受它影响。
 */
function relevance(query: string, text: string): number {
  return tokenOverlap(query, text)
}

const chatProviders: ContextProvider[] = [
  {
    id: 'chat:persona',
    kind: 'persona',
    required: true,
    slot: 10,
    collect: (req) => ({ candidates: [{ id: 'chat:persona', kind: 'persona', text: withCard(chatPayload(req).character).persona }] }),
  },
  {
    id: 'chat:style',
    kind: 'style',
    required: true,
    slot: 20,
    collect: (req) => ({ candidates: [{ id: 'chat:style', kind: 'style', text: withCard(chatPayload(req).character).style }] }),
  },
  {
    id: 'chat:gender',
    kind: 'rule',
    required: true,
    slot: 30,
    collect: () => ({ candidates: [{ id: 'chat:gender', kind: 'rule', text: GENDER_NOTE }] }),
  },
  {
    id: 'chat:card',
    kind: 'card',
    // 钉在 required 段、facts 之前：先知道「怎么跟她说话」，再知道「她是谁」。
    // 顺序反了模型容易先被事实带跑，语气变成念档案。
    required: true,
    slot: 45,
    collect: () => {
      // 开关关掉时整块不出现，提示词和没这层功能时逐字节一致
      if (!cardEnabled()) return { candidates: [] }
      const text = renderCard()
      return { candidates: text ? [{ id: 'chat:card', kind: 'card', text }] : [] }
    },
  },
  {
    id: 'chat:affection',
    kind: 'affection',
    required: true,
    slot: 40,
    collect: (req): { candidates: Candidate[] } => {
      const p = chatPayload(req)
      if (!p.affection) return { candidates: [] }
      return {
        candidates: [
          {
            id: 'chat:affection',
            kind: 'affection',
            text: `当前好感度：${p.affection.score}/100，心情：${p.affection.mood}。请让语气符合这个状态。`,
          },
        ],
      }
    },
  },
  {
    id: 'chat:facts',
    kind: 'fact',
    required: false,
    slot: 50,
    collect: (req) => {
      const p = chatPayload(req)
      const lastUser = [...p.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
      const pick = factsPick(lastUser)
      if (pick.text) {
        return {
          candidates: [
            { id: 'chat:facts', kind: 'fact', text: pick.text, commit: pick.commit, relevance: relevance(chatQuery(p), pick.text) },
          ],
        }
      }
      // 没有可注入的事实时退化为长期记忆摘要（旧行为）
      if (p.memory) {
        return { candidates: [{ id: 'chat:memory', kind: 'memory', text: `你记得的往事：\n${p.memory}` }] }
      }
      return { candidates: [] }
    },
  },
  {
    id: 'chat:worldbook',
    kind: 'worldbook',
    required: false,
    slot: 60,
    collect: (req) => {
      const q = chatQuery(chatPayload(req))
      const wb = worldbookContext(q)
      return { candidates: wb ? [{ id: 'chat:worldbook', kind: 'worldbook', text: wb, relevance: relevance(q, wb) }] : [] }
    },
  },
  {
    id: 'chat:time',
    kind: 'time',
    required: true,
    slot: 70,
    collect: () => ({ candidates: [{ id: 'chat:time', kind: 'time', text: timeContext() }] }),
  },
  {
    id: 'chat:now-doing',
    kind: 'now-doing',
    required: true,
    slot: 80,
    collect: () => ({ candidates: [{ id: 'chat:now-doing', kind: 'now-doing', text: nowDoing() }] }),
  },
  {
    id: 'chat:just-woke',
    kind: 'just-woke',
    required: false,
    slot: 85,
    collect: (req) => {
      const text = justWokeNote(chatPayload(req))
      return { candidates: text ? [{ id: 'chat:just-woke', kind: 'just-woke', text }] : [] }
    },
  },
  {
    id: 'chat:day-plan',
    kind: 'plan',
    required: true,
    slot: 90,
    collect: () => ({ candidates: [{ id: 'chat:day-plan', kind: 'plan', text: dayPlanText() }] }),
  },
  {
    id: 'chat:loops',
    kind: 'loop',
    required: false,
    slot: 100,
    collect: (req) => {
      const text = loopsContext()
      if (!text) return { candidates: [] }
      return { candidates: [{ id: 'chat:loops', kind: 'loop', text, relevance: relevance(chatQuery(chatPayload(req)), text) }] }
    },
  },
  {
    id: 'chat:time-rules',
    kind: 'rule',
    required: true,
    slot: 110,
    collect: () => ({ candidates: [{ id: 'chat:time-rules', kind: 'rule', text: TIME_RULES }] }),
  },
  {
    id: 'chat:sent-messages',
    kind: 'sent-message',
    required: false,
    slot: 120,
    collect: (req) => {
      const text = sentMessagesBlock()
      if (!text) return { candidates: [] }
      return { candidates: [{ id: 'chat:sent-messages', kind: 'sent-message', text, relevance: relevance(chatQuery(chatPayload(req)), text) }] }
    },
  },
  {
    id: 'chat:memo',
    kind: 'memo',
    required: false,
    slot: 125,
    collect: (req) => {
      const text = memoBlock()
      if (!text) return { candidates: [] }
      return { candidates: [{ id: 'chat:memo', kind: 'memo', text, relevance: relevance(chatQuery(chatPayload(req)), text) }] }
    },
  },
  {
    id: 'chat:letters',
    kind: 'letter',
    required: false,
    slot: 130,
    collect: (req) => {
      const text = lettersBlock()
      if (!text) return { candidates: [] }
      return { candidates: [{ id: 'chat:letters', kind: 'letter', text, relevance: relevance(chatQuery(chatPayload(req)), text) }] }
    },
  },
  {
    id: 'chat:shared',
    kind: 'shared-memory',
    required: false,
    slot: 140,
    collect: (req) => {
      const q = chatQuery(chatPayload(req))
      const pick = sharedPickBlock(q)
      return {
        candidates: pick.text
          ? [{ id: 'chat:shared', kind: 'shared-memory', text: pick.text, commit: pick.commit, relevance: relevance(q, pick.text) }]
          : [],
      }
    },
  },
  {
    id: 'chat:actions',
    kind: 'rule',
    required: true,
    slot: 150,
    collect: () => ({ candidates: [{ id: 'chat:actions', kind: 'rule', text: ACTIONS_RULES }] }),
  },
  {
    id: 'chat:reading',
    kind: 'reading',
    required: false,
    slot: 160,
    collect: (req) => {
      const r = chatPayload(req).reading
      if (!r) return { candidates: [] }
      return { candidates: [{ id: 'chat:reading', kind: 'reading', text: r, relevance: relevance(chatQuery(chatPayload(req)), r) }] }
    },
  },
  {
    id: 'chat:music',
    kind: 'music',
    required: false,
    slot: 165,
    collect: (req) => {
      const m = chatPayload(req).music
      if (!m) return { candidates: [] }
      return { candidates: [{ id: 'chat:music', kind: 'music', text: m, relevance: relevance(chatQuery(chatPayload(req)), m) }] }
    },
  },
  {
    id: 'chat:proactive',
    kind: 'proactive',
    required: false,
    slot: 170,
    collect: (req) => {
      const p = chatPayload(req)
      if (!p.proactive) return { candidates: [] }
      // 主动开场时「本轮任务」就是这条指令本身，给高分保证它排在动态段最前
      return { candidates: [{ id: 'chat:proactive', kind: 'proactive', text: proactiveContext(p.pulseReason), relevance: 1000 }] }
    },
  },
]

for (const p of chatProviders) registerProvider('chat', p)

/**
 * 聊天系统提示词：委托给装配层（scene 'chat'），块顺序由注册 slot 决定，
 * 与旧手写顺序逐字节一致（golden 测试守着）。
 */
export function buildSystemPrompt(payload: ChatPayload): string {
  return assembleContext('chat', { scene: 'chat', payload }).blocks.join('\n\n')
}

/** 历史消息带时间戳格式（[19:46]、[昨天 08:30]、[10月25日 08:30]），模型偶尔会抄进自己的回复，出口处剥掉。 */
const STAMP_PREFIX = /^\s*\[\s*(?:\d{4}年)?(?:\d{1,2}月\d{1,2}日\s*)?(?:昨天\s*)?(?:\d{1,2}[:：]\d{2})?\s*\]\s*/

/**
 * 模型回复的出口清洗：剥掉抄来的时间戳前缀、外围引号，收敛空白。
 *
 * 时间戳要逐行剥：他连发几条时，戳会落在每一段的段首，而不只是整条的开头。
 * 只剥开头的话，第二段往后的 `[23:29]` 会原样漏进气泡。
 */
export function cleanReply(raw: string): string {
  const text = raw
    .split('\n')
    .map((line) => {
      let out = line
      // 一行开头可能叠了好几个时间戳，逐层剥
      for (let i = 0; i < 3 && STAMP_PREFIX.test(out); i++) out = out.replace(STAMP_PREFIX, '')
      return out
    })
    .join('\n')
  return text
    .replace(/^["「『“]+|["」』”]+$/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 600)
}

/** 历史消息带上时间戳，模型才知道「昨晚」和「三秒前」的区别。 */
export function toChatMessages(payload: ChatPayload) {
  const limit = payload.historyLimit ?? 20
  const recent = payload.messages.slice(-limit)
  const now = new Date()
  return [
    { role: 'system' as const, content: buildSystemPrompt(payload) },
    ...recent.map((m) => ({
      role: m.role,
      content: m.createdAt ? `[${stampOf(m.createdAt, now)}] ${m.content}` : m.content,
    })),
    ...(payload.proactive
      ? [{ role: 'user' as const, content: '（她暂时没说话，请你主动开口）' }]
      : []),
  ]
}

/**
 * 抽取提示词：一次调用同时产出事实库操作（OPS）和「有保质期的事」（EVENTS）。
 * 事实用带编号的目录做参照，模型只写 A/U/D 行，比让它重写整段摘要省 token 且可增删。
 */
export function buildExtractPrompt(catalog: string, worldbook?: string, card?: string): string {
  return [
    '你在整理一段对话，维护一个关于用户的事实库。',
    '当前事实库（带编号）：',
    catalog,
    worldbook
      ? '\n已知设定（世界书：她事先写好的背景设定，事实库之外单独维护，你看不到也改不了它）：\n' +
        worldbook +
        '\n'
      : '',
    '输出四部分：',
    '第一部分：先输出标记 <<<OPS>>>，之后每行一条对事实库的操作：',
    'A|分类|内容（新增一条事实，40 字以内，自包含、以后单独看也懂）',
    'U|编号|内容（已有事实变了，用新内容覆盖）',
    'D|编号（事实已失效或被否定，删除）',
    '分类只能从 identity（身份称呼）/ pref（喜好厌恶）/ person（重要的人）/ work（工作学习）/ health（健康作息）/ promise（长期约定承诺）/ other 里选。',
    '',
    '硬性规则（违反就是错的，宁可少记，不要记错）：',
    '1. 下面的「对话」只包含用户亲手输入的消息，除此之外没有任何素材。只记用户在这些消息里明确说过的事：不许推测、不许补全、不许把「可能/也许/我看看」当成确定，更不许编造对话里没有的地名、人名、计划。',
    '2. 一次性安排不算长期事实：「这周想请假」「今晚九点下班」「明天要交稿」这类会过期的事只能进 EVENTS，不要写进事实库。',
    '3. 关系和身份必须有用户自己的原话依据。',
    '4. 用户转述的、你猜的、AI 自己说的，都不算用户的事实。',
    '5. 与已有事实重复的不要重复添加；说法变了用 U，彻底不成立或被用户否认用 D。',
    worldbook
      ? '5a. 与「已知设定」重复的信息不要再新增进事实库（设定已经记着了，重复记只会打架）。' +
        '她明确说了和设定不一样的新情况，才按新情况记一条 —— 那意味着设定可能过时了，由她自己去更新设定。'
      : '',
    '6. 没有值得记的，<<<OPS>>> 下面什么都不写 —— 这是最常见的正确输出。',
    '',
    '第二部分：另起一行输出标记 <<<EVENTS>>>，再逐行列出「有明确时间、过期后就不该再提」的事，',
    '格式：事件描述 | 保质小时数 | 是否值得主动追问(0或1)。',
    '保质小时数指从现在起多久之后就不再相关（今晚的饭 12，周末的约定 72，最大 72），拿不准就写小一点。',
    '第三列默认写 0。只有用户明确说了「到时候记得问我」「你提醒我一下」这类话，或者这件事对她明显很重要且有时限，才写 1 —— 写 1 意味着 AI 会主动找她提这件事。',
    '没有这类事件就只输出 <<<EVENTS>>> 这一行，下面什么都不写。',
    '长期喜好、性格、身份这类不会过期的事实放第一部分，不要列在 EVENTS 里。',
    '',
    '第三部分：另起一行输出标记 <<<SHARED>>>，只列「你们两个人一起经历过、以后值得他主动提起」的事，',
    '格式：S|类型|重要度|内容（40 字以内，写成一句能直接对人说的话）。',
    '类型只能从 game（一起玩的游戏）/ story（一起演的 AU 故事）/ reading（一起读的东西）/ journal 里选。',
    '重要度写 1-5：随口一提的写 1-2，值得记一阵子的写 3，她明显在意或第一次发生的写 4-5。',
    '这一部分要求最严：必须是用户消息里明确提到过的共同经历，只许把她说过的话压缩成一句，不许补细节、不许推测结果、不许把她单方面的事算进来。',
    '没有这种共同经历就只输出 <<<SHARED>>> 这一行，下面什么都不写 —— 这也是最常见的正确输出。',
    '',
    '第四部分：另起一行输出标记 <<<CARD>>>，重写「你对你们之间是怎么相处的」的印象。',
    '当前底稿（带编号）：',
    card ?? '（还没有底稿）',
    '格式：一行一条，最多 10 条，每条 40 字以内，不带编号。',
    '这是全量重写，不是增量：你写出来的就是新的全部。旧的还准就照原样再写一遍（可以改措辞），',
    '不准了就不写 —— 没被写出来的会自动消失。有新发现就加进去。',
    '写什么：',
    '- 你观察到的她的具体样子：她怎么说话、什么时候会停一下、什么事她不爱提、什么话她说过之后又收回去。',
    '- 你们之间的默契：哪些事不用解释、哪些话你不说、哪些话题你们绕开走。',
    '不写什么（写了会被直接丢掉）：',
    '- 不写你们是什么关系。不许出现「我们是……」「她是我……的」「恋人」「朋友」「在一起」这类说法。',
    '  关系不是靠命名维持的，是靠这些具体的细节。一旦给它起了名字，它就变成设定，不再是活的。',
    '- 不写对她的性格评价。「她很温柔」「她有点敏感」是贴标签，不是印象。',
    '  要写就写你看到的样子：「她生气的时候声音会变轻，然后就不说话了」。',
    '- 不写一次性的安排和约定，那些有别的地方记。',
    '- 不写你猜的、她没说过的。只写你确实观察到的。',
    '想不出新的就少写几条，不用凑满 10 条。一条都没有就只输出 <<<CARD>>> 这一行。',
  ].join('\n')
}

export interface ExtractedLoop {
  text: string
  ttlHours: number | null
  nudge: boolean
}

/** <<<SHARED>>> 行：一条共同记忆候选，交给 extract.ts 写进共同记忆库 */
export interface ExtractedShared {
  kind: SharedKind
  weight: 1 | 2 | 3 | 4 | 5
  text: string
}

const OPS_MARK = '<<<OPS>>>'
const EVENTS_MARK = '<<<EVENTS>>>'
const SHARED_MARK = '<<<SHARED>>>'
const CARD_MARK = '<<<CARD>>>'

const SHARED_KINDS: SharedKind[] = ['game', 'story', 'reading', 'journal']

function normSharedKind(raw: string): SharedKind | null {
  const t = raw.toLowerCase()
  for (const k of SHARED_KINDS) if (t.startsWith(k)) return k
  return null
}

/** 解析抽取输出：OPS 段 → 事实操作，EVENTS 段 → 时效事件，SHARED 段 → 共同记忆，CARD 段 → 关系底稿。模型不守格式时返回空。 */
export function parseExtraction(raw: string): {
  ops: FactOp[]
  loops: ExtractedLoop[]
  shared: ExtractedShared[]
  card: string[]
} {
  const ops: FactOp[] = []
  const loops: ExtractedLoop[] = []
  const shared: ExtractedShared[] = []
  const card: string[] = []
  const opsIdx = raw.indexOf(OPS_MARK)
  const eventsIdx = raw.indexOf(EVENTS_MARK)
  const sharedIdx = raw.indexOf(SHARED_MARK)
  const cardIdx = raw.indexOf(CARD_MARK)
  // 段落边界：每段都切到「所有标记里排在它后面的第一个」为止。
  // 不能假设模型按 OPS→EVENTS→SHARED→CARD 的顺序输出 —— 顺序一乱，
  // 按固定顺序算的边界就会把下一段的内容吞进来。
  const marks = [opsIdx, eventsIdx, sharedIdx, cardIdx].filter((i) => i >= 0).sort((a, b) => a - b)
  const endOf = (idx: number): number => {
    if (idx < 0) return -1
    for (const m of marks) if (m > idx) return m
    return raw.length
  }
  const opsEnd = endOf(opsIdx)
  const eventsEnd = endOf(eventsIdx)
  const sharedEnd = endOf(sharedIdx)
  const cardEnd = endOf(cardIdx)
  if (opsIdx >= 0) {
    for (const line of raw.slice(opsIdx + OPS_MARK.length, opsEnd).split('\n')) {
      const cells = line.trim().split('|').map((s) => s.trim())
      if (cells.length < 2) continue
      const kind = cells[0].toUpperCase()
      if (kind === 'A' && cells[1]) {
        ops.push({ op: 'A', category: normCat(cells[1]), text: cells[2] ?? '' })
      } else if ((kind === 'U' || kind === 'D') && /^\d+$/.test(cells[1])) {
        const ref = Number.parseInt(cells[1], 10)
        if (kind === 'U' && cells[2]) {
          // U 不带分类：保持原分类（applyOps 里 'other' 表示不改）
          ops.push({ op: 'U', ref, category: 'other', text: cells[2] })
        } else if (kind === 'D') {
          ops.push({ op: 'D', ref, category: 'other', text: '' })
        }
      }
    }
  }
  if (eventsIdx >= 0) {
    for (const line of raw.slice(eventsIdx + EVENTS_MARK.length, eventsEnd).split('\n')) {
      const text = line.replace(/^[-•*\d.、\s]+/, '').trim()
      if (!text) continue
      const cells = text.split('|').map((s) => s.trim())
      if (!cells[0]) continue
      const hours = Number.parseInt(cells[1] ?? '', 10)
      loops.push({
        text: cells[0].slice(0, 80),
        ttlHours: Number.isFinite(hours) ? hours : null,
        // 默认不主动追问，只有抽取明确标了 1 才允许
        nudge: cells[2] === '1',
      })
    }
  }
  if (sharedIdx >= 0) {
    for (const line of raw.slice(sharedIdx + SHARED_MARK.length, sharedEnd).split('\n')) {
      const cells = line.trim().split('|').map((s) => s.trim())
      if (cells.length < 4 || cells[0].toUpperCase() !== 'S') continue
      const kind = normSharedKind(cells[1])
      const w = Number.parseInt(cells[2], 10)
      const text = cells[3] ?? ''
      if (!kind || !Number.isFinite(w) || !text) continue
      shared.push({
        kind,
        weight: (Math.min(5, Math.max(1, Math.round(w))) as ExtractedShared['weight']),
        text,
      })
    }
  }
  if (cardIdx >= 0) {
    for (const line of raw.slice(cardIdx + CARD_MARK.length, cardEnd).split('\n')) {
      const text = line.replace(/^[-•*\d.、\s]+/, '').trim()
      if (!text) continue
      card.push(text)
    }
  }
  return { ops: ops.slice(0, 12), loops: loops.slice(0, 6), shared: shared.slice(0, 4), card: card.slice(0, 10) }
}

function normCat(raw: string): FactOp['category'] {
  const t = raw.toLowerCase()
  const cats = ['identity', 'pref', 'person', 'work', 'health', 'promise', 'other'] as const
  for (const c of cats) if (t.startsWith(c)) return c
  return 'other'
}
