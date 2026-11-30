import type { EngineInterface } from 'claude-code'
import { gh, git } from '../shell/process'
import { worktreeBaseBranch } from '../shell/repo'

/**
 * PR のレビュー本体・行コメント・会話コメント・差分の4つをファイルへ保存し、Flow（A: 他人の PR、B: 自分の PR）と紐付く Issue とあわせて返す。
 */
export async function fetchReview($: EngineInterface, root: string, prArg: number | undefined): Promise<Record<string, unknown>> {
  let pr = prArg
  if (pr === undefined) {
    const branch = (await git($, root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim()
    const found = (await gh($, root, ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number', '--jq', '.[0].number // empty'], 30_000)).stdout.trim()
    if (found === '') return { error: 'カレントブランチに open PR が無い。PR 番号を指定しろ' }
    pr = Number(found)
  }
  const repo = (await gh($, root, ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], 30_000)).stdout.trim()
  if (repo === '') return { error: 'リポジトリを特定できなかった' }
  const author = await gh($, root, ['pr', 'view', String(pr), '--json', 'author', '--jq', '.author.login'], 30_000)
  if (!author.ok) return { error: `PR #${pr} が見つからない` }
  const me = await gh($, root, ['api', 'user', '--jq', '.login'], 30_000)
  if (!me.ok) return { error: 'gh api user でログイン中のユーザーを取得できなかった' }

  const home = (await $.env.get('HOME')) ?? ''
  const dir = `${home}/.claude/state/pr-followup/${repo.replace('/', '_')}-${pr}-${await $.clock.now()}`
  const sources = {
    reviews: { file: 'reviews.json', args: ['api', `repos/${repo}/pulls/${pr}/reviews`, '--paginate'], label: 'レビュー本体' },
    line_comments: { file: 'line-comments.json', args: ['api', `repos/${repo}/pulls/${pr}/comments`, '--paginate'], label: '行コメント' },
    conversation: { file: 'conversation.json', args: ['api', `repos/${repo}/issues/${pr}/comments`, '--paginate'], label: '会話コメント' },
    diff: { file: 'diff.patch', args: ['pr', 'diff', String(pr)], label: '差分' },
  } as const
  const files: Record<string, string> = {}
  for (const [key, { file, args, label }] of Object.entries(sources)) {
    const r = await gh($, root, args, 120_000)
    if (!r.ok) return { error: `${label}を取得できなかった` }
    await $.fs.write(`${dir}/${file}`, r.stdout)
    files[key] = `${dir}/${file}`
  }
  const issues = JSON.parse((await gh($, root, ['pr', 'view', String(pr), '--json', 'closingIssuesReferences', '--jq', '[.closingIssuesReferences[].number]'], 30_000)).stdout || '[]') as number[]
  return { pr, flow: author.stdout.trim() === me.stdout.trim() ? 'B' : 'A', files, issues }
}

/**
 * コミット前に origin の base を取り込む。取り込んだ件数か、飛ばした・止めた理由を返す。
 *
 * stash は他のワークツリー・セッションと共有なので、自分の退避は名前で探して SHA で戻す。
 */
export async function syncBase($: EngineInterface, root: string, baseArg: string | undefined): Promise<{ status: 'done' | 'skipped' | 'ask' | 'conflict'; message: string }> {
  if (!(await git($, root, ['remote', 'get-url', 'origin'])).ok) return { status: 'skipped', message: '飛ばした: origin が無い' }
  let base = baseArg ?? (await worktreeBaseBranch($, root)) ?? ''
  if (base === '') {
    base = (await git($, root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).stdout.trim().replace(/^origin\//, '')
    if (base === '') {
      for (const b of ['main', 'master', 'develop']) {
        if ((await git($, root, ['show-ref', '--verify', '--quiet', `refs/heads/${b}`])).ok) {
          base = b
          break
        }
      }
    }
    if (base === '') return { status: 'ask', message: 'base を決められない。ユーザーに聞いて base に渡せ' }
    const others = (await git($, root, ['branch', '-r', '--format=%(refname:short)'])).stdout
      .split('\n')
      .filter(b => /^origin\/(develop|staging|release\/.+)$/.test(b) && b !== `origin/${base}`)
    if (others.length > 0) return { status: 'ask', message: `base を決められない。既定の ${base} のほかに統合ブランチがある: ${others.join(' ')}。どれを base にするかユーザーに聞いて base に渡せ` }
  }
  if (!(await git($, root, ['fetch', 'origin', base])).ok) return { status: 'skipped', message: `飛ばした: git fetch origin ${base} に失敗した` }
  const behind = (await git($, root, ['rev-list', '--count', `HEAD..origin/${base}`])).stdout.trim()
  if (behind === '0') return { status: 'skipped', message: `飛ばした: origin/${base} から遅れていない` }

  const tag = `sync-base-${await $.clock.now()}`
  let stashSha = ''
  if ((await git($, root, ['status', '--porcelain'])).stdout.trim() !== '') {
    await git($, root, ['stash', 'push', '-u', '-m', tag])
    stashSha = (await git($, root, ['stash', 'list', '--format=%H %gs'])).stdout.split('\n').find(l => l.includes(tag))?.split(' ')[0] ?? ''
  }
  if (!(await git($, root, ['pull', '--no-rebase', 'origin', base])).ok) {
    return { status: 'conflict', message: `止めた: git pull origin ${base} でコンフリクトした。両方の変更を残せる機械的な衝突（版番号・一覧の追記）は解決してよい。どちらを残すか判断が要るものは衝突箇所を示して止まれ。退避した変更は stash に ${tag} の名前で残っている。解決してコミットしたら \`git stash apply ${stashSha}\` で戻し、\`git stash list\` で ${tag} の項目を探して drop しろ` }
  }
  if (stashSha !== '') {
    if (!(await git($, root, ['stash', 'apply', stashSha])).ok) {
      return { status: 'conflict', message: `止めた: 退避した変更を戻すときにコンフリクトした。両方の変更を残せる機械的な衝突（版番号・一覧の追記）は解決してよい。どちらを残すか判断が要るものは衝突箇所を示して止まれ。退避した変更は stash に ${tag} の名前で残っている。解決したら \`git stash list\` で ${tag} の項目を探して drop しろ` }
    }
    const ref = (await git($, root, ['stash', 'list', '--format=%gd %gs'])).stdout.split('\n').find(l => l.includes(tag))?.split(' ')[0]
    if (ref) await git($, root, ['stash', 'drop', ref])
  }
  return { status: 'done', message: `取り込んだ: origin/${base} から ${behind} 件` }
}
