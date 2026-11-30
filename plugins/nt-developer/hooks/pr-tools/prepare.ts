import type { EngineInterface } from 'claude-code'
import { estimateLabels } from '../shell/labels'
import { planTouchedFiles } from '../shell/plan-section'
import { gh, git } from '../shell/process'
import { localConfig, worktreeBaseBranch } from '../shell/repo'
import { TEAM_MEMBERS, type TeamMembers } from '../shell/team-members'

export type PrepareInput = { pr?: number; base?: string; head?: string; reviewers?: string[] }

type PrView = { number: number; state: string; author: { login: string }; baseRefName: string; headRefOid?: string; labels?: { name: string }[]; reviewRequests?: { login?: string; name?: string }[] }

const lines = (text: string) => text.split('\n').filter(l => l !== '')

/** reviewer の名前を login にする。別名が複数に当たれば ambiguous、引けなければ unresolved。 */
export function resolveReviewer(query: string, team: TeamMembers): { query: string; status: 'resolved' | 'ambiguous' | 'unresolved'; login?: string; candidates?: string[] } {
  const key = query.toLowerCase()
  const byAlias = team.members.filter(m => (m.aliases ?? []).some(a => a.toLowerCase() === key))
  const byLogin = team.members.filter(m => m.login.toLowerCase() === key)
  if (byAlias.length > 1) return { query, status: 'ambiguous', candidates: byAlias.map(m => m.login) }
  const one = byAlias[0]
  if (one !== undefined && !team.excluded.offshore.includes(one.login)) return { query, status: 'resolved', login: one.login }
  if (byLogin[0] !== undefined) return { query, status: 'resolved', login: byLogin[0].login }
  if (/^[A-Za-z0-9-]+$/.test(query)) return { query, status: 'resolved', login: query }
  return { query, status: 'unresolved' }
}

/** 追加した差分から、環境変数のキー名を拾う。 */
export function envKeys(diff: string): string[] {
  const keys = new Set<string>()
  let file = ''
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.slice(4)
      continue
    }
    if (!/^\+[^+]/.test(line)) continue
    if (/\.env(\.[A-Za-z0-9_-]+)*\.(example|sample|dist|template)$/.test(file)) {
      const m = /^\+[ \t]*(?:export[ \t]+)?([A-Z][A-Z0-9_]*)=/.exec(line)
      if (m?.[1]) keys.add(m[1])
    }
    for (const m of line.matchAll(/(?:env\(['"]|process\.env\.|import\.meta\.env\.|getenv\(['"]|\$_ENV\[['"]|ENV\[['"]|os\.environ(?:\.get\(|\[)['"])([A-Z][A-Z0-9_]*)/g)) {
      if (m[1]) keys.add(m[1])
    }
  }
  return [...keys].sort()
}

async function prView($: EngineInterface, root: string, args: readonly string[]): Promise<PrView | undefined> {
  const r = await gh($, root, args, 30_000)
  if (!r.ok || r.stdout.trim() === '' || r.stdout.trim() === 'null') return undefined
  return JSON.parse(r.stdout) as PrView
}

const PR_FIELDS = 'number,state,author,baseRefName,headRefOid,labels,reviewRequests'

/** PR の状態から、作る・編集する前の判定の mode を決める。 */
function prepareMode(isEdit: boolean, state: string | undefined, hasUnpushed: boolean): 'edit' | 'push' | 'ask_existing' | 'merged' | 'create' {
  if (isEdit) return 'edit'
  if (state === 'OPEN') return hasUnpushed ? 'push' : 'ask_existing'
  if (state === 'MERGED') return 'merged'
  return 'create'
}

/** 変更したファイル。PR があれば PR の差分、無ければ range の差分。range も無ければ空。 */
async function changedFiles($: EngineInterface, root: string, pr: number | undefined, range: string | undefined): Promise<string[]> {
  if (pr !== undefined) return lines((await gh($, root, ['pr', 'diff', String(pr), '--name-only'], 60_000)).stdout)
  if (range === undefined) return []
  return lines((await git($, root, ['diff', '--name-only', range])).stdout)
}

/** PR を作る・編集する前の判定。mode（ask_existing・merged・push・edit・create）と、作るときに要る材料を返す。 */
export async function preparePr($: EngineInterface, root: string, input: PrepareInput): Promise<Record<string, unknown>> {
  if (!(await git($, root, ['rev-parse', '--git-dir'])).ok) return { error: 'git リポジトリの中で実行していない' }
  let branch = (await git($, root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim()
  let headRef = 'HEAD'
  if (input.head) {
    branch = input.head
    await git($, root, ['fetch', '--quiet', 'origin', input.head])
    headRef = `origin/${input.head}`
  }
  const me = (await gh($, root, ['api', 'user', '--jq', '.login'], 30_000)).stdout.trim()

  let pr: PrView | undefined
  if (input.pr !== undefined) {
    pr = await prView($, root, ['pr', 'view', String(input.pr), '--json', PR_FIELDS])
    if (pr === undefined) return { error: `PR #${input.pr} が見つからない` }
  } else if (branch !== '') {
    const closed = input.base ? `map(select(.baseRefName == ${JSON.stringify(input.base)}))` : '.'
    pr = await prView($, root, ['pr', 'list', '--head', branch, '--state', 'all', '--json', PR_FIELDS, '--jq', `(map(select(.state == "OPEN")) + ${closed})[0] // null`])
  }

  const headSha = pr?.state === 'MERGED' ? (await git($, root, ['rev-parse', headRef])).stdout.trim() : ''
  const movedOnAfterMerge = headSha !== '' && pr?.headRefOid !== undefined && pr.headRefOid !== headSha
  const remoteBranch = branch !== '' && (await git($, root, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`])).ok
  const unpushed = remoteBranch && !input.head ? Number((await git($, root, ['rev-list', '--count', `origin/${branch}..HEAD`])).stdout.trim() || '0') : 0
  const mode = prepareMode(input.pr !== undefined, movedOnAfterMerge ? undefined : pr?.state, remoteBranch && unpushed > 0)
  if (mode === 'create') pr = undefined

  let defaultBranch = (await git($, root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).stdout.trim().replace(/^origin\//, '')
  if (defaultBranch === '') {
    for (const b of ['main', 'master', 'develop']) {
      if ((await git($, root, ['show-ref', '--verify', '--quiet', `refs/heads/${b}`])).ok) {
        defaultBranch = b
        break
      }
    }
  }
  const worktreeBase = input.base === undefined && pr === undefined ? await worktreeBaseBranch($, root, branch || undefined) : undefined
  let base = input.base ?? pr?.baseRefName ?? worktreeBase ?? defaultBranch
  let baseCandidates: string[] = []
  if (input.base === undefined && pr === undefined && worktreeBase === undefined) {
    const integration = lines((await git($, root, ['branch', '-r', '--format=%(refname:short)'])).stdout)
      .map(b => b.replace(/^origin\//, ''))
      .filter(b => /^(develop|staging|release\/.+)$/.test(b) && b !== defaultBranch)
    if (integration.length > 0) {
      baseCandidates = [defaultBranch, ...integration]
      base = ''
    }
  }
  let baseRef = base
  let behind = 0
  if (base !== '') {
    await git($, root, ['fetch', '--quiet', 'origin', base])
    if ((await git($, root, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${base}`])).ok) {
      baseRef = `origin/${base}`
      behind = Number((await git($, root, ['rev-list', '--count', `${headRef}..${baseRef}`])).stdout.trim() || '0')
    }
  }
  const changed = await changedFiles($, root, pr?.number, base === '' ? undefined : `${baseRef}...${headRef}`)
  const labels = await estimateLabels($, root, changed, (pr?.labels ?? []).map(l => l.name))

  const created: Record<string, unknown> = { env_keys: [], env_files: [], issues: [], merge_count: 0 }
  if (mode === 'create' && base !== '') Object.assign(created, await createMaterials($, root, { baseRef, headRef, branch, changed }))

  const config = await localConfig($, root)
  return {
    mode,
    pr: pr === undefined ? null : { number: pr.number, state: pr.state, author: pr.author.login, is_own: pr.author.login === me, requested_reviewers: (pr.reviewRequests ?? []).map(r => r.login ?? r.name) },
    branch,
    unpushed,
    base,
    behind_base: behind,
    base_candidates: baseCandidates,
    changed_files: changed,
    labels,
    ...created,
    reviewers: (input.reviewers ?? []).map(r => resolveReviewer(r, TEAM_MEMBERS)),
    reviewer_choices: config.pr?.noReviewer === true ? [] : TEAM_MEMBERS.members.slice(0, 3).map(m => ({ display: m.display, login: m.login })),
    confirm_body: config.pr?.confirmBody === true,
  }
}

/** 新しく作るときだけ要る材料（環境変数・Issue・統合 PR か）。 */
async function createMaterials(
  $: EngineInterface,
  root: string,
  args: { baseRef: string; headRef: string; branch: string; changed: readonly string[] },
): Promise<Record<string, unknown>> {
  const { baseRef, headRef, branch, changed } = args
  const range = `${baseRef}...${headRef}`
  const diff = (await git($, root, ['diff', range])).stdout
  const envFiles: string[] = []
  for (const f of changed.filter(c => /(^|\/)docker-compose[^/]*\.ya?ml$|^\.github\/workflows\/.*\.ya?ml$|(^|\/)(infra|terraform|k8s|kubernetes)\//.test(c))) {
    const fileDiff = (await git($, root, ['diff', range, '--', f])).stdout
    if (/^[+-][ \t]*(env|environment):|^[+-][ \t]+-?[ \t]*[A-Z][A-Z0-9_]+[:=]/m.test(fileDiff)) envFiles.push(f)
  }
  const log = (await git($, root, ['log', '--format=%s%n%b', `${baseRef}..${headRef}`])).stdout
  const numbers = [
    ...new Set([/^issue-([0-9]+)/.exec(branch)?.[1], /^([0-9]+)-/.exec(branch)?.[1], ...[...log.matchAll(/#([0-9]+)|\/issues\/([0-9]+)/g)].map(m => m[1] ?? m[2])].filter((n): n is string => n !== undefined)),
  ].sort((a, b) => Number(a) - Number(b))
  const issues: unknown[] = []
  for (const n of numbers) {
    const r = await gh($, root, ['issue', 'view', n, '--json', 'number,title,state'], 30_000)
    if (r.ok) issues.push(JSON.parse(r.stdout))
  }
  const mergeCount = lines((await git($, root, ['log', '--merges', '--oneline', `${baseRef}..${headRef}`])).stdout).length
  return { env_keys: envKeys(diff), env_files: envFiles, issues, merge_count: mergeCount }
}
