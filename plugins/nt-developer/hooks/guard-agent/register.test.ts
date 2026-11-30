import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'
import { delegatesWebResearch, printsAgentCall } from './rules'

/** ツールの呼び出しに成功で答え、環境変数は unattended だけ渡す。 */
function agentEngine(on: On, unattended?: string) {
  stubEngine(on)
  on('env.get', ($, e) => ({ value: e.name === 'NT_UNATTENDED' ? unattended : undefined }))
  on('tool.call', () => ({ result: '' }) as never)
}

async function spawn($: Engine, input: Record<string, unknown>): Promise<string | undefined> {
  return (await $.tool.call({ tool: 'Agent', prompt: '調べろ', description: 'x', ...input } as never)).deny
}

describe('Agent の種類', () => {
  test('汎用・未指定・fork・Agent Teams を止める', async ($, on) => {
    agentEngine(on)
    for (const type of ['claude', 'general-purpose', 'Explore', 'General-Purpose', '', 'fork']) {
      expect([type, typeof (await spawn($, { subagent_type: type }))]).toEqual([type, 'string'])
    }
    expect(await spawn($, {})).toContain('未指定')
    expect(await spawn($, { subagent_type: 'claude', agentId: 'a1' } as never)).toBeDefined()
    expect(await spawn($, { subagent_type: 'nt-developer:explorer', team_name: 'research' })).toContain('Agent Teams')
  })

  test('専用のエージェントは止めない', async ($, on) => {
    agentEngine(on)
    for (const type of ['nt-developer:explorer', 'Plan', 'statusline-setup', 'claude-code-guide']) {
      expect([type, await spawn($, { subagent_type: type, team_name: '' })]).toEqual([type, undefined])
    }
  })
})

describe('外部ウェブ調査の丸投げ', () => {
  test('調査の語と外部ウェブの語の両方があれば丸投げとみなす', () => {
    expect(delegatesWebResearch('このAPIについて調査して。公式ドキュメントを確認して')).toBe(true)
    expect(delegatesWebResearch('この仕様について調査して。一次ソースをウェブで確認して')).toBe(true)
    expect(delegatesWebResearch('WebSearch で公式の記述を確認して。WebFetch の回数は気にしなくていい')).toBe(true)
    expect(delegatesWebResearch('WebSearch の呼び出しで最新の仕様を確認して')).toBe(true)
    expect(delegatesWebResearch('WebSearch呼び出しで裏取りして')).toBe(true)
    expect(delegatesWebResearch('公式ドキュメントを WebFetch で調査し、結果を gh issue comment で報告しろ')).toBe(true)
    expect(delegatesWebResearch('この仕様を調査して。公式ドキュメントも読め。\ngh pr view 123 --repo anthropics/claude-code で本文を読め')).toBe(true)
  })

  test('片方だけ・社内ツール・ローカル・ツール名を集計の対象にした依頼・外部アクセスの禁止は丸投げとみなさない', () => {
    for (const text of [
      'このAPIについて調査して',
      '公式ドキュメントを読んで',
      'この障害について社内の記録を調査して。公式ドキュメントの引用があれば拾って',
      'このリポジトリ配下を検索して、該当の実装を調査して',
      '対象テーブルのデータモデルを調査して。外部URLへのアクセス（WebFetch/WebSearch）は一切行うな',
      'リポジトリ内に取り込んだ公式ドキュメントを調査して',
      '先週のセッションで WebFetch / WebSearch の合計を確認して',
      'WebSearchの呼び出し回数を調査して',
      'hook の導入経緯を調査して。\n対象は guard-web の 3回目 WebFetch で止める規則。\ngit blame でコミットを辿り gh pr view と gh issue view で本文を読め',
    ]) {
      expect([text, delegatesWebResearch(text)]).toEqual([text, false])
    }
  })

  test('メインのループの丸投げを止め、claude-code-guide・deep-review の agent・design-reviewer・サブエージェントは通す', async ($, on) => {
    agentEngine(on)
    const prompt = 'このAPIについて調査して。公式ドキュメントを確認して'
    expect(await spawn($, { subagent_type: 'nt-developer:explorer', prompt })).toContain('丸投げ')
    expect(await spawn($, { subagent_type: 'claude-code-guide', prompt })).toBeUndefined()
    expect(await spawn($, { subagent_type: 'nt-developer:deep-review-reviewer', prompt })).toBeUndefined()
    expect(await spawn($, { subagent_type: 'other:deep-review-reviewer', prompt })).toContain('丸投げ')
    expect(await spawn($, { subagent_type: 'nt-developer:design-reviewer', prompt })).toBeUndefined()
    expect(await spawn($, { subagent_type: 'nt-developer:explorer', prompt, agentId: 'a1' } as never)).toBeUndefined()
  })

  test('otel-analyst は外部ウェブの語を含む依頼でも丸投げとみなさない', async ($, on) => {
    agentEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:otel-analysis' })
    expect(await spawn($, { subagent_type: 'nt-developer:otel-analyst', prompt: 'このAPIについて調査して。公式ドキュメントを確認して' })).toBeUndefined()
  })

  test('researcher は research の起動後だけ通す', async ($, on) => {
    agentEngine(on)
    expect(await spawn($, { subagent_type: 'nt-developer:researcher', prompt: 'ドキュメントツール の記録を読んで' })).toContain('research skill が未起動')
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:research' })
    expect(await spawn($, { subagent_type: 'nt-developer:researcher' })).toBeUndefined()
  })
})

describe('skill の起動を求める agent', () => {
  test('browser-operator は browser-operation の起動後だけ通し、artifact では通さない', async ($, on) => {
    agentEngine(on)
    on('session.cwd', () => ({ value: '/repo' }))
    on('process.run', () => ran('', 128))
    expect(await spawn($, { subagent_type: 'nt-developer:browser-operator' })).toContain('browser-operation skill')
    await $.tool.call({ tool: 'Skill', skill: 'artifact' })
    expect(await spawn($, { subagent_type: 'nt-developer:browser-operator' })).toBeDefined()
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(await spawn($, { subagent_type: 'nt-developer:browser-operator' })).toBeUndefined()
  })

  test('無人実行なら browser-operator を通す', async ($, on) => {
    agentEngine(on, '1')
    expect(await spawn($, { subagent_type: 'nt-developer:browser-operator' })).toBeUndefined()
  })

  test('otel-analyst は otel-analysis の起動後だけ通す', async ($, on) => {
    agentEngine(on)
    on('command.list', () => ({ value: [{ name: 'nt-developer:otel-analysis', description: '', source: 'plugin', plugin: 'nt-developer' }] }))
    on('command.run', () => ({ text: '' }))
    expect(await spawn($, { subagent_type: 'nt-developer:otel-analyst' })).toContain('otel-analysis skill')
    await $.command.run({ command: 'nt-developer:otel-analysis', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
    expect(await spawn($, { subagent_type: 'nt-developer:otel-analyst' })).toBeUndefined()
  })

  test('サブエージェントが起動した skill ではメインのループを通さない', async ($, on) => {
    agentEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'otel-analysis', agentId: 'a1' } as never)
    expect(await spawn($, { subagent_type: 'nt-developer:otel-analyst' })).toBeDefined()
  })
})

describe('印字しただけの Agent 呼び出し', () => {
  test('行頭の Agent( を拾い、コードの中の引用は拾わない', () => {
    expect(printsAgentCall('調べます。\nAgent({ subagent_type: "x" })')).toBe(true)
    expect(printsAgentCall('Agent(\n  subagent_type: x\n)')).toBe(true)
    expect(printsAgentCall('`Agent({})` は使わない')).toBe(false)
    expect(printsAgentCall('```\nAgent({})\n```')).toBe(false)
    expect(printsAgentCall('計画書を読みました。')).toBe(false)
  })

  test('メインのターンが印字だけで終わったら訂正を求める入力を1回だけ送り、Agent を呼んでいれば送らない', async ($, on) => {
    const clock = mock.clock(on)
    agentEngine(on)
    const submitted: string[] = []
    on('prompt.submit', ($, e) => {
      submitted.push(e.text)
      return { text: e.text } as never
    })
    on('turn.complete', () => ({ text: '' }))
    on('process.run', () => ran())
    const phantom = '任せます。\nAgent({ subagent_type: "nt-developer:explorer" })'
    const complete = (extra: Record<string, unknown> = {}) => $.turn.complete({ answer: phantom, reason: 'answer', ...extra } as never)

    await $.prompt.submit({ text: '調べて' } as never)
    await complete({ agentId: 'a1' })
    await clock.advance(10)
    expect(submitted).toEqual(['調べて'])

    await complete()
    await clock.advance(10)
    expect(submitted[1]).toContain('印字しただけ')

    await complete()
    await clock.advance(10)
    expect(submitted).toHaveLength(2)

    await $.prompt.submit({ text: 'もう一度' } as never)
    await spawn($, { subagent_type: 'nt-developer:explorer' })
    await complete()
    await clock.advance(10)
    expect(submitted).toHaveLength(3)
  })
})

describe('サブエージェントの報告', () => {
  test('条件を満たさない報告には差し戻しを求める文を足し、満たせば足さない', async ($, on) => {
    stubEngine(on)
    let verdict = '{"ok": false, "reason": "出典が無い"}'
    on('model.complete', () => ({ value: { isAnswered: true, text: verdict, usage: {} } }) as never)
    on('tool.call', () => ({ result: '調べた結果' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'research' } as never)
    const ng = await $.tool.call({ tool: 'Agent', subagent_type: 'nt-developer:researcher', prompt: 'x', description: 'x' } as never)
    expect(ng.context?.join('\n')).toContain('出典が無い')
    verdict = '{"ok": true}'
    const ok = await $.tool.call({ tool: 'Agent', subagent_type: 'nt-developer:researcher', prompt: 'x', description: 'x' } as never)
    expect(ok.context ?? []).toEqual([])
  })

  test('裏で起動したときの起動通知は判定しない', async ($, on) => {
    stubEngine(on)
    on('model.complete', () => ({ value: { isAnswered: true, text: '{"ok": false, "reason": "調査結果が無い"}', usage: {} } }) as never)
    let status = ''
    on('tool.call', () => ({ result: { status, outputFile: '/tmp/a1' } }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'research' } as never)
    for (status of ['async_launched', 'remote_launched']) {
      const launched = await $.tool.call({ tool: 'Agent', subagent_type: 'nt-developer:researcher', prompt: 'x', description: 'x' } as never)
      expect([status, launched.context ?? []]).toEqual([status, []])
    }
  })
})
