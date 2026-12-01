import { config } from './config.ts'
import { complete } from './llm.ts'
import { buildExtractPrompt, parseExtraction } from './prompt.ts'
import { allFacts, applyOps, renderCatalog } from './facts.ts'
import { addLoops, markExtracted } from './agent.ts'
import { addShared } from './shared-memory.ts'
import { replaceCard, renderCardCatalog } from './plates.ts'
import { worldbookDigest } from './worldbook.ts'

/**
 * 事实抽取：寄生在聊天流程里，攒够新消息（或一天一次）才触发一次 LLM 调用。
 * 绝不阻塞回复——fire-and-forget，失败就等下次。
 */

let running = false

/**
 * 只取用户亲手写的消息。AI 自己的话绝不进抽取——否则它编的内容会被当成
 * 「事实」记下来，再被引用、再被记录，滚成自我强化的假记忆。
 */
function transcriptOf(messages: { role: string; content: string }[]): string {
  return messages
    .filter((m) => m.role === 'user')
    .slice(-30)
    .map((m) => `用户：${m.content.slice(0, 400)}`)
    .join('\n')
}

/**
 * 后台跑一次抽取。只吃用户消息；旧「记忆摘要」是 AI 写的，不再喂回来当事实来源。
 */
export async function runExtraction(
  messages: { role: string; content: string }[],
): Promise<void> {
  if (running) return
  const transcript = transcriptOf(messages)
  // 没有用户亲手写的消息就干脆不跑：不给 LLM 任何可编造的素材
  if (!transcript) return
  running = true
  try {
    // 编号目录在调用 LLM 前取快照：提示词里的编号与 applyOps 解析 U/D 用同一份
    const catalog = allFacts().slice()
    // 让抽取器看见世界书设定，避免把设定再抄一份进事实库造成两边重复
    const worldbook = worldbookDigest(transcript)
    const parts: string[] = []
    parts.push(`对话（只有用户亲手写的消息）：\n${transcript}`)
    const raw = await complete({
      model: config.extractModel || undefined,
      temperature: 0.2,
      priority: 'later',
      // 一轮对话还没抽完又来一轮，只留最新的：输入本身带着历史，重跑就够覆盖
      coalesceKey: 'extract',
      label: '记忆抽取',
      messages: [
        { role: 'system', content: buildExtractPrompt(renderCatalog(catalog), worldbook, renderCardCatalog()) },
        { role: 'user', content: parts.join('\n\n') },
      ],
    })
    const { ops, loops, shared, card } = parseExtraction(raw.content)
    if (ops.length) applyOps(ops, catalog)
    if (loops.length) addLoops(loops.map((l) => ({ text: l.text, ttlHours: l.ttlHours, nudge: l.nudge })))
    // 共同记忆只吃用户原话压缩出来的句子，addShared 内部还会做一次去重
    for (const s of shared) addShared({ kind: s.kind, text: s.text, weight: s.weight })
    // 底稿是全量重写：模型没写出来的旧条目自动淘汰。空列表时 replaceCard 会保留旧的
    if (card.length) {
      const r = replaceCard(card)
      if (r.rejected.length) console.log('[extract] 底稿丢弃：', r.rejected.join(' / '))
    }
    markExtracted()
  } catch (err) {
    console.warn('[extract] 抽取失败，下次再试：', err instanceof Error ? err.message : err)
  } finally {
    running = false
  }
}
