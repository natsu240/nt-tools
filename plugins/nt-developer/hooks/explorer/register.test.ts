import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'
import { EXPLORER, FULL_SEARCH } from './rules'

const CALLED = `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"${FULL_SEARCH}","input":{"pattern":"x"}}]}}\n`
const NOT_CALLED = '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Grep","input":{"pattern":"x"}}]}}\n'

/** エージェントの一覧・トランスクリプト・git・grep・Bash の実行に答える。git は引数をつないだ文字列で答え、undefined なら失敗にする。grep は標準入力の行をパタンで絞る。 */
function explorerEngine(on: On, opts: { transcript?: string; git?: (args: string) => ReturnType<typeof ran> | undefined } = {}) {
  stubEngine(on)
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('fs.read', ($, e) => (e.path === '/t/agent.jsonl' && opts.transcript !== undefined ? { value: opts.transcript } : { deny: 'ENOENT' }))
  on('agent.list', () => ({ value: [{ id: 'ex', type: EXPLORER }, { id: 'other', type: 'nt-developer:researcher' }] as never }))
  on('process.run', ($, e) => {
    const [cmd, ...rest] = e.argv
    if (cmd === 'grep') {
      const hits = (e.init?.stdin ?? '').split('\n').filter(l => new RegExp(rest.at(-1) ?? '', 'i').test(l))
      return hits.length > 0 ? ran(`${hits.join('\n')}\n`) : ran('', 1)
    }
    if (cmd !== 'git') return ran()
    return opts.git?.(rest.slice(2).join(' ')) ?? ran('', 128, 'fatal: not a git repository')
  })
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false } }) as never)
  on('classic.SubagentStop', () => ({}))
}

async function stop($: Engine, report: string, extra: Record<string, unknown> = {}): Promise<string | undefined> {
  const result = await $.classic.SubagentStop({
    stop_hook_active: false,
    agent_id: 'ex',
    agent_type: EXPLORER,
    agent_transcript_path: '/t/agent.jsonl',
    last_assistant_message: report,
    ...extra,
  } as never)
  return result.block
}

async function bashDenial($: Engine, command: string, agentId?: string): Promise<string | undefined> {
  return (await $.tool.call({ tool: 'Bash', command, ...(agentId === undefined ? {} : { agentId }) } as never)).deny
}

describe('「無い」系の報告の差し戻し', () => {
  test('全件検索を呼ばずに「無い」と報告した explorer を差し戻す', async ($, on) => {
    explorerEngine(on, { transcript: NOT_CALLED })
    for (const report of ['呼び出し元は無い。', 'foo は使われていない', 'bar の定義は見つからなかった', '該当なし', '参照は無かった', 'ヒットなし', 'どこにもない'])
      expect([report, await stop($, report)]).toEqual([report, expect.stringContaining(FULL_SEARCH)])
  })

  test('全件検索を呼んだ後の報告は通す', async ($, on) => {
    explorerEngine(on, { transcript: CALLED })
    expect(await stop($, '呼び出し元は無い。')).toBeUndefined()
  })

  test('2回目の停止と、絞った検索だと書いた報告と、「無い」の無い報告は通す', async ($, on) => {
    explorerEngine(on, { transcript: NOT_CALLED })
    expect(await stop($, '呼び出し元は無い。', { stop_hook_active: true })).toBeUndefined()
    expect(await stop($, '*Service.ts の中では、この条件では見つからない。')).toBeUndefined()
    for (const report of ['foo は src/a.ts:3 で定義されている。', '変更しても問題ない。', 'この関数は何もしない。'])
      expect([report, await stop($, report)]).toEqual([report, undefined])
  })

  test('explorer 以外のエージェントは差し戻さない', async ($, on) => {
    explorerEngine(on, { transcript: NOT_CALLED })
    expect(await stop($, '呼び出し元は無い。', { agent_id: 'other', agent_type: 'nt-developer:researcher' })).toBeUndefined()
  })
})

describe('explorer の Bash', () => {
  test('書き込み系は止める', async ($, on) => {
    explorerEngine(on)
    for (const command of [
      "sed -i 's/a/b/' a.txt",
      'rm a.txt',
      'cat a.txt > b.txt',
      'grep foo a.txt >> out.log',
      'git commit -m x',
      'git push',
      'find . -name "*.tmp" -delete',
      'find . -exec rm {} \\;',
      'git log | xargs rm',
      'echo $(touch a)',
      'node -e "1"',
      "sed -n '1w out.txt' a.txt",
      'sort a.txt | uniq - out.txt',
      'git -c core.fsmonitor=touch status',
      'git --config-env=core.pager=X log',
      "git grep -O'touch x' foo",
      'git grep --open-files-in-pager=vi foo',
      'xxd a.bin out.txt',
      'gh api -X POST repos/o/r/issues -f title=x',
      'gh api repos/o/r/labels -f name=x',
      'gh pr merge 1',
      'gh issue comment 1 --body x',
    ])
      expect([command, await bashDenial($, command, 'ex')]).toEqual([command, expect.stringContaining('explorer の Bash')])
  })

  test('読み取り系は通す', async ($, on) => {
    explorerEngine(on)
    for (const command of [
      'git log --oneline -5',
      'git -C /repo blame a.ts',
      'grep -rn "a > b" src',
      'cat a.txt | head -5',
      "sed -n '1,20p' a.txt",
      'find . -name "*.ts" 2>/dev/null | wc -l',
      'ls -la 2>&1',
      'for f in a b; do cat $f; done',
      'if test -f a; then cat a; fi',
      'sort a.txt | uniq -c',
      'gh api repos/o/r/contents/README.md',
      'gh pr view 1 --json body',
      'gh -R o/r issue view 2',
      'gh pr diff 1',
    ])
      expect([command, await bashDenial($, command, 'ex')]).toEqual([command, undefined])
  })

  test('explorer 以外のエージェントとメインは止めない', async ($, on) => {
    explorerEngine(on)
    expect(await bashDenial($, 'node -e "1"', 'other')).toBeUndefined()
    expect(await bashDenial($, 'node -e "1"')).toBeUndefined()
  })
})

describe('全件検索のツール', () => {
  test('追跡・未追跡の全ファイルの中身とパスを件数付きで返す', async ($, on) => {
    explorerEngine(on, {
      git: args => {
        if (args === 'rev-parse --show-toplevel') return ran('/repo\n')
        if (args.startsWith('ls-files')) return ran('src/FooService.ts\nsrc/bar.ts\nnew.txt\n')
        if (args.startsWith('grep')) return ran('src/bar.ts:3:import { foo } from "./FooService"\n')
        return undefined
      },
    })
    const result = await $.tool.call({ tool: FULL_SEARCH, pattern: 'foo[a-z]*' } as never)
    const text = String(result.result)
    expect(text).toContain('全 3 ファイル')
    expect(text).toContain('パスのヒット: 1 件 / 中身のヒット: 1 行（1 ファイル）')
    expect(text).toContain('path: src/FooService.ts')
    expect(text).toContain('src/bar.ts:3:')
  })

  test('ヒットが無くても件数を返す', async ($, on) => {
    explorerEngine(on, {
      git: args => {
        if (args === 'rev-parse --show-toplevel') return ran('/repo\n')
        if (args.startsWith('ls-files')) return ran('a.ts\n')
        if (args.startsWith('grep')) return ran('', 1)
        return undefined
      },
    })
    expect(String((await $.tool.call({ tool: FULL_SEARCH, pattern: 'zzz' } as never)).result)).toContain('パスのヒット: 0 件 / 中身のヒット: 0 行')
  })

  test('git リポジトリの外ではエラーと理由を返す', async ($, on) => {
    explorerEngine(on)
    expect((await $.tool.call({ tool: FULL_SEARCH, pattern: 'zzz' } as never)).deny).toContain('git リポジトリの外')
  })

  test('ERE で別の意味になる \\d・\\w 等のパタンは探さずに書き直しを求める', async ($, on) => {
    explorerEngine(on)
    for (const pattern of ['foo\\d', '\\w+Service', 'a\\sb', '(?i)foo'])
      expect([pattern, (await $.tool.call({ tool: FULL_SEARCH, pattern } as never)).deny]).toEqual([pattern, expect.stringContaining('[0-9]')])
  })
})
