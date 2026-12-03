/**
 * 后台生成回复的调度器。
 *
 * /api/chat 现在只做「收到」：登记一个轮次（turn）就返回 202，正文在这里生成。
 * 拆开的意义是「秒回」不再由请求-响应的形状决定 —— 他什么时候回、回几条，
 * 全服务端说了算：合并窗口（她连发几条只答一轮）和睡觉延迟（半夜发的消息
 * 压到早上）都在 app.ts 的 replyDueAt() 里算，这里只管到点生成。
 * 前端只管把状态画出来。
 *
 * 代价也明说：进程在生成中途被重启，这一轮就没了。所以轮次本身落盘
 * （data/agent.json 的 turns），重启时 requeueStalledTurns() 把卡在 generating
 * 的退回 pending 再生成一次；正文一旦生成成功就进了补发队列，丢不了。
 */
import { complete } from './llm.ts'
import { cleanReply, toChatMessages } from './prompt.ts'
import type { ChatPayload } from './prompt.ts'
import { buildChatContext } from './reading.ts'
import { buildChatContext as buildMusicChatContext } from './music.ts'
import {
  ACTIONS_MARKER,
  CHAT_ACTION_RATE,
  actionGate,
  dropRepetition,
  parseActions,
  traceOf,
} from './actions.ts'
import { landServerActions } from './apply.ts'
import { appendEvent } from './events.ts'
import { runExtraction } from './extract.ts'
import { noteHits } from './hits.ts'
import { pushPending } from './push.ts'
import {
  actionsBudgetLeft,
  canCalendarAdd,
  claimTurn,
  dueTurns,
  extractionDue,
  failTurn,
  filterCalendarAddsByName,
  finishTurn,
  newMessageId,
  noteActionsLanded,
  noteCalendarAddLanded,
  noteExchange,
  observeRecent,
  queueReply,
  recentActionKinds,
  recordSentMessage,
  requeueStalledTurns,
} from './agent.ts'

/** 轮询到点的间隔。阶段②的静默窗口只有几秒，60s 的 tick 太粗 */
const TICK = 2_000

let timer: NodeJS.Timeout | null = null

/**
 * 生成一轮回复并送进补发队列。
 * 正文只走队列、不直接回给谁 —— 送达这件事从此只有一个出口。
 */
async function generate(turnId: string, payload: ChatPayload, wokeAt?: number): Promise<void> {
  // 共读上下文在生成这一刻才取：登记到生成之间可能隔了几秒甚至几分钟，
  // 早取的话读到的是「他刚开口时」的书页，而不是现在这本
  if (payload.reading === undefined) payload.reading = buildChatContext() ?? undefined
  // 音乐同理：他挑的歌、她听没听、她的偏好，都取「现在」的
  if (payload.music === undefined) payload.music = buildMusicChatContext() ?? undefined
  // 睡着时收到的消息，现在才轮到回：告诉她这是刚醒看到的，
  // 别用「一直在」的口吻把半夜那几条当成秒回
  if (wokeAt !== undefined && Date.now() >= wokeAt) payload.wokeAt = wokeAt
  const result = await complete({
    model: payload.model,
    temperature: payload.temperature,
    messages: toChatMessages(payload),
    priority: 'now',
    label: '聊天回复',
  })
  const raw = result.content
  // 先剥动作块，再洗正文：cleanReply 末尾有截断，顺序反了会把动作切一半；
  // 更要紧的是别让 "memo_write|..." 这种格式串流进人设记忆和事实抽取里。
  const lastUser = [...payload.messages].reverse().find((m) => m.role === 'user')
  const seed = `${lastUser?.createdAt ?? 0}|${(lastUser?.content ?? '').slice(0, 80)}`
  const parsed = parseActions(raw, { seed, budget: actionsBudgetLeft() })
  // recall 和概率闸门、反重复都绝缘：它是「说错了赶紧收回」的即时反应，
  // 不是随手记的小惊喜——吞掉只会让人困惑（嘴上说撤了、消息却还在）。
  const recalls = parsed.actions.filter((a) => a.kind === 'recall')
  let actions = [...dropRepetition(parsed.actions.filter((a) => a.kind !== 'recall'), recentActionKinds()), ...recalls]
  // 概率闸门：不是每次对话他都会顺手做点什么。40% 有动作、60% 纯聊天，
  // 这样「他记了个东西」才是偶发的小惊喜而不是每条消息的固定节目。
  // 闸门用种子做确定性掷骰 —— 同一条消息重放两次结果一致，回放测试才站得住。
  const others = actions.filter((a) => a.kind !== 'recall')
  let gated = false
  if (others.length && !actionGate(seed, CHAT_ACTION_RATE)) {
    gated = true
    appendEvent('action.gated', { kinds: others.map((a) => a.kind), rate: CHAT_ACTION_RATE })
    actions = recalls
  }
  // 观测旁路：模型确实吐了动作块，最后却一条都没落地（解析拒绝/反重复拦截，
  // 闸门那条已有 action.gated）。没这条事件，事件流里分不清「他不想记」和「被吞了」。
  if (raw.includes(ACTIONS_MARKER) && !actions.length && !gated) {
    appendEvent('action.dropped', { rejected: parsed.rejected })
  }
  // 「他自己的事」限流：日历不是备忘录，隔不了 3 天或一周满 2 条就吞掉 calendar_add，
  // 保证日历上他的事始终是偶尔一条，而不是天天刷屏。
  if (actions.some((a) => a.kind === 'calendar_add') && !canCalendarAdd()) {
    const kept = actions.filter((a) => a.kind !== 'calendar_add')
    if (kept.length !== actions.length) {
      appendEvent('action.dropped', { rejected: ['calendar_add:quota'] })
      actions = kept
    }
  }
  // 日历标题里不许出现人名（提示词已禁止，这里兜底）：命中已知人名就整条吞掉
  {
    const { kept, offenders } = filterCalendarAddsByName(actions)
    if (offenders.length) {
      appendEvent('action.dropped', { rejected: offenders.map(() => 'calendar_add:name') })
      actions = kept
    }
  }
  const content = cleanReply(parsed.text)
  if (parsed.rejected.length) console.log('[actions] 丢弃：', parsed.rejected.join(', '))
  // 事件流是旁路：他「说他要做什么」先记一笔，服务端能落地的当场补一条 applied
  for (const a of actions) appendEvent(`action.${a.kind}`, a.payload)
  const landed = landServerActions(actions)
  if (actions.length) noteActionsLanded(actions.map((a) => a.kind))
  if (actions.some((a) => a.kind === 'calendar_add')) noteCalendarAddLanded()
  // 让服务端也「看见」这段对话：最近上下文。活跃时间和好感度在收到消息那一刻就记过了
  const exchange = [...payload.messages, { role: 'assistant' as const, content, createdAt: Date.now() }]
  observeRecent(exchange)
  // 日记素材的旁路记录：一轮对话各留一句摘要。agent 的 recent 只存 8 条，
  // 写日记要回看一整天，所以从事件流取材；截断存，事件文件才撑得住。
  appendEvent('chat.turn', {
    user: (lastUser?.content ?? '').slice(0, 120),
    char: content.slice(0, 120),
    ...(payload.proactive ? { proactive: true } : {}),
  })
  // 他这轮真把刚想起的旧事说出口了，就给那条记忆续个命（旁路，静默失败）
  noteHits(content)
  // 攒够新消息就后台更新事实库；只喂用户亲手输入的消息，
  // AI 的话和主动开场的合成消息都不进抽取。
  // 计数在生成之后记：她连发几条只换来这一次回复，那也只算一轮。
  if (!payload.proactive) {
    noteExchange()
    if (extractionDue()) void runExtraction(exchange)
  }
  // 服务端给这条回复发一个 id：客户端拿它当气泡 id，recall 动作拿它当句柄。
  // 没有 id 的话，「收回一条消息」永远找不到目标 —— 账本得从源头建。
  const messageId = newMessageId()
  // applied 只有服务端侧的动作才有值；客户端侧的（备忘录/日历）由前端自己落，
  // photo 这类占位动作两边都不落，留痕保持「只说了说」的样子
  const replyActions = actions.map((a) => ({
    ...a,
    trace: traceOf(a.kind),
    ...(landed.has(a.id) ? { applied: landed.get(a.id) } : {}),
  }))
  recordSentMessage(messageId, content)
  // 先入队、再收尾轮次：轮次说「正文在队列里」的时候，队列里必须真有它。
  // 顺序反过来的话，中间崩一下就变成「他说完了但正文不存在」。
  const msg = queueReply(content, {
    messageId,
    actions: replyActions,
    thinking: result.thinking,
    persist: false,
  })
  finishTurn(turnId, messageId, msg.deliverAt, result.thinking)
  void pushPending(msg)
}

/** 跑一个轮次，失败就把错误留在轮次上，前端拿它显示「重试」 */
async function runTurn(id: string): Promise<void> {
  const claimed = claimTurn(id)
  if (!claimed) return
  const payload = claimed.payload as ChatPayload | null
  if (!payload) {
    failTurn(id, '这一轮的上下文已经丢了，重新发一条吧')
    return
  }
  try {
    await generate(id, payload, claimed.wokeAt)
  } catch (e) {
    failTurn(id, e instanceof Error ? e.message : String(e))
  }
}

/** 把所有到点的轮次跑掉。同一个轮次只会被 claim 一次，重复调用是安全的 */
export async function runDueTurns(now = Date.now()): Promise<number> {
  const ids = dueTurns(now).map((t) => t.id)
  if (!ids.length) return 0
  await Promise.all(ids.map((id) => runTurn(id)))
  return ids.length
}

/**
 * /api/chat 登记完立刻踢一脚：万一 dueAt 已经到点（醒着时的合并窗口很短，
 * 或者她刚好在醒来那一刻发消息），不用等下一个 TICK。
 * 睡着时 dueAt 在几小时后，这一脚什么也捞不到，纯属空跑 —— 无所谓，很便宜。
 */
export function kickTurns() {
  void runDueTurns().catch((e: unknown) =>
    console.error('[turn] 生成失败：', e instanceof Error ? e.message : e),
  )
}

export function startTurnScheduler() {
  if (timer) return
  const n = requeueStalledTurns()
  if (n) console.log(`[turn] 重启前卡住的 ${n} 轮重新排队`)
  timer = setInterval(() => {
    void runDueTurns().catch((e: unknown) =>
      console.error('[turn] 调度失败：', e instanceof Error ? e.message : e),
    )
  }, TICK)
  console.log('[turn] 后台回复调度已启动')
}

/** 测试用 */
export function stopTurnScheduler() {
  if (timer) clearInterval(timer)
  timer = null
}
