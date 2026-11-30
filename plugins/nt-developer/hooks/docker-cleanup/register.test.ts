import type { On } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'
import { removedWorktrees } from '../shell/compose'
import { removeWorktree } from '../shell/orca'
import { ran, stubEngine } from '../testing'

/**
 * 本体 /main とワークツリーの compose のプロジェクト名を返すエンジン。実行したコマンドを返す。
 */
function composeEngine(on: On, names: Record<string, string>, outcome: 'ok' | 'deny' | 'error' = 'ok'): string[][] {
  stubEngine(on)
  const runs: string[][] = []
  on('env.get', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/main' }))
  on('process.run', ($, e) => {
    runs.push([...e.argv])
    if (e.argv[0] === 'git') return ran('/main/.git\n')
    if (e.argv[0] === 'pwd') return ran('', 1)
    if (e.argv.includes('config')) {
      const name = names[e.argv[3] ?? '']
      return name === undefined ? ran('', 1) : ran(JSON.stringify({ name }))
    }
    return ran('')
  })
  on('tool.call', () => {
    if (outcome === 'deny') return { deny: '止めた' } as never
    return { result: { stdout: '', stderr: '', interrupted: false }, isError: outcome === 'error' } as never
  })
  return runs
}

const downs = (runs: string[][]) => runs.filter(a => a.includes('down')).map(a => a.join(' '))

describe('ワークツリーを消すときの compose の片付け', () => {
  test('orca worktree rm で消すワークツリーの compose を down する', async ($, on) => {
    const runs = composeEngine(on, { '/main': 'app', '/wt': 'app-wt' })
    await $.tool.call({ tool: 'Bash', command: 'orca worktree rm --worktree path:/wt --run-hooks --json' } as never)
    expect(downs(runs)).toEqual(['docker compose -p app-wt down'])
  })

  test('本体のチェックアウト・本体と同じプロジェクト名・compose の無いワークツリーは down しない', async ($, on) => {
    const runs = composeEngine(on, { '/main': 'app', '/same': 'app' })
    for (const command of ['git -C /main worktree remove /main', 'git worktree remove --force /same', 'orca worktree rm --worktree path:/none --run-hooks']) {
      await $.tool.call({ tool: 'Bash', command } as never)
    }
    expect(downs(runs)).toEqual([])
  })

  test('拒否された削除では down しない', async ($, on) => {
    const runs = composeEngine(on, { '/main': 'app', '/wt': 'app-wt' }, 'deny')
    await $.tool.call({ tool: 'Bash', command: 'orca worktree rm --worktree path:/wt --run-hooks' } as never)
    expect(downs(runs)).toEqual([])
  })

  test('失敗した削除では down しない', async ($, on) => {
    const runs = composeEngine(on, { '/main': 'app', '/wt': 'app-wt' }, 'error')
    await $.tool.call({ tool: 'Bash', command: 'git worktree remove /wt' } as never)
    expect(downs(runs)).toEqual([])
  })

  test('mod が畳むワークツリーは、orca worktree rm の前に compose を down する', async () => {
    const runs: string[][] = []
    const answer = (argv: string[]): string => {
      if (argv[0] === 'git') return argv.includes('status') ? '' : '/main/.git\n'
      if (argv[0] === 'orca') return JSON.stringify({ ok: true, result: { worktrees: [] } })
      if (argv.includes('config')) return JSON.stringify({ name: argv[3] === '/wt' ? 'app-wt' : 'app' })
      return ''
    }
    const engine = {
      process: {
        run: async (argv: string[]) => {
          runs.push(argv)
          return { exitCode: argv[0] === 'pwd' ? 1 : 0, stdout: answer(argv), stderr: '' }
        },
      },
    } as never
    expect(await removeWorktree(engine, '/wt', '/main')).toBe(true)
    const order = runs.map(a => a.join(' ')).filter(c => c.includes(' down') || c.startsWith('orca worktree rm'))
    expect(order).toEqual(['docker compose -p app-wt down', 'orca worktree rm --worktree path:/wt --run-hooks --json'])
  })

  test('消すワークツリーの絶対パスだけを読む', () => {
    expect(removedWorktrees('orca worktree rm --worktree path:/wt --run-hooks --json')).toEqual(['/wt'])
    expect(removedWorktrees('orca worktree rm --worktree=path:/wt2 --run-hooks')).toEqual(['/wt2'])
    expect(removedWorktrees('git -C /main worktree remove --force /wt && echo done')).toEqual(['/wt'])
    expect(removedWorktrees('orca worktree rm --worktree active --run-hooks')).toEqual([])
    expect(removedWorktrees('git worktree remove ../wt')).toEqual([])
    expect(removedWorktrees('git worktree list')).toEqual([])
    expect(removedWorktrees('echo "orca worktree rm --worktree path:/wt"')).toEqual([])
    expect(removedWorktrees('docker compose up -d')).toEqual([])
  })
})
