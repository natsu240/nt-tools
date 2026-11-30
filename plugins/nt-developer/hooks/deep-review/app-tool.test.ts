import { describe, expect, test } from 'claude-code/testing'
import { reviewApp, unusableReason } from './app-tool'

describe('返信用のアプリ', () => {
  test('本体のチェックアウトと未コミットの変更がある作業フォルダでは PR のコミットへ切り替えない', async () => {
    expect(unusableReason('/main', '/main', '')).toContain('本体のチェックアウト')
    expect(unusableReason('/w', '', '')).toContain('本体のチェックアウト')
    expect(unusableReason('/w', '/main', ' M a.ts\n')).toContain('未コミットの変更')
    expect(unusableReason('/w', '/main', '')).toBe('')
  })

  test('PR の番号が無い start と、知らない action は何もせずに返す', async () => {
    const engine = {} as never
    expect(await reviewApp(engine, { action: 'start' })).toBe('pr に PR の番号を渡せ')
    expect(await reviewApp(engine, { action: 'up' })).toContain('action に start')
  })

  test('立ち上げていなければ stop は何も消さない', async () => {
    const runs: string[][] = []
    const engine = {
      session: { root: async () => '/w' },
      process: {
        run: async (argv: string[]) => {
          runs.push(argv)
          const joined = argv.join(' ')
          if (joined.includes('--show-toplevel')) return { exitCode: 0, stdout: '/w\n', stderr: '' }
          if (joined.includes('worktree list')) return { exitCode: 0, stdout: 'worktree /main\n\nworktree /w\n', stderr: '' }
          return { exitCode: 0, stdout: '', stderr: '' }
        },
      },
    } as never
    expect(await reviewApp(engine, { action: 'stop' })).toBe('このセッションで立ち上げたアプリは無い')
    expect(runs.some(r => r.includes('down'))).toBe(false)
  })
})
