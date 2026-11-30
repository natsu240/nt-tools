import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { TEAM_MEMBERS } from '../shell/team-members'
import { memoryFs, ran, stubEngine, stubRepo } from '../testing'
import { awaitingApproval, ciGuide, judgeRollup, ruleOnlyApproval } from './ci'
import { withTickets } from './create'
import { envKeys, resolveReviewer } from './prepare'

describe('CI の結果', () => {
  test('失敗・実行中・通った（commit status の PENDING は添える）を分ける', () => {
    expect(judgeRollup([{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }])?.result).toBe('Failed')
    expect(judgeRollup([{ __typename: 'StatusContext', context: 'ci', state: 'ERROR' }])?.result).toBe('Failed')
    expect(judgeRollup([{ __typename: 'CheckRun', name: 'test', status: 'IN_PROGRESS' }])).toBeUndefined()
    expect(
      judgeRollup([
        { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SKIPPED' },
        { __typename: 'StatusContext', context: 'deploy', state: 'PENDING' },
      ]),
    ).toEqual({ result: 'Passed', pendingStatuses: ['deploy'] })
  })

  test('失敗と時間切れではマージさせない', () => {
    expect(ciGuide(1, { result: 'Failed', pendingStatuses: [] })).toContain('マージするな')
    expect(ciGuide(1, { result: 'Timeout', pendingStatuses: [] })).toContain('まだ終わっていない')
    expect(ciGuide(1, { result: 'Passed', pendingStatuses: ['deploy'] })).toContain('deploy')
  })

  test('人への依頼の項目も、ツールで実行できるなら自分で実行させる', () => {
    const guide = ciGuide(1, { result: 'Passed', pendingStatuses: [] })
    expect(guide).toContain('人への依頼として書かれた項目も、MCP は ToolSearch で、CLI は `command -v` で探して実行できるなら自分で実行しろ')
    expect(guide).not.toContain('人への依頼として書かれた項目は実行せず')
  })

  test('Approve 待ちの PR は CI が通ってもマージを案内せず、Approve 後に待ち直させる', () => {
    const guide = ciGuide(1, { result: 'Passed', pendingStatuses: ['deploy'] }, true)
    expect(guide).toContain('Approve が付くまでマージするな')
    expect(guide).toContain('mcp__nt-developer__ci_wait')
    expect(guide).not.toContain('mcp__nt-developer__pr_merge')
    expect(ciGuide(1, { result: 'Passed', pendingStatuses: [] }, false)).toContain('mcp__nt-developer__pr_merge（pr: 1）')
  })

  test('Approve が必須のリポジトリと、reviewer が付いて Approve がまだ無い PR を Approve 待ちにする', () => {
    const me = { login: 'me' }
    expect(awaitingApproval({ author: me, reviewDecision: 'REVIEW_REQUIRED' })).toBe(true)
    expect(awaitingApproval({ author: me, reviewDecision: 'CHANGES_REQUESTED' })).toBe(true)
    expect(awaitingApproval({ author: me, reviewDecision: '', reviewRequests: [{ login: 'honda' }], latestReviews: [] })).toBe(true)
    expect(awaitingApproval({ author: me, reviewDecision: '', reviewRequests: [], latestReviews: [{ author: { login: 'honda' }, state: 'COMMENTED' }] })).toBe(true)
    expect(awaitingApproval({ author: me, reviewDecision: '', reviewRequests: [], latestReviews: [{ author: { login: 'honda' }, state: 'APPROVED' }] })).toBe(false)
    expect(awaitingApproval({ author: me, reviewDecision: 'APPROVED', reviewRequests: [{ login: 'honda' }] })).toBe(false)
  })

  test('reviewer も自分以外のレビューも無い PR は待たせない', () => {
    expect(awaitingApproval({ author: { login: 'me' }, reviewDecision: null, reviewRequests: [], latestReviews: [{ author: { login: 'me' }, state: 'COMMENTED' }] })).toBe(false)
  })

  test('merge.admin なら Approve 必須のルールだけが残る PR を待たせず、reviewer 付きは待たせる', () => {
    const me = { login: 'me' }
    const ruleOnly = { author: me, reviewDecision: 'REVIEW_REQUIRED', reviewRequests: [], latestReviews: [] }
    expect(ruleOnlyApproval(ruleOnly)).toBe(true)
    expect(awaitingApproval(ruleOnly, true)).toBe(false)
    expect(awaitingApproval(ruleOnly, false)).toBe(true)
    expect(awaitingApproval({ ...ruleOnly, reviewRequests: [{ login: 'honda' }] }, true)).toBe(true)
    expect(awaitingApproval({ ...ruleOnly, latestReviews: [{ author: { login: 'honda' }, state: 'COMMENTED' }] }, true)).toBe(true)
    expect(awaitingApproval({ author: me, reviewDecision: 'CHANGES_REQUESTED', latestReviews: [{ author: { login: 'honda' }, state: 'CHANGES_REQUESTED' }] }, true)).toBe(true)
  })

  test('ci_wait は claude.local.json の merge.admin を読み、Approve 必須のルールだけならマージを案内する', async ($, on) => {
    stubEngine(on)
    on('env.get', ($, e) => ({ value: e.name === 'NT_UNATTENDED' ? '1' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    memoryFs(on, new Map([['/repo/claude.local.json', JSON.stringify({ merge: { admin: true } })]]))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('--git-common-dir')) return ran('/repo/.git\n')
      if (argv.includes('pr checks')) return ran('no checks reported')
      if (argv.includes('reviewRequests')) return ran(JSON.stringify({ author: { login: 'me' }, reviewDecision: 'REVIEW_REQUIRED', reviewRequests: [], latestReviews: [] }))
      return ran('')
    })
    const result = await $.tool.call({ tool: 'mcp__nt-developer__ci_wait', pr: 7 } as never)
    expect(String(result.result)).toContain('mcp__nt-developer__pr_merge（pr: 7）')
    expect(String(result.result)).not.toContain('Approve が付くまでマージするな')
  })

  test('裏の ci_wait は届かなければ待ち直すよう返し、届けられなかったら toast と待ち直しの指示を送る', async ($, on) => {
    const toasts = stubEngine(on)
    const clock = mock.clock(on)
    on('env.get', () => ({ value: undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('fs.list', () => ({ value: [] }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('statusCheckRollup')) return ran('<html>')
      return ran('')
    })
    const prompts: string[] = []
    on('prompt.submit', ($, e) => {
      prompts.push(e.text)
      return { text: e.text } as never
    })
    const result = await $.tool.call({ tool: 'mcp__nt-developer__ci_wait', pr: 7 } as never)
    expect(String(result.result)).toContain('全部終わっていればマージせず mcp__nt-developer__ci_wait（pr: 7）で待ち直せ。まだ走っていれば待ち直さずに待て')
    await clock.advance(1)
    expect(toasts.some(t => t.includes('PR #7 の CI 待ちの結果を届けられなかった'))).toBe(true)
    expect(prompts.at(-1)).toContain('マージせず mcp__nt-developer__ci_wait（pr: 7）で待ち直せ')
  })

  test('ci_wait は PR のレビューの状態を引き、Approve 待ちならマージを案内しない', async ($, on) => {
    stubEngine(on)
    on('env.get', ($, e) => ({ value: e.name === 'NT_UNATTENDED' ? '1' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('fs.list', () => ({ value: [] }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('pr checks')) return ran('no checks reported')
      if (argv.includes('reviewRequests')) return ran(JSON.stringify({ author: { login: 'me' }, reviewDecision: '', reviewRequests: [{ login: 'honda' }], latestReviews: [] }))
      return ran('')
    })
    const result = await $.tool.call({ tool: 'mcp__nt-developer__ci_wait', pr: 7 } as never)
    expect(String(result.result)).toContain('Approve が付くまでマージするな')
    expect(String(result.result)).not.toContain('mcp__nt-developer__pr_merge')
  })
})

describe('PR の準備', () => {
  const team = { members: [{ login: 'taro-y', aliases: ['太郎'] }, { login: 'jiro', aliases: ['じろう', 'jj'] }, { login: 'jiro2', aliases: ['jj'] }], excluded: { offshore: [] } }

  test('reviewer の別名を login にし、複数に当たれば ambiguous にする', () => {
    expect(resolveReviewer('太郎', team)).toEqual({ query: '太郎', status: 'resolved', login: 'taro-y' })
    expect(resolveReviewer('jj', team).status).toBe('ambiguous')
    expect(resolveReviewer('someone', team)).toEqual({ query: 'someone', status: 'resolved', login: 'someone' })
    expect(resolveReviewer('山田さん', team).status).toBe('unresolved')
  })

  test('追加した差分から環境変数のキーを拾う', () => {
    const diff = ['+++ b/.env.example', '+API_KEY=xxx', '+++ b/app/a.ts', "+const u = process.env.BASE_URL", "+$x = env('DB_HOST');", '-OLD=1'].join('\n')
    expect(envKeys(diff)).toEqual(['API_KEY', 'BASE_URL', 'DB_HOST'])
  })
})

describe('マージ済みの PR があるブランチ', () => {
  /** headRef のコミットが sha で、マージ済みの PR #4083（head は abc）が引けるときの mode と、PR の検索に使ったコマンド。 */
  async function prepareMerged($: Engine, on: On, sha: string, input: Record<string, unknown>, headRef: string): Promise<{ mode: string; pr: { number: number } | null; lists: string[] }> {
    stubEngine(on)
    memoryFs(on, new Map())
    const lists: string[] = []
    on('session.cwd', () => ({ value: '/repo' }))
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--show-toplevel') || argv.includes('--git-dir')) return ran('/repo\n')
      if (argv.includes('pr list --head')) {
        lists.push(argv)
        return ran(JSON.stringify({ number: 4083, state: 'MERGED', author: { login: 'me' }, baseRefName: 'staging', headRefOid: 'abc' }))
      }

      if (argv.endsWith(`rev-parse ${headRef}`)) return ran(`${sha}\n`)
      if (argv.includes('symbolic-ref --quiet')) return ran('feature\n')
      if (argv.includes('rev-list --count')) return ran('0\n')
      return ran('')
    })
    const r = await $.tool.call({ tool: 'mcp__nt-developer__pr_prepare', ...input } as never)

    return { ...(JSON.parse(String(r.result)) as { mode: string; pr: { number: number } | null }), lists }
  }

  const offshore = { base: 'staging', head: 'develop-offshore' }

  test('使い回しの head へマージ後にコミットが積まれていれば、古い PR を使わずに作る', async ($, on) => {
    const { mode, pr } = await prepareMerged($, on, 'def', offshore, 'origin/develop-offshore')
    expect(mode).toBe('create')
    expect(pr).toBeNull()
  })

  test('使い回しの head が動いていなければ merged を返す', async ($, on) => {
    const { mode, pr } = await prepareMerged($, on, 'abc', offshore, 'origin/develop-offshore')
    expect(mode).toBe('merged')
    expect(pr?.number).toBe(4083)
  })

  test('今のブランチは HEAD と比べ、動いていれば作る', async ($, on) => {
    expect((await prepareMerged($, on, 'def', {}, 'HEAD')).mode).toBe('create')
  })

  test('今のブランチの HEAD が動いていなければ merged を返し、base を問わず PR を探す', async ($, on) => {
    const { mode, lists } = await prepareMerged($, on, 'abc', {}, 'HEAD')
    expect(mode).toBe('merged')
    expect(lists[0]).toContain('(map(select(.state == "OPEN")) + .)[0]')
  })

  test('base を渡したら open の PR は base を問わず拾い、それ以外の PR だけ base で絞る', async ($, on) => {
    const { lists } = await prepareMerged($, on, 'abc', offshore, 'origin/develop-offshore')
    expect(lists[0]).toContain('(map(select(.state == "OPEN")) + map(select(.baseRefName == "staging")))[0]')
  })
})

const CONFIG = { worktree: { baseBranch: 'develop', name: 'issue-<番号>' } }

async function prepareBase($: Engine, input: Record<string, unknown> = {}): Promise<{ base: string; base_candidates: string[] }> {
  const r = await $.tool.call({ tool: 'mcp__nt-developer__pr_prepare', ...input } as never)
  return JSON.parse(String(r.result)) as { base: string; base_candidates: string[] }
}

const baseSync = ($: Engine) => $.tool.call({ tool: 'mcp__nt-developer__base_sync' } as never)

describe('比較元をワークツリーの元ブランチから決める', () => {
  test('PR の準備は今のブランチの branch.<名前>.base を base にし、候補を返さない', async ($, on) => {
    stubRepo(on, { config: CONFIG, bases: { feature: 'refs/remotes/origin/staging' }, refs: ['staging', 'develop'] })
    expect(await prepareBase($)).toMatchObject({ base: 'staging', base_candidates: [] })
  })

  test('PR の準備で head を渡したら head の元ブランチを使う', async ($, on) => {
    stubRepo(on, { config: CONFIG, bases: { feature: 'refs/remotes/origin/staging', 'dev-x': 'develop' }, refs: ['staging', 'develop'] })
    expect((await prepareBase($, { head: 'dev-x' })).base).toBe('develop')
  })

  test('PR の準備で base を渡したらそれを優先する', async ($, on) => {
    stubRepo(on, { config: CONFIG, bases: { feature: 'refs/remotes/origin/staging' }, refs: ['staging'] })
    expect((await prepareBase($, { base: 'main' })).base).toBe('main')
  })

  test('PR の準備は claude.local.json の pr.noReviewer なら reviewer の候補を空で返す', async ($, on) => {
    stubRepo(on, { config: { ...CONFIG, pr: { noReviewer: true } }, refs: ['develop'] })
    expect(await prepareBase($)).toMatchObject({ reviewer_choices: [] })
  })

  test('PR の準備は pr.noReviewer が無ければ reviewer の候補を3人返す', async ($, on) => {
    stubRepo(on, { config: CONFIG, refs: ['develop'] })
    expect(((await prepareBase($)) as unknown as { reviewer_choices: unknown[] }).reviewer_choices).toHaveLength(3)
  })

  test('取り込みは branch.<名前>.base が origin にあればそれを使う', async ($, on) => {
    stubRepo(on, { config: CONFIG, bases: { feature: 'refs/remotes/origin/staging' }, refs: ['staging'] })
    expect((await baseSync($)).result).toContain('origin/staging から遅れていない')
  })

  test('取り込みは origin に無い値を使わず設定値に戻る', async ($, on) => {
    stubRepo(on, { config: CONFIG, bases: { feature: 'abc1234' } })
    expect((await baseSync($)).result).toContain('origin/develop から遅れていない')
  })

  test('取り込みは branch.<名前>.base が無ければ設定値を使う', async ($, on) => {
    stubRepo(on, { config: CONFIG })
    expect((await baseSync($)).result).toContain('origin/develop から遅れていない')
  })
})

describe('PR の作成', () => {
  test('本文に他リポジトリの参照があれば、push も作成もせずに止める', async ($, on) => {
    stubEngine(on)
    const runs: string[] = []
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('clock.now', () => ({ value: 1 }))
    on('fs.write', () => ({ value: undefined }))
    on('fs.read', ($, e) => (e.path.endsWith('.md') ? { value: 'other/repo#3 を参照' } : { deny: 'ENOENT' }))
    on('process.run', ($, e) => {
      runs.push(e.argv.join(' '))
      return e.argv.includes('--show-toplevel') ? ran('/repo\n') : ran('')
    })
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_create', title: 't', body: 'other/repo#3 を参照', base: 'main' } as never)
    expect(String(result.result)).toContain('他リポジトリ')
    expect(runs.some(r => r.includes(' push ') || r.includes('pr create'))).toBe(false)
  })

  test('本文に無いパスの attach なら push も作成もせずに止め、同じパスなら作る', async ($, on) => {
    stubEngine(on)
    const runs: string[] = []
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('clock.now', () => ({ value: 1 }))
    on('fs.write', () => ({ value: undefined }))
    on('fs.read', () => ({ deny: 'ENOENT' }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      runs.push(argv)
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('symbolic-ref')) return ran('feature\n')
      if (argv.includes('pr create')) return ran('https://github.com/o/r/pull/7\n')
      return ran('')
    })
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    const create = (path: string) => $.tool.call({ tool: 'mcp__nt-developer__pr_create', title: 't', body: `![前](${path})`, base: 'main', attach: ['/s/before-01.png#前'] } as never)
    expect(String((await create('before-01.png')).result)).toContain('何も書いていない')
    expect(runs.some(r => r.includes(' push ') || r.includes('pr create'))).toBe(false)
    await create('/s/before-01.png')
    expect(runs.some(r => r.includes('pr create') && r.includes('--attach'))).toBe(true)
  })

  /** ブランチ branch で PR 7 を作り、Issue の ID の問い合わせを fails 回だけ失敗させて issues を紐付ける。 */
  async function createLinking($: Engine, on: On, branch: string, issues: number[], fails: number) {
    stubEngine(on)
    const runs: string[] = []
    let failures = 0
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('clock.now', () => ({ value: 1 }))
    on('fs.write', () => ({ value: undefined }))
    on('fs.read', () => ({ deny: 'ENOENT' }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      runs.push(argv)
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('symbolic-ref')) return ran(`${branch}\n`)
      if (argv.includes('pr create')) return ran('https://github.com/o/r/pull/7\n')
      if (argv.startsWith('gh pr view 7 --json id')) return ran('PR_7\n')
      if (argv.includes('title,url')) return ran('', 1)
      if (argv.startsWith('gh issue view')) return failures++ < fails ? ran('', 1, 'HTTP 502') : ran('I_1\n')
      return ran('')
    })
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_create', title: 't', body: '本文', base: 'main', issues } as never)
    return { message: String(result.result), mutations: runs.filter(r => r.startsWith('gh api graphql')).length }
  }

  test('Issue の紐付けに失敗しても、やり直して紐付けば何も知らせない', async ($, on) => {
    const { message, mutations } = await createLinking($, on, 'issue-5', [5], 2)
    expect(mutations).toBe(1)
    expect(message).not.toContain('紐付けられなかった')
  })

  test('最後まで紐付けられなくても止めず、ブランチの Issue はマージ後に閉じ、それ以外は手で閉じるよう知らせる', async ($, on) => {
    const { message, mutations } = await createLinking($, on, 'issue-5', [5, 6], 99)
    expect(mutations).toBe(0)
    expect(message).toContain('HTTP 502')
    expect(message).not.toContain('報告して止まれ')
    expect(message).toContain('#5 はマージ後の後始末がブランチから引いて閉じる')
    expect(message).toContain('#6 はブランチから引けない')
  })

  test('ブランチ名の Issue の状態を In review へ進める', async ($, on) => {
    stubEngine(on)
    const sets: string[] = []
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('clock.now', () => ({ value: 1 }))
    on('fs.write', () => ({ value: undefined }))
    on('fs.read', () => ({ deny: 'ENOENT' }))
    const statuses = [
      { id: 'P', name: 'In progress', category: { key: 'started' } },
      { id: 'R', name: 'In review', category: { key: 'started' } },
    ]
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('symbolic-ref')) return ran('issue-5\n')
      if (argv.includes('remote get-url')) return ran('git@github.com:o/r.git\n')
      if (argv.includes('pr create')) return ran('https://github.com/o/r/pull/7\n')
      if (argv.includes('planningStatuses')) return ran(JSON.stringify({ data: { repository: { planningStatuses: { nodes: statuses }, issue: { id: 'I_5', status: { id: 'P' } } } } }))
      if (argv.includes('setIssueStatus')) sets.push(argv)
      return ran('')
    })
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_create', title: 't', body: '本文', base: 'main' } as never)
    expect(sets).toHaveLength(1)
    expect(sets[0]).toContain('status=R')
    expect(String(result.result)).toContain('Issue #5 の状態を In review にした')
  })

  test('reviewer 付きで作ったら CI を待たず、Approve が付くまでマージさせない', async ($, on) => {
    stubEngine(on)
    const runs: string[] = []
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('clock.now', () => ({ value: 1 }))
    on('fs.write', () => ({ value: undefined }))
    on('fs.read', () => ({ deny: 'ENOENT' }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      runs.push(argv)
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('symbolic-ref')) return ran('feature\n')
      if (argv.includes('pr create')) return ran('https://github.com/o/r/pull/7\n')
      return ran('')
    })
    const draft = { question: 'PR 本文の下書きをこの内容で作っていい？', header: '下書き', multiSelect: false, options: [{ label: 'はい' }, { label: 'いいえ' }] }
    on('tool.call', ($, e) => (e.tool === 'AskUserQuestion' ? { result: { questions: [draft], answers: { [draft.question]: 'はい' } } } : { result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    await $.tool.call({ tool: 'AskUserQuestion', questions: [draft] } as never)
    const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_create', title: 't', body: '本文', base: 'main', reviewers: ['honda'] } as never)
    expect(runs.some(r => r.includes('pr create'))).toBe(true)
    expect(String(result.result)).toContain('Approve が付くまでマージするな')
    expect(String(result.result)).not.toContain('CI を裏で待ち始めた')
  })
})

describe('PR 本文の対象チケット', () => {
  const own = { n: 5, line: '- [#5 計画](https://github.com/o/r/issues/5)' }

  test('なし の1行だけなら置き換え、ほかの節は変えない', () => {
    const body = '## 影響範囲\n\nA\n\n## 対象チケット\n\nなし（チケットの無い作業）\n\n## 懸念点\n\nB\n'
    expect(withTickets(body, [own])).toBe('## 影響範囲\n\nA\n\n## 対象チケット\n\n- [#5 計画](https://github.com/o/r/issues/5)\n\n## 懸念点\n\nB\n')
  })

  test('既に載っている Issue は足さず、載っていない Issue は末尾に足す', () => {
    const listed = '## 対象チケット\n\n- [#5 計画](https://github.com/o/r/issues/5)\n'
    expect(withTickets(listed, [own])).toBe(listed)
    expect(withTickets('## 対象チケット\n\n- https://github.com/o/r/issues/5\n', [own])).toBe('## 対象チケット\n\n- https://github.com/o/r/issues/5\n')
    expect(withTickets('## 対象チケット\n\n- [#55 別](https://github.com/o/r/issues/55)', [own])).toBe('## 対象チケット\n\n- [#55 別](https://github.com/o/r/issues/55)\n- [#5 計画](https://github.com/o/r/issues/5)')
  })

  test('節が無ければ本文の末尾に節を足し、入れる Issue が無ければ変えない', () => {
    expect(withTickets('## 変更概要\n\nA\n', [own])).toBe('## 変更概要\n\nA\n\n## 対象チケット\n\n- [#5 計画](https://github.com/o/r/issues/5)\n')
    expect(withTickets('## 対象チケット\n\nなし（チケットの無い作業）\n', [])).toBe('## 対象チケット\n\nなし（チケットの無い作業）\n')
  })

  test('pr_create はブランチの Issue を本文に入れて PR を作る', async ($, on) => {
    stubEngine(on)
    const files = new Map<string, string>()
    memoryFs(on, files)
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('clock.now', () => ({ value: 1 }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('symbolic-ref')) return ran('issue-5\n')
      if (argv.includes('title,url')) return ran(JSON.stringify({ title: '計画', url: 'https://github.com/o/r/issues/5' }))
      if (argv.includes('pr create')) return ran('https://github.com/o/r/pull/7\n')
      return ran('')
    })
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    await $.tool.call({ tool: 'mcp__nt-developer__pr_create', title: 't', body: '## 対象チケット\n\nなし（チケットの無い作業）\n', base: 'main' } as never)
    expect(files.get('/home/u/.claude/state/pr-create/1.md')).toContain('- [#5 計画](https://github.com/o/r/issues/5)')
    expect(files.get('/home/u/.claude/state/pr-create/1.md')).not.toContain('なし')
  })
})

describe('こちらでマージする旨を書いてよいか', () => {
  const ME = 'natsu240'
  const OFFSHORE = TEAM_MEMBERS.excluded.offshore[0] ?? ''
  const [COLLEAGUE = '', COLLEAGUE2 = ''] = TEAM_MEMBERS.members.map(m => m.login).filter(login => login.toLowerCase() !== ME && !TEAM_MEMBERS.excluded.offshore.includes(login))
  const PRS: Record<string, { author: string; latestReviews?: object[]; reviewRequests?: object[] }> = {
    '20': { author: OFFSHORE, latestReviews: [{ author: { login: COLLEAGUE }, state: 'APPROVED' }, { author: { login: COLLEAGUE2 }, state: 'APPROVED' }], reviewRequests: [{ login: ME }] },
    '21': { author: OFFSHORE, latestReviews: [{ author: { login: COLLEAGUE }, state: 'DISMISSED' }], reviewRequests: [{ login: COLLEAGUE2 }] },
    '40': { author: COLLEAGUE },
  }

  async function check($: Engine, input: Record<string, unknown>): Promise<string> {
    return String((await $.tool.call({ tool: 'mcp__nt-developer__merge_promise_check', ...input } as never)).result)
  }

  test('自分以外の社内メンバーが全員 Approve 済みのオフショアの PR だけ書いてよいと返し、未 Approve・依頼中・社内の他人の PR は理由つきで書くなと返す', async ($, on) => {
    stubEngine(on)
    const views: string[] = []
    on('session.cwd', () => ({ value: '/repo' }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('api user')) return ran(`${ME}\n`)
      const pr = PRS[e.argv[3] ?? '']
      if (pr === undefined) return ran('', 1)
      views.push(argv)
      if (argv.includes('reviewRequests')) return ran(JSON.stringify({ ...pr, author: { login: pr.author } }))
      return ran(`${pr.author}\n`)
    })
    expect(await check($, { pr: 20, repo: 'o/r' })).toContain('書いてよい')
    expect(views.every(v => v.includes('-R o/r'))).toBe(true)
    const notLast = await check($, { pr: 21 })
    expect(notLast).toContain('書くな')
    expect(notLast).toContain(`${COLLEAGUE}（DISMISSED）`)
    expect(notLast).toContain(`${COLLEAGUE2}（依頼中）`)
    expect(await check($, { pr: 40 })).toContain('excluded.offshore')
    expect(await check($, { pr: 99 })).toContain('作成者を取得できなかった')
  })
})

describe('push で外れた Approve の再依頼', () => {
  const dismissed = { author: { login: 'me' }, reviewDecision: 'REVIEW_REQUIRED', reviews: [{ author: { login: 'honda' }, state: 'DISMISSED' }, { author: { login: 'honda' }, state: 'COMMENTED' }], reviewRequests: [] }

  async function rerequest($: Engine, on: Parameters<typeof stubEngine>[0], view: object | object[], pushDismissed = '1\n2\n'): Promise<{ text: string; runs: string[] }> {
    const views = Array.isArray(view) ? [...view] : [view]
    stubEngine(on)
    const runs: string[] = []
    on('env.get', () => ({ value: undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      runs.push(argv)
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('reviewRequests')) return ran(JSON.stringify(views.length > 1 ? views.shift() : views[0]))
      if (argv.includes('nameWithOwner')) return ran('o/r\n')
      if (argv.includes('repos/o/r/issues/7/timeline')) return ran(pushDismissed)
      if (argv.includes('repos/o/r/pulls/7/reviews')) return ran('1 honda\n2 sato\n')
      return ran('')
    })
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr-followup' } as never)
    const result = await $.tool.call({ tool: 'mcp__nt-developer__review_rerequest', pr: 7 } as never)
    return { text: String(result.result), runs }
  }

  test('外れた Approve のレビュアーへ再依頼し、締めを再承認の依頼にさせる', async ($, on) => {
    const { text, runs } = await rerequest($, on, dismissed)
    expect(runs.some(r => r.includes('api -X POST repos/o/r/pulls/7/requested_reviewers -f reviewers[]=honda'))).toBe(true)
    expect(text).toContain('honda にレビューを再依頼した')
    expect(text).toContain('@honda へ再承認を依頼しろ')
  })

  test('前の push で外れたままの人がいても、残った Approve が外れるのを待って両方へ再依頼する', async ($, on) => {
    const before = { author: { login: 'me' }, reviewDecision: 'APPROVED', reviews: [{ author: { login: 'honda' }, state: 'DISMISSED' }, { author: { login: 'sato' }, state: 'APPROVED' }], reviewRequests: [] }
    const after = { ...before, reviewDecision: 'REVIEW_REQUIRED', reviews: [{ author: { login: 'honda' }, state: 'DISMISSED' }, { author: { login: 'sato' }, state: 'DISMISSED' }] }
    const { text, runs } = await rerequest($, on, [before, after])
    expect(runs.some(r => r.includes('requested_reviewers -f reviewers[]=honda -f reviewers[]=sato'))).toBe(true)
    expect(text).toContain('@honda @sato へ再承認を依頼しろ')
  })

  test('手で外したレビュー・外れた Request changes には再依頼しない', async ($, on) => {
    const { text, runs } = await rerequest($, on, dismissed, '')
    expect(runs.some(r => r.includes('requested_reviewers'))).toBe(false)
    expect(text).toContain('外れていない')
  })

  test('依頼中のレビュアーには再依頼せず、締めの指示だけ返す', async ($, on) => {
    const { text, runs } = await rerequest($, on, { ...dismissed, reviewRequests: [{ login: 'honda' }] })
    expect(runs.some(r => r.includes('requested_reviewers'))).toBe(false)
    expect(text).toContain('依頼中のまま')
    expect(text).toContain('@honda へ再承認を依頼しろ')
  })

  test('Approve が外れないリポジトリでは見直してから何もしない', async ($, on) => {
    const { text, runs } = await rerequest($, on, { author: { login: 'me' }, reviewDecision: 'APPROVED', reviews: [{ author: { login: 'honda' }, state: 'APPROVED' }], reviewRequests: [] })
    expect(runs.filter(r => r.includes('reviewRequests'))).toHaveLength(4)
    expect(runs.some(r => r.includes('requested_reviewers'))).toBe(false)
    expect(text).toContain('外れていない')
  })

  test('レビューが無い PR は待たずに何もしない', async ($, on) => {
    const { text, runs } = await rerequest($, on, { author: { login: 'me' }, reviewDecision: '', reviews: [], reviewRequests: [] })
    expect(runs.some(r => r.startsWith('sleep'))).toBe(false)
    expect(text).toContain('外れていない')
  })
})
