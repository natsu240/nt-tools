import type { EngineInterface } from 'claude-code'
import { bashDenial } from '../guard-bash/register'
import { fetchReviewView, type ReviewView } from '../shell/pr-author'
import { gh, pause } from '../shell/process'

/**
 * 作成者以外のレビュアーごとの、判定に効く最新のレビューの状態。`latestReviews` は外れた Approve を含まないので `reviews` から引く。
 */
function latestStates(view: ReviewView): Map<string, string> {
  const author = (view.author?.login ?? '').toLowerCase()
  const latest = new Map<string, string>()
  for (const review of view.reviews ?? []) {
    const login = review.author?.login ?? ''
    if (login === '' || login.toLowerCase() === author || !/^(APPROVED|CHANGES_REQUESTED|DISMISSED)$/.test(review.state ?? '')) continue
    latest.set(login, review.state ?? '')
  }
  return latest
}

/**
 * 最新のレビューが DISMISSED のレビュアー。
 */
export function dismissedReviewers(view: ReviewView): string[] {
  return [...latestStates(view)].filter(([, state]) => state === 'DISMISSED').map(([login]) => login)
}

/**
 * PR のレビューの状態を引く。Approve は push の少し後に外れるので、Approve が残っていれば5秒おきに3回まで見直す。
 */
async function settledView($: EngineInterface, root: string, pr: number): Promise<ReviewView | undefined> {
  for (let i = 0; ; i++) {
    const view = await fetchReviewView($, root, { pr })
    if (view === undefined || i >= 3 || ![...latestStates(view).values()].includes('APPROVED')) return view
    await pause($, 5)
  }
}

/**
 * timeline から、コミットの push で外れた Approve のレビュアーを引く。手で外したレビューと外れた Request changes は含めない。引けなければ undefined。
 */
async function pushDismissedApprovers($: EngineInterface, root: string, repo: string, pr: number): Promise<Set<string> | undefined> {
  const events = await gh(
    $,
    root,
    ['api', `repos/${repo}/issues/${pr}/timeline`, '--paginate', '--jq', '.[] | select(.event == "review_dismissed" and .dismissed_review.state == "approved" and .dismissed_review.dismissal_commit_id != null) | .dismissed_review.review_id'],
    60_000,
  )
  const reviews = await gh($, root, ['api', `repos/${repo}/pulls/${pr}/reviews`, '--paginate', '--jq', '.[] | "\\(.id) \\(.user.login)"'], 60_000)
  if (!events.ok || !reviews.ok) return undefined
  const ids = new Set(events.stdout.split('\n').filter(id => id !== ''))
  const pairs = reviews.stdout.split('\n').map(line => line.split(' '))
  return new Set(pairs.filter(([id]) => ids.has(id ?? '')).map(([, login]) => login ?? ''))
}

/**
 * 最新のレビューが DISMISSED で、push で Approve が外れたレビュアー。外れていなければ空、確かめられなければ止める理由を返す。
 */
async function dismissedByPush($: EngineInterface, root: string, pr: number, view: ReviewView): Promise<{ repo: string; logins: string[] } | string> {
  const candidates = dismissedReviewers(view)
  if (candidates.length === 0 || view.reviewDecision === 'APPROVED') return { repo: '', logins: [] }
  const repo = (await gh($, root, ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], 30_000)).stdout.trim()
  const pushed = repo === '' ? undefined : await pushDismissedApprovers($, root, repo, pr)
  if (pushed === undefined) return `PR #${pr} のレビューが外れた経緯（${candidates.join('、')}）を確かめられなかった。マージする旨を返信に書かずに報告して止まれ。`
  return { repo, logins: candidates.filter(login => pushed.has(login)) }
}

/**
 * 依頼中でないレビュアーへレビューを再依頼する。結果を1文で返す。
 */
async function postRequest($: EngineInterface, root: string, repo: string, pr: number, targets: string[], agentId: string | undefined): Promise<string> {
  if (targets.length === 0) return 'レビューは依頼中のまま。'
  const args = ['api', '-X', 'POST', `repos/${repo}/pulls/${pr}/requested_reviewers`, ...targets.flatMap(login => ['-f', `reviewers[]=${login}`])]
  const denied = await bashDenial($, { command: `gh ${args.join(' ')}`, ...(agentId === undefined ? {} : { agentId }) })
  if (denied !== undefined) return `再依頼を止めた:\n${denied}\n`
  if (!(await gh($, root, args, 30_000)).ok) return '再依頼に失敗した。手で再依頼するよう報告しろ。'
  return `${targets.join('、')} にレビューを再依頼した。`
}

/**
 * push で外れた Approve のレビュアーへレビューを再依頼し、Claude に届ける文を返す。
 */
export async function rerequestReview($: EngineInterface, root: string, pr: number, agentId: string | undefined): Promise<string> {
  const view = await settledView($, root, pr)
  if (view === undefined) return `PR #${pr} のレビューの状態を取得できなかった。Approve が外れたか分からないので、マージする旨を返信に書かずに報告して止まれ。`
  const found = await dismissedByPush($, root, pr, view)
  if (typeof found === 'string') return found
  const dismissed = found.logins
  if (dismissed.length === 0) return `PR #${pr} の Approve は push で外れていない。再依頼はしていない。`
  const requested = new Set((view.reviewRequests ?? []).map(r => (r.login ?? '').toLowerCase()))
  const result = await postRequest($, root, found.repo, pr, dismissed.filter(login => !requested.has(login.toLowerCase())), agentId)
  const mentions = dismissed.map(login => `@${login}`).join(' ')
  return `PR #${pr} の Approve が push で外れた（${dismissed.join('、')}）。${result}この PR は再承認されるまでマージできない。返信の締めにマージする旨を書かず、${mentions} へ再承認を依頼しろ。`
}
