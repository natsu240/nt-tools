import type { EngineInterface } from 'claude-code'
import { orcaAgentDenial } from '../guard-bash/git-rules'
import { shellQuote } from '../shell/command'
import { WAITING } from '../shell/goal'
import { agentLaunched } from '../shell/orca'
import { run } from '../shell/process'
import { localConfig, mainRoot, worktreeRoot } from '../shell/repo'
import { stripQuoted } from '../shell/strip'
import { parseArgs } from '../shell/worktree-args'

export type HandoffSkill = 'plan' | 'implement'

export type HandoffArgs = {
  skill: HandoffSkill
  /** Issue の URL。 */
  target: string
  cwd: string
  /** 起動先のワークツリー。省くと今のワークツリー。 */
  worktree?: string
  /** 自分のタブを閉じる。 */
  closeSelf?: boolean
  /** 新しいワークツリーを作って起動する（計画用の子カード）。 */
  newWorktree?: { issue?: number; label?: string }
}

const EXTRA: Record<HandoffSkill, string> = {
  plan: '最初に目的と成功条件を確かめてから対象のコードを調べ、ゴールの達成が左右される分岐だけをユーザーに1問ずつ確認しろ。計画の確定にはユーザーの承認を取れ',
  implement: '計画は対象に全部書いてある。実装着手は既に承認されている',
}

const STOPPED =
  'マージを止める理由をユーザーに報告して判断を求めたとき、skill が求めるユーザーの承認・deep-review の結果を待って止まったとき、検査で止まって報告したときも満たしたとする'

/** 引き継いだ Claude に送る /goal の条件。reviewer を付けないリポジトリはマージ後の deploy-watch まで書くが、最初の結果待ちで満たされて外れる。それ以外は PR の作成までにする。 */
async function handoffGoal($: EngineInterface, skill: HandoffSkill, cwd: string): Promise<string | undefined> {
  if (skill !== 'implement') return undefined
  if ((await localConfig($, cwd)).pr?.noReviewer === true) {
    return `PR をマージし、計画の「検証・完了条件」に残っていた未完の項目を deploy-watch で全部消化した（deploy が無いリポジトリでは確かめるか、チェックボックスを外して小見出し「マージ後に確かめること」に残し、未完が無ければワークツリーを畳んだ）。${STOPPED}。reviewer の Approve を待つと報告して止まったとき、デプロイの失敗や判断が要る点をユーザーに報告したときも満たしたとする。${WAITING}`
  }
  return `PR を作成した。${STOPPED}`
}

const HEAD = 'まず Skill ツールで `nt-developer:'
/** 引き継ぎ文の1行目に当たる。 */
export const HANDOFF_HEAD = new RegExp(`^${HEAD}`)
const GOAL_LINE = '- 完了条件: '

/** 引き継ぎ文。1行目は書き換えるな（--agent 付きの orca worktree create の確認が、計画用の子カードをこの1行目で見分ける）。goal は受け取った側の mod が /goal に張る（handoffGoalOf）。 */
export function handoffPrompt(skill: HandoffSkill, target: string, goal?: string): string {
  return [
    `${HEAD}${skill}\` を起動しろ。対象は ${target} だ。`,
    '',
    '- **お前は Orca が用意したワークツリー（または本体のチェックアウト）の中で動いている。** 今いるディレクトリでそのまま作業しろ。自分で `orca worktree create` も `git worktree add` も `gh issue develop` も叩くな',
    `- ${EXTRA[skill]}`,
    '- リポジトリ側の検査（テスト・skill の検査・バージョンの上げ忘れ）で止まったら、迂回せずに中身を直せ',
    ...(goal === undefined ? [] : [`${GOAL_LINE}${goal}`]),
  ].join('\n')
}

/** handoffPrompt で作った引き継ぎ文なら、その完了条件。 */
export function handoffGoalOf(text: string): string | undefined {
  if (!HANDOFF_HEAD.test(text)) return undefined
  return text
    .split('\n')
    .find(line => line.startsWith(GOAL_LINE))
    ?.slice(GOAL_LINE.length)
}

/** 工程を同じセッションで続けるリポジトリか（CLAUDE.md に一気通貫と明記、または本体の claude.local.json の skipConfirm.sessionSplit）。 */
export async function isOneSession($: EngineInterface, cwd: string): Promise<boolean> {
  if ((await localConfig($, cwd)).skipConfirm?.sessionSplit === true) return true
  const root = (await worktreeRoot($, cwd)) ?? (await mainRoot($, cwd))
  if (root === undefined) return false
  const claudeMd = await $.fs.read(`${root}/CLAUDE.md`).catch(() => '')
  return /1セッションで通せ|一気通貫で進めろ/.test(claudeMd)
}

function parsed(stdout: string): Record<string, unknown> {
  try {
    return (JSON.parse(stdout) as { result?: Record<string, unknown> }).result ?? {}
  } catch {
    return {}
  }
}

/**
 * 次の工程の Claude を Orca の Chat/CLI の設定どおりに新しいタブ（newWorktree なら新しいワークツリー）で起動する。closeSelf なら自分のタブを結果を返した後に閉じる。
 *
 * 一気通貫のリポジトリでは起動せず、同じセッションで進めるよう返す。
 */
export async function startHandoff($: EngineInterface, args: HandoffArgs): Promise<{ ok: boolean; message: string }> {
  if (args.newWorktree === undefined && (await isOneSession($, args.cwd))) {
    return { ok: false, message: 'このリポジトリは工程を同じセッションで進める運用だ。引き継がず、このセッションで次の工程へ進め' }
  }
  const prompt = handoffPrompt(args.skill, args.target, await handoffGoal($, args.skill, args.cwd))

  if (args.newWorktree !== undefined) {
    // プロジェクトの mod が worktree_args の入力を書き換えられるよう、関数を直接呼ばずツールとして呼ぶ。
    const wt = await $.tool.call({ tool: 'mcp__nt-developer__worktree_args', ...args.newWorktree } as never)
    if (wt.deny !== undefined) return { ok: false, message: wt.deny }
    const argv = ['orca', 'worktree', 'create', ...parseArgs(String(wt.result)), '--agent', 'claude', '--prompt', prompt, '--json']
    const command = argv.map(a => (/^[A-Za-z0-9_./:=@#-]+$/.test(a) ? a : shellQuote(a))).join(' ')
    const refused = await orcaAgentDenial($, { command, stripped: stripQuoted(command), cwd: args.cwd })
    if (refused !== undefined) return { ok: false, message: refused }
    const created = await run($, argv)
    const path = (parsed(created.stdout).worktree as { path?: string } | undefined)?.path
    if (path === undefined) return { ok: false, message: `ワークツリーを作れなかった。出力:\n${created.stdout}${created.stderr}` }
    return { ok: true, message: `ワークツリーを作って ${args.skill} を起動させた: ${path}` }
  }

  const worktree = args.worktree ?? (await worktreeRoot($, args.cwd))
  if (worktree === undefined) return { ok: false, message: '起動先のワークツリーを決められない。worktree で渡せ' }
  const result = await run($, ['orca', 'agent', 'launch', '--agent', 'claude', '--worktree', `path:${worktree}`, '--prompt', prompt, '--json'])
  const launch = parsed(result.stdout)
  if (!agentLaunched(launch)) return { ok: false, message: `Claude を起動できなかった。自分のタブは閉じない。出力:\n${result.stdout}${result.stderr}` }
  const notes = [`引き継いだ: ${launch.outcome.handle}（${worktree}）`]
  const self = await $.env.get('ORCA_TERMINAL_HANDLE')
  if (args.closeSelf === true && self) {
    $.clock.after(1, () => void run($, ['orca', 'terminal', 'close', '--terminal', self, '--tab', '--json']))
    notes.push('このタブは閉じる。これ以上の操作はするな')
  } else {
    notes.push(`${args.skill} の作業はこのタブで続けるな`)
  }
  return { ok: true, message: notes.join('\n') }
}
