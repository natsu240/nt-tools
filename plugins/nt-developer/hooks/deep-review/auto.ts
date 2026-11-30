import type { EngineInterface } from 'claude-code'
import { blocksApproval } from './findings'
import { SKIPPED_SPEC_WARNING } from './prepare'
import { loadRecord, markPostSkipped, recordPath, saveRecord, skippedPostAt, stateDir, type ReviewRecord } from './record'
import { loadAutoReviewRules, type AutoReviewRules } from './repo-config'
import { runReview, type ReviewOutcome } from './run'
import { APP_STOP_WARNING } from './runtime'
import { notifyBot } from '../shell/notify-bot'
import { gh, git, pause, run } from '../shell/process'

/** 実行中の印が有効な時間。これより古い印は、中断した実行の残りとして無視する。 */
export const CLAIM_TTL_MS = 2 * 60 * 60 * 1000

/** 実行中の印を読み直す間隔。 */
const CLAIM_WATCH_SECONDS = 30

const DISCORD_LIMIT = 1900

/** 中止・失敗の通知の文頭。 */
const FAILURE_MARK = '🚫'

export type PrReview = { author: { login: string } | null; state: string }
/** 今のレビュー依頼。User は login、Team は slug を持つ。 */
export type ReviewRequest = { login?: string; slug?: string }
export type RequestedPr = { number: number; title: string; url: string; headRefOid: string; headRefName: string; baseRefName: string; isCrossRepository: boolean; isDraft: boolean; author: { login: string } | null; reviews: PrReview[]; reviewRequests: ReviewRequest[] }

/** PR の作成者での絞り込み。only が空でなければその人たちの PR だけ、except の人たちの PR は除く。 */
export type AuthorFilter = { only: string[]; except: string[] }

/** カンマ区切りの文字列か配列で受けた login の一覧を、空白と空の要素を落として返す。 */
export function loginList(value: unknown): string[] {
  const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
  return items.map(v => String(v).trim()).filter(Boolean)
}

/** PR が作成者の絞り込みに合うか。login は大文字小文字を区別しない。 */
export function matchesAuthor(pr: RequestedPr, filter: AuthorFilter): boolean {
  const login = pr.author?.login.toLowerCase() ?? ''
  const has = (list: string[]) => list.some(l => l.toLowerCase() === login)
  if (filter.only.length > 0 && !has(filter.only)) return false
  return !has(filter.except)
}

/** 自分のレビューとして数える状態。DISMISSED は Approve / Request changes が外れたもの。 */
const OWN_REVIEW_STATES = ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']
export type Claim = { head: string; at: number }
export type Claims = Record<string, Claim>

/** 実行中の印が、自分が書いたものか。 */
export function ownsClaim(current: Claim | undefined, mine: Claim): boolean {
  return current?.head === mine.head && current.at === mine.at
}

/** 自分の印だけを外した印の一覧を返す。別の回が上書きした印は残す。 */
export function releaseClaim(claims: Claims, key: string, mine: Claim): Claims {
  if (!ownsClaim(claims[key], mine)) return claims
  const { [key]: _, ...rest } = claims
  return rest
}

/**
 * その PR の記録に、指定のコミットで走らせた回（中止・失敗を含む）があるか。
 * 回が全部投稿を見送った回なら、見送った後に自分へのレビュー依頼（requestedAt）があるときだけ走らせ済みに数えない。
 */
export function attempted(record: ReviewRecord, head: string, requestedAt = ''): boolean {
  if (record.last_reviewed_commit === head) return true
  const skipped = skippedPostAt(record, head)
  if (skipped) return !(requestedAt && Date.parse(requestedAt) > Date.parse(skipped))
  return record.runs.some(r => r.head === head)
}

/** gh api の --jq で1行に1つ出した時刻のうち、一番新しいもの。無ければ空文字。 */
export function latestTime(lines: string): string {
  return lines.split('\n').map(l => l.trim()).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? ''
}

/** 今のレビュー依頼に自分が個人で入っている PR か。 */
export function requestedDirectly(pr: RequestedPr, login: string): boolean {
  return pr.reviewRequests.some(r => r.login === login)
}

/** gh api の --jq で1行に1つ出した、個人で指名された login に、自分以外がいるか。 */
export function namesOthers(lines: string, login: string): boolean {
  return lines.split('\n').some(l => l.trim() !== '' && l.trim() !== login)
}

/** 自分が Approve / Request changes を付けたことがある PR か。 */
export function reviewedBy(pr: RequestedPr, login: string): boolean {
  return pr.reviews.some(r => r.author?.login === login && OWN_REVIEW_STATES.includes(r.state))
}

/** ブランチ名が正規表現に当たるか。壊れた正規表現は当たらない扱いにする。 */
function matchesBranch(pattern: string, branch: string): boolean {
  try {
    return new RegExp(pattern).test(branch)
  } catch {
    return false
  }
}

/** autoReview の規則で自動レビューから外す PR か。ignoreBases の base と、フォークでない approveOnly の head→base の PR を外す。 */
export function excludedByRules(pr: RequestedPr, rules: AutoReviewRules): boolean {
  if (rules.ignoreBases.some(base => matchesBranch(base, pr.baseRefName))) return true
  if (pr.isCrossRepository) return false
  return rules.approveOnly.some(pair => matchesBranch(pair.head, pr.headRefName) && matchesBranch(pair.base, pr.baseRefName))
}

/**
 * レビューする PR を選ぶ。Draft・作成者の絞り込みに合わない PR・autoReview の規則で外す PR・自分がレビューした PR・走らせ済みのコミット・有効な実行中の印がある組は飛ばす。
 * requestedAt は PR 番号ごとの、自分へのレビュー依頼の最新の時刻。
 */
export function pickPr(prs: RequestedPr[], records: Map<number, ReviewRecord>, claims: Claims, now: number, login: string, filter: AuthorFilter = { only: [], except: [] }, rules: AutoReviewRules = { ignoreBases: [], approveOnly: [] }, requestedAt: Map<number, string> = new Map()): RequestedPr | undefined {
  return [...prs]
    .sort((a, b) => a.number - b.number)
    .find(pr => {
      if (pr.isDraft) return false
      if (!matchesAuthor(pr, filter)) return false
      if (excludedByRules(pr, rules)) return false
      if (reviewedBy(pr, login)) return false
      const record = records.get(pr.number)
      if (record && attempted(record, pr.headRefOid, requestedAt.get(pr.number))) return false
      const claim = claims[String(pr.number)]
      return !(claim && claim.head === pr.headRefOid && now - claim.at < CLAIM_TTL_MS)
    })
}

/** 通知しない警告の文頭。 */
const QUIET_WARNINGS = [SKIPPED_SPEC_WARNING, APP_STOP_WARNING]

const WARNING_LINE_LIMIT = 300

/** Discord に投稿する本文を、記録の最新の回から作る。中止・失敗も通知する警告も無い回は空文字を返す。 */
export function notificationText(repo: string, pr: RequestedPr, record: ReviewRecord, path: string): string {
  const last = record.runs.at(-1)
  const header = `${repo} PR #${pr.number} ${pr.title}\n${pr.url}`
  if (!last || last.head !== pr.headRefOid) return `🚫 自動コードレビュー失敗: ${header}\n\n記録に今回の回が無い: ${path}`
  if (last.aborted) return `🚫 自動コードレビュー失敗: ${header}\n\n中止の理由: ${last.aborted}`
  const warnings = last.warnings.filter(w => !QUIET_WARNINGS.some(q => w.startsWith(q)))
  if (warnings.length === 0) return ''
  const count = (d: string) => last.findings.filter(f => f.decision === d).length
  const blocking = last.findings.filter(f => f.decision === 'confirm' && blocksApproval(f)).length
  const lines = [
    `⚠️ 自動コードレビュー警告: ${header}`,
    '',
    `作者に確認 ${count('confirm')}件（うち approve を止める ${blocking}件） / 却下 ${count('reject')}件 / 自動で採用 ${count('adopt')}件`,
    ...warnings.map(w => `- ${w.split('\n')[0]?.slice(0, WARNING_LINE_LIMIT)}`),
    '',
    `記録: ${path}`,
  ]
  const text = lines.join('\n')
  return text.length > DISCORD_LIMIT ? `${text.slice(0, DISCORD_LIMIT)}…` : text
}

async function readJson<T>($: EngineInterface, path: string, fallback: T): Promise<T> {
  if (!(await $.fs.exists(path))) return fallback
  try {
    return JSON.parse(await $.fs.read(path)) as T
  } catch {
    return fallback
  }
}

type AutoReviewConfig = { keychainService?: string }

async function autoReviewConfig($: EngineInterface, home: string): Promise<AutoReviewConfig> {
  return readJson<AutoReviewConfig>($, `${home}/.claude/state/deep-review/auto-review.json`, {})
}

async function postDiscord($: EngineInterface, home: string, text: string): Promise<string> {
  const config = await autoReviewConfig($, home)
  if (!config.keychainService) return 'Discord の設定（~/.claude/state/deep-review/auto-review.json の keychainService）が無いので投稿しなかった'
  const user = (await $.env.get('USER')) ?? ''
  const url = (await run($, ['security', 'find-generic-password', '-a', user, '-s', config.keychainService, '-w'])).stdout.trim()
  if (!url) return `keychain から webhook の URL を読めなかった（${config.keychainService}）`
  const posted = await run($, ['curl', '-s', '-f', '--max-time', '15', '-X', 'POST', '-H', 'Content-Type: application/json', '--data-binary', '@-', url], { stdin: JSON.stringify({ content: text }) })
  return posted.ok ? '' : `Discord への投稿に失敗した（終了コード ${posted.exitCode}）`
}

export type Worktree = { root: string; branch: string; main: string }

/** ワークツリーのブランチ名と本体のチェックアウトを控える。detached・本体そのものなら branch を空にする。 */
export async function describeWorktree($: EngineInterface, root: string): Promise<Worktree> {
  const branch = (await git($, root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim()
  const listed = (await git($, root, ['worktree', 'list', '--porcelain'])).stdout
  const main = listed.split('\n').find(line => line.startsWith('worktree '))?.slice('worktree '.length).trim() ?? ''
  return { root, branch: main && main !== root ? branch : '', main }
}

/**
 * レビューを終えたワークツリーを畳む。自分の会話もこのワークツリーで動いているので、少し待ってから切り離した処理で消す。
 * orca はマージ済みと証明できないブランチを残すので、残ったワークツリー用のブランチは本体から消す。
 */
export async function removeWorktreeLater($: EngineInterface, worktree: Worktree): Promise<void> {
  const remove = 'orca worktree rm --worktree "path:$WORKTREE" --force --run-hooks --json'
  const prune = '; git -C "$MAIN" show-ref --verify --quiet "refs/heads/$BRANCH" && git -C "$MAIN" branch -D "$BRANCH"'
  const script = `sleep 30; ${remove}${worktree.branch ? prune : ''}`
  await run($, ['sh', '-c', `nohup sh -c '${script}' >/dev/null 2>&1 &`], { env: { WORKTREE: worktree.root, BRANCH: worktree.branch, MAIN: worktree.main } })
}

/** PR への投稿を待って畳むワークツリー。投稿は deep-review が返ったあとの会話で進むので、会話のターンの終わりに畳む。 */
let pendingCleanup: Worktree | undefined

/** PR への投稿を待つ回はワークツリーをターンの終わりまで残し、それ以外はすぐに畳む。 */
export async function settleWorktree($: EngineInterface, worktree: Worktree, posting: boolean): Promise<void> {
  if (posting) {
    pendingCleanup = worktree
    return
  }
  await removeWorktreeLater($, worktree)
}

/** 投稿を見送ったときに PR へ書くコメント。自分へのレビュー依頼が外れ、作者が再依頼できるようになる。 */
export const SKIPPED_POST_NOTICE = '自動レビューは今回の結果の投稿を見送りました。レビューが必要になったら、もう一度レビューを依頼してください。'

/** 投稿の案内を返した回。posted は、その会話が PR へ投稿するコマンドを打ったか。 */
export type PendingPost = { root: string; repo: string; number: number; head: string; path: string; posted: boolean }
let pendingPost: PendingPost | undefined

/** 投稿の案内を返した回を控え、ターンの終わりに投稿したかを確かめる対象にする。 */
export function awaitPost(post: PendingPost): void {
  pendingPost = post
}

/** コマンドが、指定の PR へ gh pr review / gh pr comment で書き込むものか。 */
export function postsTo(command: string, number: number): boolean {
  return new RegExp(`\\bgh\\s+pr\\s+(review|comment)\\b[^;&|\\n]*?\\s${number}(?=\\s|$|[;&|])`).test(command)
}

/** 会話が打って成功したコマンドが、投稿を待つ PR への書き込みなら、投稿したと控える。 */
export function notePostCommand(command: string): void {
  if (pendingPost && postsTo(command, pendingPost.number)) pendingPost.posted = true
}

/** 投稿しなかった回を投稿を見送った回として記録し、自分へのレビュー依頼を外すコメントを PR に書く。 */
async function recordSkippedPost($: EngineInterface, post: PendingPost): Promise<void> {
  if (post.posted) return
  const record = await loadRecord($, post.path, post.repo, `pr-${post.number}`)
  if (!markPostSkipped(record, post.head, new Date(await $.clock.now()).toISOString())) return
  await saveRecord($, post.path, record)
  await gh($, post.root, ['pr', 'review', String(post.number), '--comment', '--body', SKIPPED_POST_NOTICE])
}

/** 会話のターンの終わりに、投稿したかを確かめて記録し、投稿を待っていたワークツリーを畳む。 */
export async function cleanupAfterTurn($: EngineInterface): Promise<void> {
  const post = pendingPost
  pendingPost = undefined
  if (post) await recordSkippedPost($, post).catch(() => undefined)
  const worktree = pendingCleanup
  if (worktree === undefined) return
  pendingCleanup = undefined
  await removeWorktreeLater($, worktree)
}

/** 投稿を見送った回があるコミットの PR だけ、自分へのレビュー依頼の最新の時刻を取る。 */
async function requestTimes($: EngineInterface, root: string, repo: string, prs: RequestedPr[], records: Map<number, ReviewRecord>, login: string): Promise<Map<number, string>> {
  const times = new Map<number, string>()
  const me = JSON.stringify(login)
  for (const pr of prs) {
    const record = records.get(pr.number)
    if (!record || !skippedPostAt(record, pr.headRefOid)) continue
    const timeline = await gh($, root, ['api', '--paginate', `repos/${repo}/issues/${pr.number}/timeline`, '--jq', `.[] | select(.event == "review_requested" and .requested_reviewer.login == ${me}) | .created_at`])
    if (timeline.ok) times.set(pr.number, latestTime(timeline.stdout))
  }
  return times
}

/** 今の依頼に自分がおらず、自分以外が個人で指名されたことのある PR か。タイムラインを読めなければ外さない。 */
async function othersNamed($: EngineInterface, root: string, repo: string, pr: RequestedPr, login: string): Promise<boolean> {
  if (requestedDirectly(pr, login)) return false
  const timeline = await gh($, root, ['api', '--paginate', `repos/${repo}/issues/${pr.number}/timeline`, '--jq', '.[] | select(.event == "review_requested" and .requested_reviewer.type == "User") | .requested_reviewer.login'])

  return timeline.ok && namesOthers(timeline.stdout, login)
}

/** 印を見張り、別のコミットの回に上書きされたら control を止めて true を返す。印が無い・読めないときは止めない。control が先に止まったら false を返す。 */
export async function watchClaim($: EngineInterface, claimsPath: string, key: string, mine: Claim, control: AbortController): Promise<boolean> {
  while (!control.signal.aborted) {
    await pause($, CLAIM_WATCH_SECONDS)
    if (control.signal.aborted) return false
    const current = (await readJson<Claims>($, claimsPath, {}))[key]
    if (!current || ownsClaim(current, mine)) continue
    control.abort(`PR #${key} に新しいコミット ${current.head.slice(0, 7)} の自動レビューが始まった`)
    return true
  }
  return false
}

/** 自動レビュー: レビュー依頼が来ている PR を1本選び、最新コミットに切り替えてレビューし、失敗・警告を Discord に知らせる。PR への投稿の案内を返した回はターンの終わりに、それ以外はすぐに作業フォルダのワークツリーを畳む。 */
export async function runAuto($: EngineInterface, decideTool: string, filter: AuthorFilter, signal?: AbortSignal): Promise<ReviewOutcome> {
  const sessionRoot = await $.session.root()
  const root = (await git($, sessionRoot, ['rev-parse', '--show-toplevel'])).stdout.trim()
  const worktree = await describeWorktree($, root || sessionRoot)
  let outcome: ReviewOutcome | undefined
  try {
    outcome = await reviewRequestedPr($, root, worktree.main, decideTool, filter, signal)
    return outcome
  } finally {
    await settleWorktree($, worktree, Boolean(outcome?.guide))
  }
}

/** レビュー依頼が来ている PR を1本選んでレビューし、失敗・警告を Discord に知らせる。ワークツリーは畳まない。 */
async function reviewRequestedPr($: EngineInterface, root: string, main: string, decideTool: string, filter: AuthorFilter, signal?: AbortSignal): Promise<ReviewOutcome> {
  const home = (await $.env.get('HOME')) ?? ''
  const repo = root ? (await gh($, root, ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'])).stdout.trim() : ''
  if (!repo) return { text: '自動レビューを中止した: 作業フォルダが GitHub のリポジトリではない', guide: '', done: false }

  const listed = await gh($, root, ['pr', 'list', '--search', 'review-requested:@me', '--state', 'open', '--json', 'number,title,url,headRefOid,headRefName,baseRefName,isCrossRepository,isDraft,author,reviews,reviewRequests', '--limit', '100'])
  if (!listed.ok) return { text: `自動レビューを中止した: gh pr list に失敗した: ${listed.stderr.trim()}`, guide: '', done: false }
  const login = (await gh($, root, ['api', 'user', '--jq', '.login'])).stdout.trim()
  if (!login) return { text: '自動レビューを中止した: gh api user で自分のログインを取れなかった', guide: '', done: false }
  const prs = JSON.parse(listed.stdout) as RequestedPr[]
  const dir = stateDir(home, repo)
  const records = new Map<number, ReviewRecord>()
  for (const pr of prs) records.set(pr.number, await loadRecord($, recordPath(dir, `pr-${pr.number}`), repo, `pr-${pr.number}`))
  const claimsPath = `${dir}/auto-claims.json`
  const claims = await readJson<Claims>($, claimsPath, {})
  const rules = await loadAutoReviewRules($, main || root)
  const times = await requestTimes($, root, repo, prs, records, login)
  const now = await $.clock.now()
  let candidates = prs
  let pr = pickPr(candidates, records, claims, now, login, filter, rules, times)
  while (pr && (await othersNamed($, root, repo, pr, login))) {
    const skipped = pr
    candidates = candidates.filter(c => c !== skipped)
    pr = pickPr(candidates, records, claims, now, login, filter, rules, times)
  }

  if (!pr) return { text: 'レビューする PR が無かった（Draft・作成者の絞り込みに合わない・autoReview の規則で外す・自分以外が個人で指名された・自分がレビュー済み・走らせ済み・実行中のものだけ）', guide: '', done: true }

  const key = String(pr.number)
  const mine: Claim = { head: pr.headRefOid, at: await $.clock.now() }
  claims[key] = mine
  await $.fs.write(claimsPath, JSON.stringify(claims, null, 2))
  const control = new AbortController()
  const forward = (): void => control.abort(signal?.reason)
  if (signal?.aborted) forward()
  signal?.addEventListener('abort', forward, { once: true })
  void watchClaim($, claimsPath, key, mine, control).catch(() => undefined)
  try {
    const fetched = await git($, root, ['fetch', 'origin', `pull/${pr.number}/head`])
    const switched = fetched.ok ? await git($, root, ['checkout', '--detach', pr.headRefOid]) : fetched
    const outcome: ReviewOutcome = switched.ok
      ? await runReview($, { target: String(pr.number), baseBranch: '', unattended: true, auto: true }, decideTool, control.signal)
      : { text: `PR #${pr.number} の最新コミットに切り替えられなかった: ${switched.stderr.trim()}`, guide: '', done: false }
    const superseded = control.signal.aborted && !signal?.aborted
    if (superseded && !outcome.done) return { text: outcome.text, guide: '', done: false }
    const path = recordPath(dir, `pr-${pr.number}`)
    const record = await loadRecord($, path, repo, `pr-${pr.number}`)
    const text = switched.ok ? notificationText(repo, pr, record, path) : `🚫 自動コードレビュー失敗: ${repo} PR #${pr.number} ${pr.title}\n${pr.url}\n\n${outcome.text}`
    const postError = text ? await postDiscord($, home, text) : ''
    const botError = text.startsWith(FAILURE_MARK) ? await notifyBot($, '自動コードレビューの中止', `自動コードレビューが中止・失敗した。持ち主に知らせろ。\n\n${text}`) : ''
    const guide = switched.ok && outcome.done ? outcome.guide : ''
    if (guide) awaitPost({ root, repo, number: pr.number, head: pr.headRefOid, path, posted: false })

    return { text: [outcome.text, postError, botError].filter(Boolean).join('\n\n'), guide, done: outcome.done }
  } finally {
    control.abort('自動レビューが終わった')
    signal?.removeEventListener('abort', forward)
    const latest = await readJson<Claims>($, claimsPath, {})
    await $.fs.write(claimsPath, JSON.stringify(releaseClaim(latest, key, mine), null, 2))
  }
}
