import type { EngineInterface } from 'claude-code'
import { describeWorktree } from './auto'
import { mediaDir, settleMedia } from './media'
import { recordPath, stateDir } from './record'
import { loadRepoConfig } from './repo-config'
import { APP_STOP_WARNING, discardPlan, downCommand, probeApp, startApp, stopApp } from './runtime'
import { gh, git, run } from '../shell/process'

export type AppToolInput = { action?: string; pr?: number | string }

/** このセッションが review_app で立ち上げたアプリのワークツリー。 */
const started = new Set<string>()

/** ワークツリーごとの、画像・動画の保存先。 */
const mediaDirs = new Map<string, string>()

const MEDIA_FILE = /\.(png|jpe?g|mp4)$/i

async function sessionWorktree($: EngineInterface): Promise<{ root: string; main: string }> {
  const sessionRoot = await $.session.root()
  const root = (await git($, sessionRoot, ['rev-parse', '--show-toplevel'])).stdout.trim() || sessionRoot
  const { main } = await describeWorktree($, root)
  return { root, main }
}

/** 立ち上げてよい作業フォルダか。だめなら理由を返す。 */
export function unusableReason(root: string, main: string, status: string): string {
  if (!main || root === main) return '本体のチェックアウトでは PR のコミットへ切り替えない。自動返信の使い捨てワークツリーで呼べ'
  if (status.trim() !== '') return '未コミットの変更がある作業フォルダでは PR のコミットへ切り替えない'
  return ''
}

async function startFor($: EngineInterface, pr: string): Promise<string> {
  if (!/^\d+$/.test(pr)) return 'pr に PR の番号を渡せ'
  const { root, main } = await sessionWorktree($)
  if (started.has(root)) return '前の PR のアプリが動いている。action: stop で止めてから呼べ'
  const unusable = unusableReason(root, main, (await git($, root, ['status', '--porcelain'])).stdout)
  if (unusable) return unusable
  const head = (await gh($, root, ['pr', 'view', pr, '--json', 'headRefOid', '--jq', '.headRefOid'])).stdout.trim()
  if (!head) return `PR #${pr} の最新コミットを取れなかった`
  const branch = (await git($, root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim()
  if (!branch) return '今の作業フォルダがブランチに乗っていない。後始末がブランチを消せなくなるので切り替えない'
  const fetched = await git($, root, ['fetch', 'origin', `pull/${pr}/head`])
  // ブランチを PR のコミットへ付け替える。切り離すと、畳むときに消すブランチの名前が取れなくなる。
  const switched = fetched.ok ? await git($, root, ['checkout', '-B', branch, head]) : fetched
  if (!switched.ok) return `PR #${pr} の最新コミットに切り替えられなかった: ${switched.stderr.trim()}`
  const { browserRules } = await loadRepoConfig($, root, main)
  const app = await startApp($, root, browserRules, main)
  if (app.startedByUs) started.add(root)
  if (!app.enabled) return `アプリを立ち上げなかった: ${app.reason}。画面では確かめず、差分を読んで返信しろ`
  const probe = await probeApp($, root)
  if (!probe.reachable) return `アプリの URL に届かない。画面では確かめず、差分を読んで返信しろ。終わったら action: stop で呼べ。\n\n${probe.text}`
  const repo = (await gh($, root, ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'])).stdout.trim()
  const home = (await $.env.get('HOME')) ?? ''
  const dir = mediaDir(recordPath(stateDir(home, repo), `reply-pr-${pr}`), `reply-pr-${pr}`, await $.clock.now())
  await run($, ['mkdir', '-p', dir])
  mediaDirs.set(root, dir)
  return [
    `PR #${pr}（${head.slice(0, 12)}）のアプリを ${root} で立ち上げた。撮り終えたら action: stop で呼べ。stop が撮った画像・動画と動画から抜いたコマを返す。`,
    `## アプリの状態\n\n${probe.text}`,
    `## 画面操作の決まり\n\n${browserRules}`,
    `## 画像・動画の保存先\n\n${dir}`,
  ].join('\n\n')
}

/** 保存先の画像・動画を集め、動画には要所のコマを抜いて、一覧の文にする。 */
async function mediaList($: EngineInterface, dir: string | undefined): Promise<string> {
  if (!dir) return ''
  const names = (await $.fs.list(dir).catch(() => [])).filter(e => e.kind === 'file' && MEDIA_FILE.test(e.name) && !/-frame-\d+\.png$/.test(e.name))
  const media = await settleMedia($, names.map(e => ({ path: `${dir}/${e.name}`, label: '' })), dir)
  if (media.length === 0) return '撮った画像・動画は無い'
  return ['## 撮った画像・動画', '', ...media.map(m => `- ${m.path}${m.frames.length > 0 ? ` 抜いたコマ: ${m.frames.join(' ')}` : ''}`)].join('\n')
}

async function stopAll($: EngineInterface): Promise<string> {
  const { root, main } = await sessionWorktree($)
  const media = await mediaList($, mediaDirs.get(root))
  mediaDirs.delete(root)
  if (!started.has(root)) return ['このセッションで立ち上げたアプリは無い', media].filter(Boolean).join('\n\n')
  const { discard, images } = await discardPlan($, root, main)
  started.delete(root)
  const stopped = (await stopApp($, root, discard, images)) ? 'アプリを止めた' : `${APP_STOP_WARNING}。${downCommand(root, discard, images)} を手で実行しろ`
  return [stopped, media].filter(Boolean).join('\n\n')
}

/** review_app の本体。start で PR の最新コミットのアプリを立ち上げ、stop で後始末する。 */
export async function reviewApp($: EngineInterface, input: AppToolInput): Promise<string> {
  if (input.action === 'start') return startFor($, String(input.pr ?? ''))
  if (input.action === 'stop') return stopAll($)
  return 'action に start（pr に PR の番号）か stop を渡せ'
}
