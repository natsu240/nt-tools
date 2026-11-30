import type { EngineInterface } from 'claude-code'
import type { PrTarget } from './command'
import { gh } from './process'
import { TEAM_MEMBERS } from './team-members'

const DEPENDABOT = new Set(['app/dependabot', 'dependabot[bot]'])

/** PR を表示用に呼ぶ名前。 */
export function prLabel(target: PrTarget): string {
  return target.pr === undefined ? 'カレントブランチの PR' : `PR #${target.pr}`
}

const viewArgs = (target: PrTarget) => [...(target.pr === undefined ? [] : [String(target.pr)]), ...(target.repo === undefined ? [] : ['-R', target.repo])]

/** PR の作成者の login。引けなければ空文字。 */
export async function prAuthor($: EngineInterface, cwd: string, target: PrTarget): Promise<string> {
  return (await gh($, cwd, ['pr', 'view', ...viewArgs(target), '--json', 'author', '--jq', '.author.login'], 30_000)).stdout.trim()
}

/** `TEAM_MEMBERS.excluded.offshore` の login か。 */
export function isOffshore(login: string): boolean {
  return TEAM_MEMBERS.excluded.offshore.some(offshore => offshore.toLowerCase() === login.toLowerCase())
}

/** 自分の GitHub の login。引けなければ空文字。 */
export async function myLogin($: EngineInterface, cwd: string): Promise<string> {
  return (await gh($, cwd, ['api', 'user', '--jq', '.login'], 30_000)).stdout.trim()
}

/**
 * PR をマージしてよくない理由を返す。作成者が自分・dependabot・`TEAM_MEMBERS.excluded.offshore` のどれかなら undefined。
 *
 * 作成者・自分のどちらかを引けなければ、マージしてよいと判断できないので理由を返す。
 */
export async function mergeRefusal($: EngineInterface, cwd: string, target: PrTarget): Promise<string | undefined> {
  const author = await prAuthor($, cwd, target)
  if (author === '') return `${prLabel(target)} の作成者を取得できなかった`
  if (DEPENDABOT.has(author.toLowerCase())) return undefined
  const me = await myLogin($, cwd)
  if (me === '') return '自分の GitHub の login を取得できなかった'
  if (author.toLowerCase() === me.toLowerCase()) return undefined
  if (isOffshore(author)) return undefined
  return `${prLabel(target)} の作成者 ${author} は、自分（${me}）でも dependabot でもなく、team-members.ts の excluded.offshore にも無い`
}

export type ReviewView = {
  author?: { login?: string }
  reviewDecision?: string | null
  reviewRequests?: { login?: string }[]
  latestReviews?: { author?: { login?: string }; state?: string }[]
  reviews?: { author?: { login?: string }; state?: string }[]
}

/** PR のレビューの状態。引けなければ undefined。 */
export async function fetchReviewView($: EngineInterface, cwd: string, target: PrTarget): Promise<ReviewView | undefined> {
  const r = await gh($, cwd, ['pr', 'view', ...viewArgs(target), '--json', 'author,reviewDecision,reviewRequests,latestReviews,reviews'], 30_000)
  if (!r.ok) return undefined
  try {
    return JSON.parse(r.stdout) as ReviewView
  } catch {
    return undefined
  }
}

const MEMBERS = new Set(TEAM_MEMBERS.members.map(m => m.login.toLowerCase()))

/**
 * 自分以外の `TEAM_MEMBERS.members` のうち、最新のレビューが APPROVED でない人と回答待ちのレビュー依頼先を「login（状態）」で返す。
 *
 * `gh pr view` の login からは bot を見分けられないので、社内メンバーだけを Approve する側に数える。
 */
export function unapprovedMembers(view: ReviewView, me: string): string[] {
  const counts = (login: string) => MEMBERS.has(login.toLowerCase()) && login.toLowerCase() !== me.toLowerCase()
  const reviews = (view.latestReviews ?? [])
    .filter(review => counts(review.author?.login ?? '') && review.state !== 'APPROVED')
    .map(review => `${review.author?.login}（${review.state ?? '?'}）`)
  const requests = (view.reviewRequests ?? [])
    .map(request => request.login ?? '')
    .filter(counts)
    .map(login => `${login}（依頼中）`)
  return [...reviews, ...requests]
}

/** オフショアの PR で、自分以外の社内メンバーが全員 Approve していなければ理由を返す。`mergeRefusal` を通った投稿先に使う。 */
async function lastApprovalRefusal($: EngineInterface, cwd: string, target: PrTarget): Promise<string | undefined> {
  if (!isOffshore(await prAuthor($, cwd, target))) return undefined
  const view = await fetchReviewView($, cwd, target)
  if (view === undefined) return `${prLabel(target)} のレビューの状態を取得できなかった`
  const pending = unapprovedMembers(view, await myLogin($, cwd))
  if (pending.length === 0) return undefined
  return `${prLabel(target)} にまだ Approve していないレビュアーがいる: ${pending.join('、')}`
}

/** PR へこちらでマージする旨を書けない理由を返す。kind は author が作成者、notLast が最後の Approve でないこと。書けるなら undefined。 */
export async function mergePromiseRefusal($: EngineInterface, cwd: string, target: PrTarget): Promise<{ kind: 'author' | 'notLast'; reason: string } | undefined> {
  const refused = await mergeRefusal($, cwd, target)
  if (refused !== undefined) return { kind: 'author', reason: refused }
  const notLast = await lastApprovalRefusal($, cwd, target)
  if (notLast !== undefined) return { kind: 'notLast', reason: notLast }
  return undefined
}
