import type { EngineInterface } from 'claude-code'
import { hasLocalChanges, removeWorktree } from '../shell/orca'
import { planSectionText } from '../shell/plan-section'
import { gh } from '../shell/process'
import { findPlan, localConfig, mainRoot, readPlan, worktreeRoot } from '../shell/repo'
import { currentTurn } from '../shell/turn'
import { toast } from '../shell/chat-ui'

/** 計画の「検証・完了条件」の節（「マージ前に Claude が実行する作業」を除く）の、未完のチェックボックスの数。 */
export function openVerificationItems(body: string): number {
  const open = (heading: string) => (planSectionText(body, name => name.startsWith(heading))?.match(/^[ \t]*- \[ \]/gm) ?? []).length
  return open('検証・完了条件') - open('マージ前に Claude が実行する作業')
}

/**
 * PR をマージした後に、デプロイ後にしか確かめられない作業が残っていれば同じセッションで deploy-watch を起動させ、残っていなければワークツリーを畳む。Claude に届ける文を返す。
 *
 * 作成者が自分でなければ deploy-watch は起動しない（デプロイ後の確認は作成者側の作業）。本体の claude.local.json に deploy が無いリポジトリでも起動せず、未完の項目をそのターンで片付けさせて畳む。CLAUDE.local.md が deploy-watch の起動条件を書いていれば、判定は Claude に任せる。
 */
export async function judgeAfterMerge($: EngineInterface, cwd: string, pr: number, viaPrompt: boolean): Promise<string> {
  const root = await worktreeRoot($, cwd)
  const main = await mainRoot($, cwd)
  if (root === undefined || main === undefined) return `PR #${pr} をマージした。ワークツリーを特定できなかったので、マージ後の判定はしていない。`
  const author = (await gh($, root, ['pr', 'view', String(pr), '--json', 'author', '--jq', '.author.login'], 30_000)).stdout.trim()
  const me = (await gh($, root, ['api', 'user', '--jq', '.login'], 30_000)).stdout.trim()
  const mine = author !== '' && author === me
  const plan = await findPlan($, root)
  const body = plan === undefined ? undefined : await readPlan($, plan)
  const open = body === undefined ? 0 : openVerificationItems(body)
  const localRule = (await $.fs.read(`${main}/CLAUDE.local.md`).catch(() => '')).includes('deploy-watch')

  if (mine && localRule) {
    return `PR #${pr} をマージした。本体の CLAUDE.local.md に deploy-watch の起動条件がある。その条件を読み、当たればこのセッションで Skill ツールの nt-developer:deploy-watch を起動しろ。当たらず、計画の「検証・完了条件」の未完（${open} 件）も0件ならワークツリーを畳め。`
  }
  const deploys = (await localConfig($, root)).deploy !== undefined
  if (mine && open > 0 && plan !== undefined && deploys) {
    const target = `#${plan.number}`
    return `PR #${pr} をマージした。計画の「検証・完了条件」に未完が ${open} 件ある。このセッションで Skill ツールの nt-developer:deploy-watch を対象 ${target} で起動し、未完の項目を消化しろ。ワークツリーは畳まない。`
  }
  const settle = mine ? settleOpenItems(open) : ''
  if (root === main) return `PR #${pr} をマージした。デプロイ後に残る作業は無い（本体でのマージなので、ワークツリーの後始末は済んでいる）。${settle}`
  if (await hasLocalChanges($, root)) return `PR #${pr} をマージした。デプロイ後に残る作業は無いが、${root} に未コミットの変更が残っているので畳まなかった。${settle}中身をユーザーに報告しろ。`
  // 知らせを入力で送るときは、知らせのターンが始まるまで畳まない（foldAtNoticeTurn が付け直す）。ツールの結果に載せるときは次のターンが終わるまで待つ。
  pendingFold = { root, main, afterTurn: viaPrompt ? Infinity : (await currentTurn($)).index + 1 }
  return `PR #${pr} をマージした。デプロイ後に残る作業は無いので、このターンが終わったらこのワークツリー（${root}）を畳む。${settle}計画が実際の差分と合っているかを確かめ、合っていなければこのターンのうちに直せ。他の作業は始めるな。`
}

/** デプロイを持たないリポジトリで、「検証・完了条件」の未完をそのターンで片付けさせる文。未完が無ければ空。 */
function settleOpenItems(open: number): string {
  if (open === 0) return ''
  return `本体の claude.local.json に deploy が無いので deploy-watch は起動しない。計画の「検証・完了条件」の未完 ${open} 件は、今確かめられるものをこのターンのうちに確かめて - [x] にし、確かめられないものはチェックボックスを外し、何が起きたら何を見るかを添えて小見出し「マージ後に確かめること」に残せ。`
}

let pendingFold: { root: string; main: string; afterTurn: number } | undefined

/** マージ後の判定の結果を入力で送るときの先頭の文。 */
export const NOTICE_HEAD = 'マージの後始末と判定の結果:'

/** 知らせのターンが始まったら、畳む予定をそのターンの終わりに付け直す。この mod が送った入力のターンはターン番号を進めないので、今の番号に合わせる。 */
export async function foldAtNoticeTurn($: EngineInterface, text: string): Promise<void> {
  const fold = pendingFold
  if (fold === undefined || fold.afterTurn !== Infinity || !text.includes(NOTICE_HEAD)) return
  pendingFold = { ...fold, afterTurn: (await currentTurn($)).index }
}

/** マージ後の判定で畳むと決めたワークツリーを、メインのターンの終わりに畳む。自分のタブも一緒に閉じるので、ターンの途中では畳まない。 */
export async function foldAfterTurn($: EngineInterface): Promise<void> {
  const fold = pendingFold
  if (fold === undefined || (await currentTurn($)).index < fold.afterTurn) return
  pendingFold = undefined
  // このセッション自身がそのワークツリーの端末に居るので、端末の有無では止めない。
  if (!(await removeWorktree($, fold.root, fold.main, new Set()))) {
    void toast($, `ワークツリー ${fold.root} を畳めなかった。orca worktree rm --worktree path:${fold.root} --run-hooks で畳め`)
  }
}
