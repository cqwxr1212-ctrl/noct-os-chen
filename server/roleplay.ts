import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { writePrivate } from './persist.ts'
import { resolve } from 'node:path'
import { currentAffection } from './agent.ts'
import { gameEnd, gameStart } from './games.ts'
import { complete, type ChatMessage, LlmCancelledError, LlmError } from './llm.ts'
import { getCharacter } from './mail.ts'
import { archiveRoleplayGame } from './roleplay-history.ts'
import { cleanReply, type CharacterPayload } from './prompt.ts'
import { assembleContext } from './context.ts'
import { broadcast } from './notify.ts'

export const ROLEPLAY_CARDS = {
  backgrounds: [
    { id: 'imperial', label: '古代宫廷', detail: '礼法森严、暗流涌动的王朝宫廷' },
    { id: 'medieval', label: '中世纪边境', detail: '风雪围城、誓约与忠诚都经受考验的边境' },
    { id: 'starship', label: '深空星舰', detail: '孤悬宇宙、即将发生重大变故的星舰' },
    { id: 'cybercity', label: '赛博都市', detail: '霓虹与监控交织、阶层分明的未来都市' },
    { id: 'rainy-noir', label: '雨夜都市', detail: '暴雨封路、秘密和交易都见不得光的都市' },
    { id: 'fantasy', label: '奇幻森林', detail: '古老魔法正在消退的边境森林' },
    { id: 'jianghu', label: '江湖客栈', detail: '风雪夜各路势力云集的偏远客栈，笑脸背后藏着刀' },
    { id: 'wasteland', label: '废土车队', detail: '文明崩塌后穿越辐射荒原的车队，水和燃料比命贵' },
    { id: 'republican', label: '民国旧都', detail: '租界霓虹下密探云集的旧都，每场宴会都另有目的' },
    { id: 'abyss', label: '深海基地', detail: '与海面失联的海底研究站，警报声没有停过' },
    { id: 'loop-city', label: '循环之城', detail: '每到午夜就会重来一天的城市，似乎只有你们记得昨天' },
    { id: 'xianxia', label: '仙门山巅', detail: '大比将至、云海锁山的宗门，山门内外的敌意都分不清' },
    { id: 'frontier', label: '西部边陲', detail: '法律管不到的淘金边陲小镇，火药和金币称量一切' },
  ],
  relationships: [
    { id: 'sovereign', label: '君臣', detail: '身份悬殊、彼此信任却不能明说的君臣' },
    { id: 'rivals', label: '宿敌', detail: '立场相反、总在关键时刻被迫合作的宿敌' },
    { id: 'partners', label: '临时搭档', detail: '刚组成搭档、还没学会信任彼此的两个人' },
    { id: 'secret-lovers', label: '秘密恋人', detail: '感情真实却必须隐瞒关系的恋人' },
    { id: 'old-friends', label: '旧友重逢', detail: '多年未见、仍有旧日默契也有未解心结的旧友' },
    { id: 'hunter-target', label: '追捕者与目标', detail: '一个奉命追捕，另一个掌握改变局势的秘密' },
    { id: 'master', label: '师徒', detail: '一个管教严苛一个不肯服软，恩怨都攒了好几年' },
    { id: 'bodyguard', label: '保镖与被保护者', detail: '一个拿钱护命，一个不肯被护，危险却准时赴约' },
    { id: 'debt', label: '债主与欠债人', detail: '一个上门讨债，一个除了自己什么都还不起' },
    { id: 'accomplice', label: '临时同伙', detail: '刚合伙干完一票，还在互相提防着分赃的两个人' },
    { id: 'marriage', label: '政治联姻', detail: '为两家利益成婚，人前必须恩爱、人后各怀心思' },
    { id: 'strangers', label: '异国同乡', detail: '在异国他乡意外相遇的同乡，各自都藏着真实身份' },
    { id: 'ex-lovers', label: '前任', detail: '分手多年后被迫搭档执行同一任务的两个前任' },
  ],
  genres: [
    { id: 'intrigue', label: '权谋', detail: '选择会改变权力局势的权谋故事' },
    { id: 'fantasy-adventure', label: '奇幻冒险', detail: '带有奇幻元素、需要共同穿越险境的冒险' },
    { id: 'mystery', label: '悬疑', detail: '气氛紧张、秘密逐渐浮现但不要求玩家解谜的悬疑故事' },
    { id: 'crime', label: '犯罪片', detail: '围绕一场交易、追捕或临时同盟展开的非写实犯罪片' },
    { id: 'romance', label: '浪漫', detail: '重视关系张力和情感选择的浪漫故事' },
    { id: 'survival', label: '绝境求生', detail: '资源有限、必须共同做出艰难选择的求生故事' },
    { id: 'horror', label: '灵异恐怖', detail: '气氛阴森、怪事步步逼近的恐怖故事，不要求解谜，只需要做选择' },
    { id: 'disaster', label: '灾难救援', detail: '倒计时滴答作响、必须决定先救谁的灾难故事' },
    { id: 'espionage', label: '谍战', detail: '试探与反试探的谍战故事，每个人的身份都可能是假的' },
    { id: 'heist', label: '盗宝大劫案', detail: '围绕一场完美犯罪展开的劫案故事，计划永远赶不上变化' },
    { id: 'romcom', label: '浪漫喜剧', detail: '充满误会和巧合的轻喜剧，越努力越出乱子' },
    { id: 'road', label: '公路旅程', detail: '两人同车驶向同一个目的地、一路状况不断的旅程故事' },
    { id: 'courtroom', label: '律政博弈', detail: '围绕一桩庭审或谈判展开的博弈故事，话术就是武器' },
  ],
} as const

export type RoleplayCardCategory = keyof typeof ROLEPLAY_CARDS
export type RoleplayCardId = (typeof ROLEPLAY_CARDS)[RoleplayCardCategory][number]['id']
export type RoleplayCards = Record<RoleplayCardCategory, RoleplayCardId>

/**
 * 混合轮型：不是每轮都双方对撞。
 * user = 她出招，他接招；char = 他先出手且明牌，她选反应；
 * clash = 双方暗选对撞；final = 最后一轮由她收尾。
 */
export type RoleplayRoundType = 'user' | 'char' | 'clash' | 'final'

interface RoleplayRound {
  scene: string
  prompt: string
  userOptions: string[]
  /** 仅 clash 轮：他的三个候选行动 */
  charOptions?: string[]
  /** 仅 clash 轮：他的暗选下标，对外视图永不返回 */
  charChoice?: number
  /** 仅 char 轮：他已经亮明、玩家要回应的行动 */
  charMove?: string | null
}

interface RoleplayTurn {
  round: number
  type: RoleplayRoundType
  prompt: string
  userChoice: string
  /** char/clash 轮他实际做出的行动；user/final 轮由 beat 直接承接，故为 null */
  charChoice: string | null
  beat: string
}

interface RoleplayGame {
  id: string
  cards: RoleplayCards
  userRole: string
  charRole: string
  premise: string
  round: number
  status: 'playing' | 'ended'
  current: RoleplayRound
  turns: RoleplayTurn[]
  ending: string | null
  roast: string | null
  startedAt: number
  endedAt: number | null
}

interface RoleplayState {
  game: RoleplayGame | null
}

interface GeneratedOpening {
  userRole: string
  charRole: string
  premise: string
  scene: string
  prompt: string
  userOptions: string[]
}

interface GeneratedTurn {
  beat: string
  nextScene: string
  prompt: string
  userOptions: string[]
  /** 仅下一轮为 char 轮时出现 */
  charMove?: string
  /** 仅下一轮为 clash 轮时出现 */
  charOptions?: string[]
  charChoice?: number
}

interface GeneratedEnding {
  beat: string
  ending: string
  roast: string
}

export interface RoleplayTurnView {
  round: number
  type: RoleplayRoundType
  prompt: string
  userChoice: string
  charChoice: string | null
  beat: string
}

export interface RoleplayGameView {
  id: string
  cards: RoleplayCards
  cardLabels: Record<RoleplayCardCategory, string>
  userRole: string
  charRole: string
  premise: string
  round: number
  maxRounds: number
  status: 'playing' | 'ended'
  current: {
    scene: string
    prompt: string
    userOptions: string[]
    roundType: RoleplayRoundType
    charMove: string | null
  } | null
  turns: RoleplayTurnView[]
  ending: string | null
  roast: string | null
  startedAt: number
  endedAt: number | null
}

export interface RoleplayView {
  game: RoleplayGameView | null
  pending: boolean
  /** 后台生成失败时的一次性错误提示，前端轮询到后展示；下一次操作会清掉 */
  error: string | null
}

export type RoleplayResult = { ok: true; view: RoleplayView } | { ok: false; error: string }

const FILE = resolve(process.cwd(), 'data', 'roleplay.json')
export const ROLEPLAY_MAX_ROUNDS = 4
const MAX_TURNS = ROLEPLAY_MAX_ROUNDS

/** 轮型由轮号确定：1 你出招 → 2 他出招（明牌）→ 3 对撞（暗选）→ 4 收尾 */
export function roundTypeFor(round: number): RoleplayRoundType {
  if (round >= MAX_TURNS) return 'final'
  if (round === 1) return 'user'
  return round === 2 ? 'char' : 'clash'
}
const queues = new Set<string>()
let starting = false
let genError: string | null = null

function failureMessage(e: unknown): string {
  return e instanceof Error ? e.message : '生成失败，请重试'
}

function load(): RoleplayState {
  try {
    if (!existsSync(FILE)) return { game: null }
    const raw = JSON.parse(readFileSync(FILE, 'utf8')) as RoleplayState
    return { game: raw?.game ?? null }
  } catch {
    return { game: null }
  }
}

let state: RoleplayState | null = null

function getState(): RoleplayState {
  if (!state) state = load()
  return state
}

function persist(): void {
  writePrivate(FILE, JSON.stringify(getState(), null, 2))
  broadcast('roleplay')
}

export function roleplayCardCatalog() {
  return ROLEPLAY_CARDS
}

export function roleplayStatus(): RoleplayView {
  const game = getState().game
  // 开场生成中 game 可能还是旧的已结束局（或为空），仍要报告 pending，前端才能接回后台生成的开场
  return {
    game: game ? toPublicGame(game) : null,
    pending: starting || queues.has(game?.id ?? ''),
    error: genError,
  }
}

function toPublicGame(game: RoleplayGame): RoleplayGameView {
  const cardLabels = {
    backgrounds: findCard('backgrounds', game.cards.backgrounds).label,
    relationships: findCard('relationships', game.cards.relationships).label,
    genres: findCard('genres', game.cards.genres).label,
  }
  return {
    id: game.id,
    cards: game.cards,
    cardLabels,
    userRole: game.userRole,
    charRole: game.charRole,
    premise: game.premise,
    round: game.round,
    maxRounds: MAX_TURNS,
    status: game.status,
    current: game.status === 'playing'
      ? {
          scene: game.current.scene,
          prompt: game.current.prompt,
          userOptions: game.current.userOptions,
          roundType: roundTypeFor(game.round),
          charMove: game.current.charMove ?? null,
        }
      : null,
    turns: game.turns,
    ending: game.ending,
    roast: game.roast,
    startedAt: game.startedAt,
    endedAt: game.endedAt,
  }
}

function findCard(category: RoleplayCardCategory, id: string) {
  const card = ROLEPLAY_CARDS[category].find((item) => item.id === id)
  if (!card) throw new Error(`Unknown roleplay card: ${category}/${id}`)
  return card
}

function validateCards(cards: unknown): RoleplayCards | null {
  if (!cards || typeof cards !== 'object') return null
  const candidate = cards as Partial<Record<RoleplayCardCategory, unknown>>
  const categories: RoleplayCardCategory[] = ['backgrounds', 'relationships', 'genres']
  for (const category of categories) {
    if (typeof candidate[category] !== 'string') return null
    if (!ROLEPLAY_CARDS[category].some((card) => card.id === candidate[category])) return null
  }
  return {
    backgrounds: candidate.backgrounds as RoleplayCards['backgrounds'],
    relationships: candidate.relationships as RoleplayCards['relationships'],
    genres: candidate.genres as RoleplayCards['genres'],
  }
}

export async function roleplayStart(input: unknown): Promise<RoleplayResult> {
  const active = getState().game
  if (active?.status === 'playing') return { ok: true, view: roleplayStatus() }
  if (starting) return { ok: false, error: '开场正在生成，请稍等' }
  const cards = validateCards(input)
  if (!cards) return { ok: false, error: '卡牌组合无效，请重新抽卡' }
  const character = getCharacter()
  if (!character) return { ok: false, error: '角色尚未注册，打开应用后再试一次' }

  // 上一局已结束时它早已写入历史存档，这里立刻从当前对局清掉。
  // 否则开场生成的几十秒里 status 仍返回旧的 ended 局，前端会停在旧结局页，
  // 看起来就像“重新开局一直失败”。
  if (active) {
    getState().game = null
    persist()
  }
  starting = true
  genError = null
  // 开场生成要几十秒，同步等待会被代理/浏览器掐断连接（Safari 表现为 Load failed），
  // 所以立即返回 pending 状态，让前端轮询接回结果
  void runOpening(character, cards)
  return { ok: true, view: roleplayStatus() }
}

async function runOpening(character: CharacterPayload, cards: RoleplayCards): Promise<void> {
  try {
    const id = randomUUID()
    const setup = await generateJson<GeneratedOpening>(
      await buildOpeningMessages(character, cards),
      validateRoleplayOpening,
    )
    const now = Date.now()
    const game: RoleplayGame = {
      id,
      cards,
      userRole: setup.userRole,
      charRole: setup.charRole,
      premise: setup.premise,
      round: 1,
      status: 'playing',
      current: {
        scene: setup.scene,
        prompt: setup.prompt,
        userOptions: setup.userOptions,
        charMove: null,
      },
      turns: [],
      ending: null,
      roast: null,
      startedAt: now,
      endedAt: null,
    }
    gameStart('roleplay', { cards, maxRounds: MAX_TURNS }, now)
    getState().game = game
    persist()
  } catch (e) {
    genError = failureMessage(e)
  } finally {
    starting = false
  }
}

export async function roleplayChoose(choice: unknown, expectedRound: unknown): Promise<RoleplayResult> {
  const game = getState().game
  if (!game || game.status !== 'playing') return { ok: false, error: '当前没有进行中的 AU 故事' }
  if (expectedRound !== game.round) return { ok: false, error: '这一幕已更新，请按当前剧情重新选择' }
  if (!Number.isInteger(choice) || (choice as number) < 0 || (choice as number) >= game.current.userOptions.length) {
    return { ok: false, error: '这个选项无效，请重新选择' }
  }
  if (queues.has(game.id)) return { ok: false, error: '这一幕还在生成中，请稍等' }

  queues.add(game.id)
  genError = null
  // 同上：整回合生成放在后台跑，接口立刻返回 pending，前端轮询接回
  void runChoose(game, choice as number)
  return { ok: true, view: roleplayStatus() }
}

async function runChoose(game: RoleplayGame, choice: number): Promise<void> {
  try {
    const character = getCharacter()
    if (!character) throw new Error('角色尚未注册，暂时无法继续')
    const roundType = roundTypeFor(game.round)
    const userChoice = game.current.userOptions[choice]
    // 只有对撞轮才有暗选；其余轮型他的行动直接写进 beat
    const charChoice = roundType === 'clash' && game.current.charOptions
      ? game.current.charOptions[game.current.charChoice ?? 0]
      : null
    const nextRound = game.round + 1
    if (nextRound > MAX_TURNS) {
      const ending = await generateJson<GeneratedEnding>(
        await buildEndingMessages(character, game, userChoice),
        validateRoleplayEnding,
      )
      game.turns.push({
        round: game.round,
        type: roundType,
        prompt: game.current.prompt,
        userChoice,
        charChoice,
        beat: ending.beat,
      })
      game.ending = ending.ending
      game.roast = ending.roast
      game.status = 'ended'
      game.endedAt = Date.now()
      gameEnd('roleplay', 'draw', { rounds: game.round, premise: game.premise }, game.endedAt)
      persist()
      archiveRoleplayGame(toPublicGame(game))
      return
    }

    const nextType = roundTypeFor(nextRound)
    const turn = await generateJson<GeneratedTurn>(
      await buildTurnMessages(character, game, userChoice, charChoice, nextRound, nextType),
      (value): value is GeneratedTurn => validateRoleplayTurn(value, nextType),
    )
    game.turns.push({
      round: game.round,
      type: roundType,
      prompt: game.current.prompt,
      userChoice,
      charChoice,
      beat: turn.beat,
    })
    game.round = nextRound
    game.current = {
      scene: turn.nextScene,
      prompt: turn.prompt,
      userOptions: turn.userOptions,
      charOptions: nextType === 'clash' ? turn.charOptions : undefined,
      charChoice: nextType === 'clash' ? turn.charChoice : undefined,
      charMove: nextType === 'char' ? (turn.charMove ?? null) : null,
    }
    persist()
  } catch (e) {
    genError = failureMessage(e)
  } finally {
    queues.delete(game.id)
  }
}

export async function roleplayEnd(): Promise<RoleplayResult> {
  const game = getState().game
  if (!game || game.status !== 'playing') return { ok: false, error: '当前没有进行中的 AU 故事' }
  if (queues.has(game.id)) return { ok: false, error: '这一幕还在生成中，请稍等' }

  queues.add(game.id)
  genError = null
  void runEnd(game)
  return { ok: true, view: roleplayStatus() }
}

async function runEnd(game: RoleplayGame): Promise<void> {
  try {
    const character = getCharacter()
    if (!character) throw new Error('角色尚未注册，暂时无法收尾')
    const ending = await generateJson<GeneratedEnding>(
      await buildEndingMessages(character, game, null),
      validateRoleplayEnding,
    )
    game.ending = ending.ending
    game.roast = ending.roast
    game.status = 'ended'
    game.endedAt = Date.now()
    gameEnd('roleplay', 'quit', { rounds: game.round, early: true, premise: game.premise }, game.endedAt)
    persist()
    archiveRoleplayGame(toPublicGame(game))
  } catch (e) {
    genError = failureMessage(e)
  } finally {
    queues.delete(game.id)
  }
}

/**
 * AU 的每一幕都是长 JSON（开场要写场景 + 三个选项，结局要写正文 + 吐槽），
 * 上游经常要跑一分多钟。网关对 'now' 默认只给 45 秒，一超时就重试、
 * 再超时就被外层掐断，用户只看到「调用方取消」这种看不懂的内部词，
 * 表现就是「重新开局一直失败」。这里显式放宽单次超时，交给网关自己判超时。
 */
const GEN_TIMEOUT_MS = Number(process.env.ROLEPLAY_GEN_TIMEOUT_MS ?? 120_000)

async function generateJson<T>(
  messages: ChatMessage[],
  validate: (value: unknown) => value is T,
): Promise<T> {
  const attempts: typeof messages = [...messages]
  let lastError = '生成的剧情格式不正确，请重试'
  for (let attempt = 0; attempt < 2; attempt++) {
    let raw: string
    try {
      raw = (
        await complete({
          temperature: 0.9,
          messages: attempts,
          priority: 'now',
          label: 'AU 角色扮演',
          timeoutMs: GEN_TIMEOUT_MS,
        })
      ).content
    } catch (error) {
      // 上游超时/取消由网关判定，换成玩家看得懂的话，别再漏出「调用方取消」
      if (error instanceof LlmCancelledError || (error instanceof Error && error.name === 'AbortError')) {
        throw new LlmError('剧情生成超时了，请重新选择再试', 504)
      }
      throw error
    }
    let value: unknown
    try {
      value = parseRoleplayJson(raw)
    } catch {
      lastError = '生成的剧情格式不正确，请重试'
      attempts.push(
        { role: 'assistant', content: raw.slice(0, 2000) },
        { role: 'user', content: '上一条输出不是合法 JSON。请只输出要求的 JSON 对象，不要任何解释或代码围栏。' },
      )
      continue
    }
    if (!validate(value)) {
      lastError = '生成的剧情内容不完整，请重试'
      attempts.push(
        { role: 'assistant', content: raw.slice(0, 2000) },
        { role: 'user', content: '上一条输出缺少必需字段或字段格式不对。请重新只输出完整、合法的 JSON 对象。' },
      )
      continue
    }
    return value
  }
  throw new LlmError(lastError)
}

function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max
}

function isOptions(value: unknown): value is string[] {
  return Array.isArray(value) && value.length === 3 && value.every((item) => isText(item, 60))
}

function isChoice(value: unknown, options: unknown): value is number {
  return Number.isInteger(value) && typeof value === 'number' && Array.isArray(options) &&
    value >= 0 && value < options.length
}

export function validateRoleplayOpening(value: unknown): value is GeneratedOpening {
  if (!value || typeof value !== 'object') return false
  const o = value as Partial<GeneratedOpening>
  return isText(o.userRole, 60) && isText(o.charRole, 60) && isText(o.premise, 220) &&
    isText(o.scene, 350) && isText(o.prompt, 120) && isOptions(o.userOptions)
}

/** 校验下一幕的结构：char 轮必须有明牌行动，clash 轮必须有暗选三选项 */
export function validateRoleplayTurn(value: unknown, nextType: RoleplayRoundType): value is GeneratedTurn {
  if (!value || typeof value !== 'object') return false
  const o = value as Partial<GeneratedTurn>
  if (!isText(o.beat, 350) || !isText(o.nextScene, 350) || !isText(o.prompt, 120) || !isOptions(o.userOptions)) {
    return false
  }
  if (nextType === 'char') return isText(o.charMove, 80)
  if (nextType === 'clash') return isOptions(o.charOptions) && isChoice(o.charChoice, o.charOptions)
  return true
}

export function validateRoleplayEnding(value: unknown): value is GeneratedEnding {
  if (!value || typeof value !== 'object') return false
  const o = value as Partial<GeneratedEnding>
  return isText(o.beat, 350) && isText(o.ending, 500) && isText(o.roast, 220)
}

const ROUND_TYPE_NOTES: Record<RoleplayRoundType, string> = {
  user: '你出招轮：她先行动，你在剧情里接招即可，不需要预先声明自己的行动。',
  char: '他出招轮：你先行动且行动对玩家公开，玩家只能从三个反应选项里选一个来回应你。',
  clash: '对撞轮：你和玩家各自暗选三个选项中的一个，双方行动同时揭晓、互相碰撞。',
  final: '收尾轮：由系统单独生成结局。',
}

/** 人称规范：叙述里玩家=“你”、char=第三人称，避免模型扮演 char 时滑进第一人称 */
export const POV_RULE = [
  '人称铁律（必须遵守）：',
  '- 叙述文本（scene/nextScene/beat/ending）：玩家一律称“你”；你扮演的角色一律用第三人称（“他”或角色名），全文禁止用“我”指代该角色；',
  '- charMove：界面显示在“他的行动”标签下，动词开头（如“扣住你的腰把你按回内壁”），禁止出现“我”，提到玩家用“你”；',
  '- userOptions：界面自动加“你”前缀，动词开头，禁止出现“我”；',
  '- charOptions/charChoice：界面自动加“他”前缀，动词开头，禁止出现“我”，也不要重复写“他”，提到玩家用“你”；',
  '- 引号内的对话台词不受以上限制；roast（戏外吐槽）用你本人第一人称口吻，不受限制。',
].join('\n')

function describeTurn(turn: RoleplayTurn): string {
  const her = `她选「${turn.userChoice}」`
  const him = turn.charChoice ? `；他选「${turn.charChoice}」` : ''
  return `第${turn.round}轮：${her}${him}。结果：${turn.beat}`
}

/**
 * 三个生成器（开场 / 推进 / 收尾）共用的 system 头。
 * 以前每处都手写 persona + style，绕开了装配器：AU 里他其实不知道你们之间的底稿，
 * 也不知道她最近在忙什么，好感度还得自己拼进去。现在统一走 character 场景。
 * 检索查询用本局设定，而不是「她昨天聊了什么」—— AU 是另一个世界。
 */
async function roleplayHead(
  character: NonNullable<ReturnType<typeof getCharacter>>,
  query: string,
): Promise<string> {
  const { blocks } = await assembleContext('character', {
    scene: 'character',
    payload: { ...character, query },
  })
  return blocks.join('\n\n')
}

async function buildOpeningMessages(character: NonNullable<ReturnType<typeof getCharacter>>, cards: RoleplayCards) {
  const background = findCard('backgrounds', cards.backgrounds)
  const relationship = findCard('relationships', cards.relationships)
  const genre = findCard('genres', cards.genres)
  return [
    {
      role: 'system' as const,
      content: [
        await roleplayHead(
          character,
          `角色扮演 ${background.label} ${relationship.label} ${genre.label} ${background.detail} ${relationship.detail} ${genre.detail}`,
        ),
        `你在一款 AU 短篇角色扮演游戏里扮演指定角色。角色保留原本人格底色，但身份、世界和关系服从本局设定。好感度 ${currentAffection().score}/100，心情${currentAffection().mood}。`,
        `背景卡：${background.label}（${background.detail}）。关系卡：${relationship.label}（${relationship.detail}）。类型卡：${genre.label}（${genre.detail}）。`,
        `这是最多 ${MAX_TURNS} 轮的互动短篇，不是解谜，不设标准答案，不允许无限延伸。轮型固定：第1轮她出招你接招；第2轮你出招且明牌、她选反应；第3轮双方暗选对撞；第4轮收尾结局。`,
        `现在是第1轮（${ROUND_TYPE_NOTES.user}）`,
        POV_RULE,
        '生成字段：userRole（玩家身份）、charRole（你的 AU 身份）、premise（当前危机/目标）、scene（开场场景）、prompt（本轮情境问题）、userOptions（玩家的三个具体行动）。',
        '要求：开场立即进入具体、有张力的危机；premise 和 scene 先明确写出本局会用到的关键人物、物品和限制；三个选项各自有戏剧性且没有明显正确答案，选项只能使用已建立的事实、物品和能力，不能突然发明设定；选项简短具体。内容非露骨、非血腥。只输出合法 JSON 对象。',
      ].join('\n'),
    },
    { role: 'user' as const, content: '抽卡结果已确定，请开始这一局。' },
  ]
}

function nextRoundFieldNotes(nextType: RoleplayRoundType): string {
  if (nextType === 'char') {
    return 'JSON 字段：beat（本轮结果，2-4 句）、nextScene（下一幕场景）、prompt（下一幕聚焦问题）、charMove（你在下一幕先出手的具体行动，一句话、对玩家公开）、userOptions（3 个玩家对 charMove 的具体反应）。下一幕不需要 charOptions/charChoice。'
  }
  if (nextType === 'clash') {
    return 'JSON 字段：beat（本轮结果，2-4 句）、nextScene（下一幕场景）、prompt（下一幕聚焦问题）、userOptions（3 个玩家行动）、charOptions（3 个你能做的行动）、charChoice（你预先选中的 charOptions 下标）。下一幕双方暗选对撞。'
  }
  return 'JSON 字段：beat（本轮结果，2-4 句）、nextScene（下一幕场景）、prompt（下一幕聚焦问题）、userOptions（3 个玩家行动）。下一幕是收尾轮，由系统单独生成结局。'
}

async function buildTurnMessages(
  character: NonNullable<ReturnType<typeof getCharacter>>,
  game: RoleplayGame,
  userChoice: string,
  charChoice: string | null,
  nextRound: number,
  nextType: RoleplayRoundType,
) {
  const transcript = game.turns.map(describeTurn)
  const her = `她选「${userChoice}」`
  const him = charChoice ? `；你预先选了「${charChoice}」` : ''
  return [
    {
      role: 'system' as const,
      content: [
        await roleplayHead(
          character,
          `角色扮演 ${game.charRole} ${game.userRole} ${game.premise} ${game.current.scene}`,
        ),
        `继续扮演 AU 身份「${game.charRole}」，玩家身份是「${game.userRole}」。`,
        `本局设定：${game.premise}。总共 ${MAX_TURNS} 轮；当前正在收束到第 ${nextRound} 轮，不要提前结束，也不要引入新设定推翻既有事实。`,
        `轮型固定：第1轮她出招你接招；第2轮你出招明牌、她选反应；第3轮双方暗选对撞；第4轮收尾结局。刚刚结束的是第 ${game.round} 轮（${ROUND_TYPE_NOTES[roundTypeFor(game.round)]}）下一幕是第 ${nextRound} 轮（${ROUND_TYPE_NOTES[nextType]}）`,
        POV_RULE,
        'beat 要忠实演绎本轮双方行动的直接后果：如果本轮有双方选择，必须写清它们如何互相影响，不允许写成互不相干的平行行动。局势必须逐步升级，不推翻既有事实，不新增能解决危机的关键道具。只输出合法 JSON。',
        nextRoundFieldNotes(nextType),
      ].join('\n'),
    },
    {
      role: 'user' as const,
      content: [
        `当前场景：${game.current.scene}`,
        `当前问题：${game.current.prompt}`,
        ...transcript,
        `第 ${game.round} 轮选择：${her}${him}。`,
        '请先写本轮演绎，再让局势自然升级到下一轮。',
      ].join('\n'),
    },
  ]
}

async function buildEndingMessages(
  character: NonNullable<ReturnType<typeof getCharacter>>,
  game: RoleplayGame,
  userChoice: string | null,
) {
  const transcript = game.turns.map(describeTurn)
  const finalChoice = userChoice
    ? [`最后一轮（收尾轮，她出招收尾）她选「${userChoice}」。`]
    : ['玩家选择提前收束，请根据已发生的剧情给出自然结局，不要惩罚玩家。']
  return [
    {
      role: 'system' as const,
      content: [
        await roleplayHead(
          character,
          `角色扮演 ${game.charRole} ${game.userRole} ${game.premise} ${game.current.scene}`,
        ),
        `你在 AU 故事中扮演「${game.charRole}」，玩家是「${game.userRole}」。`,
        POV_RULE,
        '现在必须结束故事，不能留悬念要求继续，也不能提出下一幕。先给戏内高潮与明确结局，再给戏外的你本人一段轻松、具体、善意的吐槽。',
        'JSON 字段：beat（最后选择带来的戏内高潮，2-3 句）、ending（完整明确的结局，2-4 句）、roast（跳出角色，用日常口吻根据这局选择吐槽/点评，1-2 句）。只输出合法 JSON。',
      ].join('\n'),
    },
    {
      role: 'user' as const,
      content: [
        `AU：${game.premise}`,
        `当前场景：${game.current.scene}`,
        ...transcript,
        ...finalChoice,
      ].join('\n'),
    },
  ]
}

export function parseRoleplayJson(raw: string): unknown {
  const text = cleanReply(raw).trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')
  try {
    return JSON.parse(text) as unknown
  } catch {
    const candidate = extractJsonObject(text)
    if (!candidate) throw new Error('No JSON object found')
    return JSON.parse(candidate) as unknown
  }
}

/** 从可能夹带说明文字的输出里抠出第一个花括号配平的 JSON 对象 */
function extractJsonObject(text: string): string | null {
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}
