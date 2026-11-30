import type { EngineInterface, Register, TurnCompleteInput } from 'claude-code'
import { AGENT_NAMES, answers, cancelledAgents, registerAgent } from './agents'
import { reviewApp, type AppToolInput } from './app-tool'
import { loginList, notePostCommand, runAuto } from './auto'
import { applyDecisions, loadRecord, recordPath, saveRecord, stateDir } from './record'
import { runReview, type ReviewOutcome } from './run'
import { gh } from '../shell/process'
import { toast } from '../shell/chat-ui'
import { rememberDeepReviewDecided } from '../judgment-gate/register'
import { DEEP_REVIEW_QUESTION } from '../judgment-gate/rules'

const REVIEW_TOOL_NAME = 'mcp__nt-developer__deep_review'
const DECIDE_TOOL_NAME = 'mcp__nt-developer__deep_review_decide'
const RUN_TOOL_NAME = 'mcp__nt-developer__deep_review_run'
const APP_TOOL_NAME = 'mcp__nt-developer__review_app'

/** 登録に使う短い名前（`mcp__<プラグイン名>__` を除いた部分）。 */
const shortName = (full: string): string => full.split('__').at(-1) ?? full

type ReviewInput = { target?: string; base_branch?: string; unattended?: boolean; auto?: boolean; authors?: unknown; exclude_authors?: unknown; stop?: boolean }
type DecideInput = { record_key?: string; decisions?: { id?: string; decision?: string; reason?: string }[]; questions?: { id?: string; question?: string }[] }

const ADOPT = '採用する'
const WITHDRAW = '取り下げる'

/** `/deep-review` の引数（`[対象] [--base <ブランチ>] [--unattended] [--auto] [--stop]`）を読む。 */
export function parseCommandArgs(args: string): ReviewInput {
  const words = args.trim().split(/\s+/).filter(Boolean)
  const input: ReviewInput = {}
  for (let i = 0; i < words.length; i++) {
    const w = words[i] ?? ''
    if (w === '--unattended') input.unattended = true
    else if (w === '--auto') input.auto = true
    else if (w === '--stop') input.stop = true
    else if (w === '--base') input.base_branch = words[++i] ?? ''
    else input.target = w
  }
  return input
}

type Decision = { id?: string; decision: string; answer?: string; reason?: string }

/** 画面の答えを採否にする。「採用する / 取り下げる」以外（「その他」の自由記述）は本文を answer に残す。 */
export function decisionOf(id: string | undefined, answer: string): Decision {
  if (answer === ADOPT) return { id, decision: 'adopted' }
  if (answer === WITHDRAW) return { id, decision: 'withdrawn' }
  return { id, decision: 'other', answer }
}

/** 1文の質問を1件ずつ AskUserQuestion の画面で聞き、採否にする。聞けなかったら undefined。 */
async function askDecisions($: EngineInterface, questions: { id?: string; question?: string }[]): Promise<Decision[] | undefined> {
  const decisions: Decision[] = []
  for (const q of questions) {
    const question = (q.question ?? '').trim()
    const answer = await $.ui.ask(/[?？]$/.test(question) ? question : `${question}\n採用する？`, [ADOPT, WITHDRAW]).catch(() => undefined)
    if (answer === undefined) return undefined
    decisions.push(decisionOf(q.id, answer))
  }
  return decisions
}

function decisionLabel(d: Decision): string {
  if (d.decision === 'adopted') return '採用'
  if (d.decision === 'withdrawn') return '取り下げ'
  return d.decision === 'other' ? `未決（ユーザーの答え: ${d.answer ?? ''}）` : '未決'
}

/** 採否を記録したあとにツールが返す本文。 */
export function decideResultText(path: string, updated: number, missing: string[], decisions: Decision[]): string {
  const other = decisions.filter(d => d.decision === 'other').map(d => d.id)
  const missingNote = missing.length > 0 ? `。記録に無い id: ${missing.join(', ')}` : ''
  const otherNote = other.length > 0 ? `。「採用する / 取り下げる」以外の答えだった id: ${other.join(', ')}（下のユーザーの答えを読んで採否を決め、decisions で記録しろ。答えから採否が読み取れないときだけ聞き直せ）` : ''
  const lines = decisions.map(d => `- ${d.id}: ${decisionLabel(d)}${d.reason ? `（${d.reason}）` : ''}`)
  return `採否を ${updated} 件記録した（${path}）${missingNote}${otherNote}\n${lines.join('\n')}`
}

async function decide($: EngineInterface, input: DecideInput): Promise<string> {
  const root = await $.session.root()
  const repo = (await gh($, root, ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'])).stdout.trim()
  if (!repo || !input.record_key) return '記録を特定できなかった（record_key と、作業フォルダの GitHub リポジトリが要る）'
  const home = (await $.env.get('HOME')) ?? ''
  const dir = stateDir(home, repo)
  const path = recordPath(dir, input.record_key)
  if (!(await $.fs.exists(path))) return `記録が無い: ${path}`
  const decisions: Decision[] = (input.decisions ?? []).map(d => ({ id: d.id, decision: d.decision ?? '', ...(d.reason ? { reason: d.reason } : {}) }))
  if ((input.questions ?? []).length > 0) {
    const asked = await askDecisions($, input.questions ?? [])
    if (asked === undefined) {
      return `この画面からは聞けなかった（無人の実行か、画面が閉じられた）。何も記録していない。各 question を AskUserQuestion で1件ずつ「採用する / 取り下げる」と聞き（metadata.source に ${DEEP_REVIEW_QUESTION} を入れろ）、結果を decisions に足して呼び直せ`
    }
    decisions.push(...asked)
  }
  const record = await loadRecord($, path, repo, input.record_key)
  const { updated, missing } = applyDecisions(record, decisions)
  await saveRecord($, path, record)
  return decideResultText(path, updated, missing, decisions)
}

function review($: EngineInterface, input: ReviewInput, signal: AbortSignal): Promise<ReviewOutcome> {
  if (input.auto) return runAuto($, DECIDE_TOOL_NAME, { only: loginList(input.authors), except: loginList(input.exclude_authors) }, signal)
  return runReview($, { target: input.target ?? '', baseBranch: input.base_branch ?? '', unattended: input.unattended === true, auto: false }, DECIDE_TOOL_NAME, signal)
}

/** 無人実行は結果を後から届ける先が無い（`claude -p` はターンが終わると終了する）ので、終わるまで待つ。 */
const runsInBackground = (input: ReviewInput): boolean => !input.unattended && !input.auto

/** 裏で走っているレビューの中止の合図。 */
const running = new Set<AbortController>()

function stopAll(): string {
  if (running.size === 0) return '走っている deep-review は無い'
  const count = running.size
  for (const control of running) control.abort('ユーザーが止めた')
  return `走っている deep-review を ${count} 件止めた`
}

/** 会話に届ける本文。結果のあとに、受け取ったモデルがやることの指示を続ける。 */
export function deliveryText(outcome: ReviewOutcome): string {
  return outcome.guide ? `${outcome.text}\n\n---\n\n${outcome.guide}` : outcome.text
}

type Pending = { input: ReviewInput; control: AbortController }

/** 起動役が deep_review_run に渡す key ごとの、裏で走らせるレビュー。 */
const pending = new Map<string, Pending>()

/** 起動役の agentId から、その起動役に渡した key。 */
const starterKeys = new Map<string, string>()

let sequence = 0

const STARTER_PROMPT = `deep-review の内部で使う。${RUN_TOOL_NAME} を依頼文の key で1回だけ呼び、返った1行をそのまま答えて終われ。`

/**
 * レビューを裏で始める。始められなかったら理由を返す。
 *
 * タイマーや hook が返った後に起動した agent のツール呼び出しには、このプラグインの hook が効かない（Claude Code 本体の仕様）。hook の中で起動役の agent を起動し、起動役が呼ぶ deep_review_run の hook の中でレビューを進める。
 */
async function startInBackground($: EngineInterface, input: ReviewInput): Promise<string | undefined> {
  const key = `${await $.clock.now()}-${++sequence}`
  const control = new AbortController()
  pending.set(key, { input, control })
  running.add(control)
  const starter = await registerAgent($, 'deep-review-starter', STARTER_PROMPT, 'low', 'haiku')
  const spawned = await $.agent.spawn({ subagentType: starter, prompt: `key: ${key}`, description: 'deep-review: 開始' })
  if (spawned.deny === undefined) {
    if (spawned.agentId) starterKeys.set(spawned.agentId, key)
    return undefined
  }
  pending.delete(key)
  running.delete(control)
  return `deep-review を裏で始められなかった: ${spawned.deny}`
}

/** 結果を会話に届ける。届ける前に止められていたら届けない。 */
async function deliver($: EngineInterface, outcome: ReviewOutcome, control: AbortController): Promise<void> {
  try {
    if (control.signal.aborted) return
    await $.prompt.submit({ text: deliveryText(outcome) }).catch((error: unknown) => void toast($, `deep-review の結果を会話に届けられなかった: ${String(error)}`))
  } finally {
    running.delete(control)
  }
}

/** 裏で走らせるレビューを最後まで進め、結果をプロンプトとして会話に届ける。stopAll で止めた回は届けない。 */
async function runPending($: EngineInterface, key: string | undefined, signal: AbortSignal): Promise<string> {
  const entry = key === undefined ? undefined : pending.get(key)
  if (key === undefined || entry === undefined) return `裏で走らせるレビューが無い: key=${key ?? ''}`
  pending.delete(key)
  const { input, control } = entry
  const forward = (): void => control.abort(signal.reason)
  signal.addEventListener('abort', forward, { once: true })
  try {
    const outcome = control.signal.aborted
      ? undefined
      : await review($, input, control.signal).catch((error: unknown): ReviewOutcome => ({ text: `deep-review が失敗した: ${String(error)}`, guide: '', done: false }))
    if (outcome === undefined || control.signal.aborted) {
      running.delete(control)
      return 'deep-review を止めた'
    }
    // tool.call の hook の中からは prompt.submit を呼べないので、hook が返った後に届ける。
    $.clock.after(1, () => void deliver($, outcome, control))
    return 'deep-review が終わった。結果は会話に届く'
  } finally {
    signal.removeEventListener('abort', forward)
  }
}

/** 起動役のターンの終わりに、deep_review_run を呼ばずに終わった回の失敗を会話に届ける。起動役以外の agent では何もしない。 */
export async function settleStarter($: EngineInterface, e: TurnCompleteInput): Promise<void> {
  const key = e.agentId === undefined ? undefined : starterKeys.get(e.agentId)
  if (e.agentId === undefined || key === undefined) return
  starterKeys.delete(e.agentId)
  answers.delete(e.agentId)
  const entry = pending.get(key)
  if (entry === undefined) return
  pending.delete(key)
  await deliver($, { text: `deep-review を始められなかった: 起動役の agent がレビューを始めずに終わった（${e.reason}）`, guide: '', done: false }, entry.control)
}

/** セッションの開始時に `/deep-review` と4つのツールを登録する。 */
export async function startDeepReview($: EngineInterface): Promise<void> {
  await $.command.register({ name: 'deep-review', description: '差分をレビューする（Claude 1本・検証1本）', argumentHint: '[PR番号|Issue番号|計画書.md] [--base <ブランチ>] [--auto] [--stop]' })
  await $.tool.register({
    name: shortName(REVIEW_TOOL_NAME),
    description: '差分をレビューし、「ユーザーに聞く」（自分の変更では「計画を根拠に採否を決める」、auto では「作者に確認」）「却下」「自動で採用」に分けた結果を出す。すぐ返り、レビューは裏で進み、終わると結果がプロンプトとして会話に届く（無人実行・auto は終わるまで待って結果を返す）。target は PR 番号・Issue 番号・計画書（.md）のパス、省略で手元の変更。PR 番号なら本体以外の作業フォルダの Orca のカードを PR に紐づけて in-review にする。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        base_branch: { type: 'string', description: '手元の変更の比較元。省くとワークツリーを作ったときの元ブランチ、無ければ claude.local.json の worktree.baseBranch を使う。候補が複数あると言われたときだけ渡す' },
        unattended: { type: 'boolean', description: '無人実行のとき true' },
        auto: { type: 'boolean', description: '自動レビューの登録から呼ぶときだけ true。レビュー依頼が来ている PR を選んで切り替え、失敗・警告を Orca の bot に知らせ、PR への投稿の案内を返し、本体と同じ名前のイメージをビルドするワークツリーには Orca の準備の処理を走らせてから立ち上げ、立ち上げたアプリのコンテナ・ボリューム・本体と共有しないビルドしたイメージを消して作業フォルダのワークツリーを畳む' },
        authors: { type: 'string', description: 'auto のときだけ使う。カンマ区切りの GitHub の login で、この人たちが作った PR だけを選ぶ' },
        exclude_authors: { type: 'string', description: 'auto のときだけ使う。カンマ区切りの GitHub の login で、この人たちが作った PR を選ばない' },
        stop: { type: 'boolean', description: 'true で、裏で走っている deep-review を止める（ほかの引数は見ない）' },
      },
    },
    isDeferred: false,
  })
  await $.tool.register({
    name: shortName(DECIDE_TOOL_NAME),
    description: 'deep-review の指摘の採否を記録する。decisions はそのまま記録し、questions は1件ずつユーザーに「採用する / 取り下げる」を聞いて記録する。両方渡してよい。',
    inputSchema: {
      type: 'object',
      required: ['record_key'],
      properties: {
        record_key: { type: 'string' },
        questions: {
          type: 'array',
          description: '「ユーザーに聞く」の指摘ごとの、どの指摘かが分かる1文の質問文。指摘の説明は呼ぶ前に本文に出し、質問文に入れるな',
          items: { type: 'object', required: ['id', 'question'], properties: { id: { type: 'string' }, question: { type: 'string' } } },
        },
        decisions: {
          type: 'array',
          items: { type: 'object', required: ['id', 'decision'], properties: { id: { type: 'string' }, decision: { type: 'string', enum: ['adopted', 'withdrawn'] }, reason: { type: 'string', description: 'Claude が採否を決めた理由' } } },
        },
      },
    },
  })
  await $.tool.register({
    name: shortName(APP_TOOL_NAME),
    description:
      '自動返信で、直したと言われた画面の挙動を確かめるためにアプリを立ち上げる。start は今の使い捨てワークツリーを PR の最新コミットへ切り替え、deep-review と同じくイメージ名を分けて docker compose で立ち上げ、アプリの状態・画面操作の決まり・画像と動画の保存先を返す（本体のチェックアウト・未コミットの変更がある作業フォルダでは拒む）。stop はコンテナ・ボリューム・本体と共有しないビルドしたイメージを消す。次の PR へ移る前と終わる前に stop で呼べ。',
    inputSchema: { type: 'object', required: ['action'], properties: { action: { type: 'string', enum: ['start', 'stop'] }, pr: { type: 'number', description: 'start で渡す PR の番号' } } },
    isDeferred: true,
  })
  await $.tool.register({
    name: shortName(RUN_TOOL_NAME),
    description: 'deep-review の内部で使う。呼ぶな。',
    inputSchema: { type: 'object', required: ['key'], properties: { key: { type: 'string' } } },
    isDeferred: true,
  })
}

/** deep-review が起動した agent のターンの終わりに、答えを拾う（中止した agent の答えは捨てる）。 */
export function rememberAnswer(e: TurnCompleteInput): void {
  if (!e.agentId || cancelledAgents.delete(e.agentId)) return
  answers.set(e.agentId, { answer: e.answer, usage: e.usage, reason: e.reason === 'answer' ? '' : `agent が ${e.reason} で終わった` })
}

export const register: Register = on => {

  on('agent.offer', ($, e, next) => (AGENT_NAMES.some(n => e.agent === `${$.plugin.name}:${n}`) ? { isOffered: false } : next(e)))

  on('tool.call', { tool: REVIEW_TOOL_NAME }, async ($, e, next) => {
    const input = e as unknown as ReviewInput
    if (input.stop) return { result: stopAll() }
    if (runsInBackground(input)) {
      const failed = await startInBackground($, input)
      return { result: failed ?? 'deep-review を裏で始めた。終わると結果がプロンプトとしてこの会話に届く。待つ間もユーザーとの会話を続けろ。止めるよう頼まれたら stop: true で呼べ。' }
    }
    const outcome = await review($, input, next.signal)
    return outcome.guide && (input.auto || !input.unattended) ? { result: outcome.text, context: [outcome.guide] } : { result: outcome.text }
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny === undefined && result.isError !== true) notePostCommand(e.command)
    return result
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: DECIDE_TOOL_NAME }, async ($, e) => {
    if (e.agentId === undefined) await rememberDeepReviewDecided($)

    return { result: await decide($, e as unknown as DecideInput) }
  })

  on('tool.call', { tool: APP_TOOL_NAME }, async ($, e) => ({ result: await reviewApp($, e as unknown as AppToolInput) }))

  on('tool.call', { tool: RUN_TOOL_NAME }, async ($, e, next) => ({ result: await runPending($, (e as unknown as { key?: string }).key, next.signal) }))

  on('command.run', { command: 'deep-review' }, async ($, e, next) => {
    const input = parseCommandArgs(e.args)
    if (input.stop) return { text: stopAll(), exitCode: 0 }
    if (runsInBackground(input)) {
      const failed = await startInBackground($, input)
      return failed ? { text: failed, exitCode: 1 } : { text: 'deep-review を裏で始めた。終わると結果がこの会話に届く。止めるときは /deep-review --stop', exitCode: 0 }
    }
    const outcome = await review($, input, next.signal)
    if (outcome.guide && !input.unattended) $.clock.after(1, () => void $.prompt.submit({ text: outcome.guide }))
    return { text: outcome.text, exitCode: outcome.done ? 0 : 1 }
  })
}
