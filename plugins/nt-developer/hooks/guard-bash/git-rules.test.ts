import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { TEAM_MEMBERS } from '../shell/team-members'
import { ran, stubEngine } from '../testing'
import { rewriteBashCommand } from './rewrite'

type Runner = (argv: readonly string[]) => ReturnType<typeof ran> | undefined

/** Bash の実行・git と gh・ファイル・作業ディレクトリに答える。runner が undefined を返したコマンドは失敗にする。 */
function gitEngine(on: On, runner: Runner = () => undefined, options: { files?: Record<string, string>; fail?: (command: string) => boolean; ran?: string[] } = {}) {
  stubEngine(on)
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('clock.now', () => ({ value: 1_000_000_000 }))
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('fs.read', ($, e) => {
    const text = Object.entries(options.files ?? {}).find(([suffix]) => e.path.endsWith(suffix))?.[1]
    return text === undefined ? { deny: 'ENOENT' } : { value: text }
  })
  on('process.run', ($, e) => runner(e.argv) ?? ran('', 1))
  on('tool.call', ($, e) => {
    if (e.tool !== 'Bash') return { result: '' } as never
    const command = (e as { command: string }).command
    options.ran?.push(command)
    if (options.fail?.(command)) return { isError: true, result: 'Error', text: 'Error' } as never
    return { result: { stdout: '', stderr: '', interrupted: false } } as never
  })
}

async function denial($: Engine, command: string): Promise<string | undefined> {
  return (await $.tool.call({ tool: 'Bash', command } as never)).deny
}

function cases(title: string, expected: 'deny' | 'pass', commands: readonly string[], runner?: Runner) {
  test(title, async ($, on) => {
    gitEngine(on, runner)
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    for (const command of commands) {
      for (const skill of ['implement', 'commit', 'pr', 'pr-comment']) await $.tool.call({ tool: 'Skill', skill } as never)
      expect([command, (await denial($, command)) !== undefined]).toEqual([command, expected === 'deny'])
    }
  })
}

describe('データベースの作り直し', () => {
  cases('作り直しと中身を消す SQL は止める', 'deny', [
    'php artisan migrate:fresh',
    'docker compose exec app php artisan migrate:fresh --seed',
    'php artisan db:wipe',
    'mysql -u root -e "TRUNCATE TABLE users"',
    'psql -U postgres -c "DROP DATABASE app"',
    'mysql -u root -e "drop table users"',
    'php artisan db --execute="TRUNCATE users"',
    'mysql -u root -e "DROP TABLE users" && echo test_db',
  ])
  cases('test_db・読み取り・メッセージの中の語は止めない', 'pass', [
    'php artisan migrate:fresh --database=test_db',
    'mysql -u root test_db -e "TRUNCATE TABLE users"',
    'php artisan migrate',
    "grep -rn 'TRUNCATE' ./database",
    "git commit -m 'DROP TABLE を含む migration を削除した'",
    'mysql -u root -e "SELECT * FROM users LIMIT 10"',
  ])
})

describe('ワークツリーの作り方', () => {
  cases('git worktree add と、--agent と --prompt が揃わない orca worktree create は止める', 'deny', [
    'git worktree add ../wt -b issue-1',
    'git -C /tmp/repo worktree add --detach /tmp/wt',
    '/usr/bin/git worktree add ../wt issue-1',
    'orca worktree create --repo path:/r --name a',
    'orca worktree create --repo path:/r --name a --agent claude',
    'git status && orca worktree create --repo path:/r --prompt x',
  ])
  cases('一覧・削除・ヘルプ・揃った create・本文の中の語は止めない', 'pass', [
    'git worktree list --porcelain',
    'git worktree remove ../wt',
    "orca worktree create --repo path:/r --name a --agent claude --prompt 'x'",
    'orca worktree create --help',
    "grep -rn 'git worktree add' ./docs",
    "git commit -m 'orca worktree create を直した'",
  ])
  test('git worktree add の拒否文は、Issue の番号が要るのは worktree.name に <番号> があるときだけで、読むだけなら git archive で済むと案内する', async ($, on) => {
    gitEngine(on)
    const reason = (await denial($, 'git worktree add --detach /tmp/wt origin/main')) ?? ''
    expect([reason.includes('<番号> が無ければ、Issue の無い作業は label だけで作れる'), reason.includes('git archive')]).toEqual([true, true])
  })
})

describe('シークレットの git add', () => {
  const FILES = {
    '/repo/.env': 'DB_PASSWORD=prod\n',
    '/repo/certs/key.pem': '-----BEGIN RSA PRIVATE KEY-----\nx\n',
    '/repo/config/.env.production': `GITHUB_TOKEN=ghp_${'a'.repeat(36)}\n`,
    '/repo/.env.test': 'DB_PASSWORD=secret\nAPP_KEY=base64:dummy\n',
    '/repo/.env.ci': `STRIPE_SECRET_KEY=sk_live_${'a'.repeat(24)}\n`,
    '/repo/.env.testing': `SERVICE_TOKEN=${'x9'.repeat(16)}\n`,
    '/repo/.env.example': 'API_KEY=\n',
    '/repo/certs/ca.pem': '-----BEGIN CERTIFICATE-----\nx\n',
  }

  /** ファイルの中身を持たせて、止めるかどうかを確かめる。 */
  function contentCases(title: string, expected: 'deny' | 'pass', commands: readonly string[]) {
    test(title, async ($, on) => {
      gitEngine(on, undefined, { files: FILES })
      for (const command of commands) {
        for (const skill of ['implement', 'commit']) await $.tool.call({ tool: 'Skill', skill } as never)
        expect([command, (await denial($, command)) !== undefined]).toEqual([command, expected === 'deny'])
      }
    })
  }

  contentCases('秘密の値が入ったファイル・読めないファイルは止める', 'deny', [
    'git add .env',
    'git add certs/key.pem',
    'git add "config/.env.production"',
    'git add secrets.yml',
    'git add .env.ci',
    'git add .env.testing',
  ])
  contentCases('ダミーの値だけのファイル・公開用の証明書・パス無指定の -A・git add .・メッセージの中の語は止めない', 'pass', [
    'git add -A',
    'git add .',
    'git add .env.test',
    'git add .env.example',
    'git add certs/ca.pem',
    'git add config/secrets.yml.enc',
    'git add -A src/',
    "git commit -m 'git add . を止めた'",
    'git add src/app.ts',
  ])
  cases('追跡済みのシークレットは止めない', 'pass', ['git add .env'], argv => (argv.includes('ls-files') ? ran() : undefined))
})

const ME = 'natsu240'
const OFFSHORE = TEAM_MEMBERS.excluded.offshore[0] ?? ''
const COLLEAGUE = TEAM_MEMBERS.members.find(m => m.login.toLowerCase() !== ME && !TEAM_MEMBERS.excluded.offshore.includes(m.login))?.login ?? ''

const COLLEAGUE2 = TEAM_MEMBERS.members.find(m => ![ME, COLLEAGUE.toLowerCase()].includes(m.login.toLowerCase()))?.login ?? ''

/** レビューの状態。20 は自分以外の社内メンバーが全員 Approve 済み、21 は COMMENTED と DISMISSED が残り、22 は回答待ちの依頼が残る。23 は引けない。 */
const REVIEWS: Record<string, object> = {
  '20': {
    latestReviews: [
      { author: { login: ME }, state: 'COMMENTED' },
      { author: { login: COLLEAGUE }, state: 'APPROVED' },
      { author: { login: OFFSHORE }, state: 'COMMENTED' },
      { author: { login: 'copilot-pull-request-reviewer' }, state: 'COMMENTED' },
    ],
    reviewRequests: [{ login: 'copilot-pull-request-reviewer' }],
  },
  '21': {
    latestReviews: [
      { author: { login: COLLEAGUE }, state: 'COMMENTED' },
      { author: { login: COLLEAGUE2 }, state: 'DISMISSED' },
    ],
    reviewRequests: [],
  },
  '22': { latestReviews: [{ author: { login: COLLEAGUE }, state: 'APPROVED' }], reviewRequests: [{ login: COLLEAGUE2 }, { login: ME }] },
}

/** PR 12 は自分、20〜23 はオフショア、30 は dependabot、40 は社内の他人が作った PR として gh に答える。 */
const authors: Runner = argv => {
  if (argv.includes('user')) return ran(`${ME}\n`)
  const pr = argv[3] ?? ''
  const login = { '12': ME.toUpperCase(), '20': OFFSHORE.toLowerCase(), '21': OFFSHORE, '22': OFFSHORE, '23': OFFSHORE, '30': 'app/dependabot', '40': COLLEAGUE }[pr]
  if (login === undefined) return undefined
  if (argv.includes('author')) return ran(`${login}\n`)
  const reviews = REVIEWS[pr]
  if (argv.includes('author,reviewDecision,reviewRequests,latestReviews,reviews') && reviews !== undefined) return ran(JSON.stringify({ author: { login }, ...reviews }))
  return undefined
}

/** 作成者に答えたうえで、止める・止めないかを確かめる。 */
function authorCases(title: string, expected: 'deny' | 'pass', commands: readonly string[], files: Record<string, string> = {}) {
  test(title, async ($, on) => {
    gitEngine(on, authors, { files })
    for (const command of commands) {
      for (const skill of ['implement', 'commit', 'pr', 'pr-comment']) await $.tool.call({ tool: 'Skill', skill } as never)
      const reason = await denial($, command)
      expect([command, expected === 'deny' ? /excluded\.offshore|GraphQL・curl/.test(reason ?? '') : reason === undefined]).toEqual([command, true])
    }
  })
}

describe('マージと pull', () => {
  cases('番号を省いたマージ・squash は止める', 'deny', [
    'gh pr merge --merge',
    'gh pr merge 12 --squash',
    'gh pr merge 12 -s',
    'gh -R o/r pr merge --merge',
    'gh --repo=o/r pr merge 12 --squash',
  ])
  authorCases('自分・オフショア・dependabot の PR のマージと、マージでない呼び出しは止めない', 'pass', [
    'gh pr merge 12 --merge --delete-branch',
    'gh -R o/r pr merge 12 --merge',
    'gh pr merge 20 --merge',
    'gh pr merge 30 --merge --auto',
    'gh pr merge 40 --disable-auto',
    'gh api repos/o/r/pulls/12/merge -X PUT -f merge_method=merge',
    'gh api repos/o/r/pulls/40/merge',
    'gh api repos/o/r/pulls/40',
    'gh pr view 40 --json author',
    'git pull --ff-only',
  ])
  authorCases('社内の他人の PR のマージと、PR を特定できないマージは止める', 'deny', [
    'gh pr merge 40 --merge',
    'gh pr merge 40 --merge --auto',
    'gh pr merge 41 --merge',
    'gh -R o/r pr merge 40 --merge',
    'gh api repos/o/r/pulls/40/merge -X PUT',
    'gh api -X PUT "repos/{owner}/{repo}/pulls/40/merge" -f merge_method=merge',
    "gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId } }'",
    'curl -X PUT -H "Authorization: token x" https://api.github.com/repos/o/r/pulls/40/merge',
    'gh pr merge 12 --merge && gh pr merge 40 --merge',
    'gh pr merge 12 --merge; gh api repos/o/r/pulls/40/merge -X PUT',
    'gh pr merge 40 --disable-auto && gh pr merge 40 --merge',
    'gh api graphql --input /repo/merge.json',
    'gh api graphql -F query=@/repo/missing.graphql',
    'curl -d @/repo/merge.json https://api.github.com/graphql',
  ])
  authorCases('マージでない GraphQL の入力ファイルは止めない', 'pass', ['gh api graphql --input /repo/query.json'], {
    '/repo/merge.json': '{"query":"mutation { mergePullRequest(input: {}) { clientMutationId } }"}',
    '/repo/query.json': '{"query":"{ viewer { login } }"}',
  })
  authorCases('他人の PR へこちらでマージすると書いた投稿は止める', 'deny', [
    'gh pr review 40 --approve --body "問題ございませんでしたので、承認いたします。こちらでマージまで進めさせていただきます。"',
    'gh pr comment 40 --body "マージいたします。"',
    'gh pr comment 12 --body ok && gh pr comment 40 --body "マージいたします。"',
    'gh pr review 40 -R o/other --approve --body "こちらでマージいたします。"',
    'gh -R o/other pr comment 40 --body "マージいたします。"',
  ])
  authorCases('自分・オフショアの PR への宣言と、相手に任せる文は止めない', 'pass', [
    'gh pr review 20 --approve --body "こちらでマージまで進めさせていただきます。"',
    'gh pr comment 12 --body "マージします。"',
    'gh pr review 40 --approve --body "修正後は再レビューを待たずマージしていただいて構いません。"',
    'gh pr review 40 --approve --body "マージまで進めていただけますでしょうか。"',
    'gh pr comment 40 --body "マージを進めてほしいです。"',
    'gh pr comment 40 --body "マージまで進めてくださると助かります。"',
    'gh pr comment 40 --body "マージを進めてよろしいでしょうか。"',
    'gh pr comment 40 --body "修正後にマージしますか？"',
  ])
  test('オフショアの PR でも、自分以外の社内メンバーが全員 Approve していない・レビューを引けないなら、こちらでマージすると書いた投稿は止める', async ($, on) => {
    gitEngine(on, authors)
    for (const [command, pending] of [
      ['gh pr review 21 --approve --body "こちらでマージまで進めさせていただきます。"', /COMMENTED.*DISMISSED/],
      ['gh pr comment 22 --body "マージいたします。"', new RegExp(`${COLLEAGUE2}（依頼中）`)],
      ['gh pr comment 23 --body "マージいたします。"', /レビューの状態を取得できなかった/],
    ] as const) {
      await $.tool.call({ tool: 'Skill', skill: 'pr-comment' } as never)
      const reason = (await denial($, command)) ?? ''
      expect([command, pending.test(reason) && !reason.includes(`${ME}（`)]).toEqual([command, true])
    }
  })
  cases('未コミットの変更があれば pull を止める', 'deny', ['git pull'], argv => (argv.includes('status') ? ran(' M a.ts\n') : undefined))
})

describe('base が古いまま切るブランチ', () => {
  const onMain: Runner = argv => {
    const key = argv.slice(3).join(' ')
    if (key === 'rev-parse --absolute-git-dir') return ran('/repo/.git\n')
    if (key === 'symbolic-ref --short HEAD') return ran('main\n')
    if (key === 'symbolic-ref --quiet --short refs/remotes/origin/HEAD') return ran('origin/main\n')
    if (key.startsWith('rev-parse --verify')) return ran()
    return undefined
  }
  cases('一度も fetch していない base から切るのは止める', 'deny', ['git switch -c issue-1'], onMain)
  cases('同じコマンドで先に fetch するなら止めない', 'pass', ['git fetch origin && git switch -c issue-1'], onMain)
  cases('base 以外のブランチから切るのは止めない', 'pass', ['git switch -c issue-1'], argv =>
    argv.slice(3).join(' ') === 'symbolic-ref --short HEAD' ? ran('feature\n') : onMain(argv),
  )
})

describe('本体のチェックアウトでのブランチ作成', () => {
  const mainCheckout: Runner = argv => {
    const key = argv.slice(3).join(' ')
    if (key.includes('--git-common-dir') || key.includes('--git-dir')) return ran('/code/x/.git\n')
    return undefined
  }
  const enforce = (config: unknown) => ({ files: { '/code/x/claude.local.json': JSON.stringify(config) } })

  test('claude.local.json の worktree.enforce が true の本体では止める', async ($, on) => {
    gitEngine(on, mainCheckout, enforce({ worktree: { enforce: true } }))
    expect(await denial($, 'gh issue develop 1 --checkout')).toContain('x は本体のチェックアウトにブランチを切らない運用')
    expect(await denial($, 'gh issue develop 1 --list')).toBeUndefined()
  })

  test('worktree.enforce を書いていない本体では止めない', async ($, on) => {
    gitEngine(on, mainCheckout, enforce({ worktree: { baseBranch: 'main' } }))
    expect(await denial($, 'gh issue develop 1 --checkout')).toBeUndefined()
  })
})

describe('本体のチェックアウトでのコミットの切り替え', () => {
  const REFS = ['main', 'feature', 'abc1234', 'origin/main', 'HEAD~1']
  /** worktree が真ならワークツリー、偽なら本体として答える。今のブランチは main、remote だけにある feature2 はリモートのブランチとして引ける。 */
  const checkout =
    (worktree: boolean): Runner =>
    argv => {
      const key = argv.slice(3).join(' ')
      if (key.includes('--git-common-dir')) return ran('/code/x/.git\n')
      if (key.includes('--git-dir')) return ran(worktree ? '/code/x/.git/worktrees/w\n' : '/code/x/.git\n')
      if (key === 'symbolic-ref --short HEAD') return ran('main\n')
      if (key.startsWith('rev-parse --verify --quiet')) return REFS.some(r => key.endsWith(` ${r}^{commit}`)) ? ran('x\n') : undefined
      if (key.startsWith('for-each-ref')) return key.endsWith('/feature2') ? ran('refs/remotes/origin/feature2\n') : ran('')
      return undefined
    }

  cases(
    '本体で別のコミットへ切り替える形は止める',
    'deny',
    [
      'gh pr checkout 775 --detach -f',
      'gh -R o/r pr checkout 775',
      'git checkout feature',
      'git checkout -q abc1234',
      'git checkout HEAD~1',
      'git checkout feature2',
      'git checkout --detach',
      'git checkout --detach origin/main',
      'git checkout -',
      'git checkout -b issue-1 origin/main',
      'git switch feature',
      'git switch --detach origin/main',
      'git switch -d abc1234',
      'git switch -c issue-1 origin/main',
      'git switch --orphan empty',
      'git switch -',
      'git status && git -C /code/x checkout feature',
    ],
    checkout(false),
  )
  cases(
    '今のブランチ・ファイルの checkout・pull・開始点なしの作成・本文の中の語は止めない',
    'pass',
    [
      'git checkout main',
      'git switch main',
      'git checkout -- src/a.ts',
      'git checkout src/a.ts',
      'git checkout HEAD~1 -- src/a.ts',
      'git checkout -p src/a.ts',
      'git pull --ff-only',
      'git switch -c issue-1',
      'git checkout -b issue-1',
      'gh pr view 775',
      'gh pr diff 775',
      "git commit -m 'gh pr checkout を止めた'",
      "grep -rn 'git switch' ./docs",
    ],
    checkout(false),
  )
  cases('ワークツリーでの切り替えは止めない', 'pass', ['gh pr checkout 775 --detach -f', 'git checkout feature', 'git switch -c issue-1 origin/main'], checkout(true))

  const detached: Runner = argv => {
    const key = argv.slice(3).join(' ')
    if (key === 'symbolic-ref --short HEAD') return undefined
    if (key.startsWith('show-ref --verify --quiet refs/heads/')) return key.endsWith('/main') ? ran() : undefined
    return checkout(false)(argv)
  }
  cases('ブランチから外れた本体でも、ローカルのブランチ以外への切り替えは止める', 'deny', ['git checkout abc1234', 'gh pr checkout 775'], detached)
  cases('ブランチから外れた本体で、ローカルのブランチへ戻すのは止めない', 'pass', ['git checkout -q main', 'git switch main'], detached)

  test('worktree.use が false のリポジトリの本体では止めない', async ($, on) => {
    gitEngine(on, checkout(false), { files: { '/code/x/claude.local.json': JSON.stringify({ worktree: { use: false } }) } })
    expect(await denial($, 'gh pr checkout 775 --detach -f')).toBeUndefined()
    expect(await denial($, 'git checkout feature')).toBeUndefined()
  })
})

describe('skill を通すコマンド', () => {
  test('skill 1回で同じ種類のコマンドを1回だけ通す', async ($, on) => {
    gitEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    expect(await denial($, 'git commit -m x')).toContain('nt-developer:commit')
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:commit' } as never)
    expect(await denial($, 'git commit -m x')).toBeUndefined()
    expect(await denial($, 'git commit -m y')).toContain('nt-developer:commit')
    expect(await denial($, 'git status')).toBeUndefined()
  })

  test('失敗したコマンドは使った回数に数えない', async ($, on) => {
    gitEngine(on, undefined, { fail: c => c.includes('fail') })
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --title fail --assignee @me' } as never)
    expect(await denial($, 'gh pr create --title t --assignee @me')).toBeUndefined()
  })
})

describe('git add の失敗の後のコミット', () => {
  test('失敗した git add の後にステージを確かめずにコミットするのは止め、確かめたら通す', async ($, on) => {
    gitEngine(on, undefined, { fail: c => c.startsWith('git add') })
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    await $.tool.call({ tool: 'Skill', skill: 'commit' } as never)
    await $.tool.call({ tool: 'Skill', skill: 'commit' } as never)
    await $.tool.call({ tool: 'Bash', command: 'git add a.ts' } as never)
    expect(await denial($, 'git commit -m x')).toContain('直前の git add は失敗している')
    await $.tool.call({ tool: 'Bash', command: 'git status' } as never)
    expect(await denial($, 'git commit -m x')).toBeUndefined()
  })
})

describe('PR の state を見ない push', () => {
  const hasPr: Runner = argv => {
    if (argv.includes('symbolic-ref')) return ran('issue-1\n')
    if (argv[0] === 'gh' && argv.includes('list')) return ran('1\n')
    return undefined
  }
  test('このターンで state を確かめていなければ止め、確かめたら通す', async ($, on) => {
    gitEngine(on, hasPr)
    on('prompt.submit', ($, e) => ({ text: e.text }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    await $.prompt.submit({ text: '直して' } as never)
    expect(await denial($, 'git push')).toContain('PR の state')
    await $.tool.call({ tool: 'Bash', command: 'gh pr view 1 --json state' } as never)
    expect(await denial($, 'git push')).toBeUndefined()
    await $.prompt.submit({ text: '次も' } as never)
    expect(await denial($, 'git push')).toContain('PR の state')
  })
  cases('初回の push・タグ・削除は止めない', 'pass', ['git push -u origin issue-1', 'git push --tags', 'git push origin --delete old'], hasPr)
  cases('PR の無いブランチは止めない', 'pass', ['git push'], argv => (argv[0] === 'gh' ? ran('0\n') : hasPr(argv)))
})

describe('rebase の drop', () => {
  test('git show で確かめずに drop するのは止め、確かめたら通す', async ($, on) => {
    gitEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    const rebase = `GIT_SEQUENCE_EDITOR="sed -i 's/^pick abc/drop abc/'" git rebase -i HEAD~3`
    expect(await denial($, rebase)).toContain('drop')
    await $.tool.call({ tool: 'Bash', command: 'git show abc --stat' } as never)
    expect(await denial($, rebase)).toBeUndefined()
  })
})

describe('PR の本文', () => {
  const draft = { questions: [{ question: 'PR 本文の下書きはこれでいい？', header: 'PR', multiSelect: false, options: [{ label: 'はい' }, { label: 'いいえ' }] }] }

  const confirmBody = (argv: readonly string[]) => (argv.slice(3).join(' ').includes('--git-common-dir') ? ran('/code/x/.git\n') : undefined)
  const withConfirm = { files: { '/code/x/claude.local.json': JSON.stringify({ pr: { confirmBody: true } }) } }

  test('pr.confirmBody のリポジトリでは、reviewer 付きの作成を下書きを AskUserQuestion で見せるまで止める', async ($, on) => {
    gitEngine(on, confirmBody, withConfirm)
    on('tool.call', { tool: 'AskUserQuestion' }, () => ({ result: { questions: draft.questions, answers: { 'PR 本文の下書きはこれでいい？': 'はい' } } }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    expect(await denial($, 'gh pr create --title t --reviewer someone')).toContain('PR 本文の下書き')
    await $.tool.call({ tool: 'AskUserQuestion', ...draft } as never)
    expect(await denial($, 'gh pr create --title t --reviewer someone')).toBeUndefined()
  })

  test('pr.confirmBody の無いリポジトリでは、reviewer 付きの作成を止めない', async ($, on) => {
    gitEngine(on, confirmBody)
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    expect(await denial($, 'gh pr create --title t --reviewer someone')).toBeUndefined()
  })

  test('他リポジトリの参照は止め、自リポジトリとファイルのアンカーは止めない', async ($, on) => {
    gitEngine(on, argv => (argv.includes('get-url') ? ran('git@github.com:me/self.git\n') : undefined))
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    expect(await denial($, 'gh issue comment 1 --body "other/repo#3 を見て"')).toContain('他リポジトリ')
    expect(await denial($, 'gh issue comment 1 --body "https://github.com/other/repo/pull/3"')).toContain('他リポジトリ')
    expect(await denial($, 'gh issue comment 1 --body "me/self#3 と docs/a.md#3"')).toBeUndefined()
  })

  test('PR への投稿の禁止表現は止め、当たらない本文は止めない', async ($, on) => {
    gitEngine(on, undefined, { files: { '/skills/pr-comment/banned-phrases.tsv': 'BANNED_WORD\t使うな\n' } })
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    for (const skill of ['pr-comment', 'pr-comment']) await $.tool.call({ tool: 'Skill', skill } as never)
    expect(await denial($, 'gh pr comment 1 --body "BANNED_WORD"')).toContain('使うな')
    expect(await denial($, 'gh pr comment 1 --body "ここを直してください"')).toBeUndefined()
  })

  test('PR 本文の チャットツール の DM リンクと、小見出しの無い5項目以上の節は止める', async ($, on) => {
    const five = ['## 影響範囲', '- a', '- b', '- c', '- d', '- e'].join('\n')
    const split = ['## 影響範囲', '### 画面', '- a', '- b', '- c', '### API', '- d', '- e'].join('\n')
    const fencedFive = ['## 動作確認内容', '```', '- a', '- b', '- c', '- d', '- e', '```'].join('\n')
    const files = {
      '/five.md': five,
      '/split.md': split,
      '/four.md': ['## 影響範囲', '- a', '- b', '- c', '- d', '## 対象チケット', '- x'].join('\n'),
      '/fenced.md': fencedFive,
    }
    gitEngine(on, undefined, { files })
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    const check = async (command: string) => {
      await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
      return denial($, command)
    }
    expect(await check('gh pr create --title t --body-file /tmp/five.md')).toContain('## 影響範囲（5 項目）')
    expect(await check('gh pr create --title t --body-file /tmp/split.md')).toBeUndefined()
    expect(await check('gh pr create --title t --body-file /tmp/four.md')).toBeUndefined()
    expect(await check('gh pr create --title t --body-file /tmp/fenced.md')).toBeUndefined()
    expect(await check('gh pr edit 1 --add-label gripe')).toBeUndefined()
  })

  test('PR・Issue への投稿の Gmail・Google Chat・チャットツール の DM のリンクは止め、公開の資料のリンクは止めない', async ($, on) => {
    gitEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    const check = async (command: string) => {
      for (const skill of ['pr', 'pr-comment']) await $.tool.call({ tool: 'Skill', skill } as never)

      return denial($, command)
    }
    expect(await check('gh pr comment 1 --body "https://mail.google.com/mail/?authuser=a#all/1a1f7f4000394bb1 で決まった"')).toContain('Gmail')
    expect(await check('gh pr comment 1 --body "https://mail.google.com/chat/u/0/#chat/space/AAQA8MzPABQ"')).toContain('Google Chat')
    expect(await check('gh pr edit 1 --body "https://chat.google.com/room/AAQA8MzPABQ"')).toContain('Google Chat')
    expect(await check('gh pr comment 1 --body "https://docs.google.com/document/d/1tUUD/edit"')).toBeUndefined()
  })

  test('コミットの Co-Authored-By は止める', async ($, on) => {
    gitEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    await $.tool.call({ tool: 'Skill', skill: 'commit' } as never)
    expect(await denial($, 'git commit -m "x" -m "Co-Authored-By: Claude <a@b>"')).toContain('Co-Authored-By')
    expect(await denial($, 'grep -r Co-Authored-By .githooks')).toBeUndefined()
  })
})

describe('付け忘れのフラグ', () => {
  test('足りないフラグを区間の末尾に書き足す', () => {
    expect(rewriteBashCommand('gh pr create --title "a; b"').command).toBe('gh pr create --title "a; b" --assignee @me')
    expect(rewriteBashCommand('orca worktree rm --worktree path:/w --json && ls').command).toBe('orca worktree rm --worktree path:/w --json --run-hooks && ls')
    expect(rewriteBashCommand('dbdocs build a.dbml --project w/n').command).toBe('dbdocs build a.dbml --project w/n --private')
  })

  test('付いているもの・ヘルプ・本文の中の語には書き足さない', () => {
    for (const c of ['gh pr create -a @me', 'gh pr edit 1 --add-assignee @me', 'orca worktree rm --help', 'dbdocs build x --private', "git commit -m 'gh pr create'"]) {
      expect(rewriteBashCommand(c)).toEqual({ command: c, fixes: [] })
    }
  })

  test('書き足したコマンドで実行し、Claude に知らせる', async ($, on) => {
    const seen: string[] = []
    gitEngine(on, undefined, { ran: seen })
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    const result = await $.tool.call({ tool: 'Bash', command: 'dbdocs build a.dbml' } as never)
    expect(seen).toEqual(['dbdocs build a.dbml --private'])
    expect(result.context?.join('\n')).toContain('--private')
  })
})
