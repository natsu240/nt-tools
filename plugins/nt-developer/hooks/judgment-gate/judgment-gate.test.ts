import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'
import { implementDenial, PLAN_CONFIRM } from './rules'


/** Haiku は keywords を答えるエンジン。 */
function gateEngine(on: On, opts: { keywords?: string; models?: string[] } = {}) {
  mock.clock(on)
  stubEngine(on)
  on('session.cwd', () => ({ value: '/repo' }))
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('fs.list', () => ({ deny: 'ENOENT' }))
  on('http.fetch', () => ({ value: { ok: true, status: 200, text: JSON.stringify({ hits: { hits: [] } }) } }) as never)
  on('process.run', () => ran('', 1))
  on('prompt.submit', ($, e) => ({ text: e.text }) as never)
  on('model.complete', ($, e) => {
    opts.models?.push(e.prompt)
    return { value: { isAnswered: true, text: opts.keywords ?? '["dossier_id"]', usage: {} } } as never
  })
  on('tool.call', ($, e) => {
    if (e.tool !== 'AskUserQuestion') return { result: 'ok' } as never
    const call = e as { answers?: Record<string, string>; questions?: { question: string }[] }

    return { result: { questions: [], answers: call.answers ?? { [call.questions?.[0]?.question ?? '']: '確定する' } } } as never
  })
}

async function start($: Engine, isInteractive = true): Promise<void> {
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive })
}


describe('実装の着手', () => {
  const turn = (index: number, prompt: string) => ({ index, prompt, webCalls: 0, researched: false, agentCalls: 0 })
  const plan = [{ skill: 'nt-developer:plan', turn: 1 }]
  const confirmed = (answer: string, at = 1) => [{ questions: ['確定していいか'], answers: { 確定していいか: answer }, source: PLAN_CONFIRM, turn: at }]

  test('plan を起動したのに承認が無ければ止める', () => {
    expect(implementDenial(plan, [], turn(1, 'dossier_id の列を消すのを実装して'))).toContain('plan_confirm')
    expect(implementDenial(plan, confirmed('直す'), turn(1, 'x'))).toBeDefined()
    expect(implementDenial(plan, [{ questions: ['確定していいか'], answers: { 確定していいか: '確定' } }], turn(1, 'x'))).toBeDefined()
  })

  test('前の計画の確定・/implement は、後から起動した plan の承認に数えない', () => {
    const replanned = [{ skill: 'nt-developer:plan', turn: 1 }, { skill: 'nt-developer:implement', typed: true as const, turn: 2 }, { skill: 'nt-developer:plan', turn: 3 }]
    expect(implementDenial(replanned, confirmed('確定', 1), turn(3, 'x'))).toBeDefined()
    expect(implementDenial(replanned, confirmed('確定', 3), turn(3, 'x'))).toBeUndefined()
  })

  test('否定・保留・疑問の発言や、承認の語でない指示は承認と数えない', () => {
    expect(implementDenial(plan, [], turn(2, 'まだ承認しないで'))).toBeDefined()
    expect(implementDenial(plan, [], turn(2, '進めていい？'))).toBeDefined()
    expect(implementDenial(plan, [], turn(2, '先に○○も調べてやって'))).toBeDefined()
    expect(implementDenial(plan, [], turn(2, 'まだ確定しないで'))).toBeDefined()
  })

  test('確定の答え・plan より後の承認の発言・人の /implement・plan を起動していない会話は止めない', () => {
    expect(implementDenial(plan, confirmed('確定（推奨）'), turn(1, 'x'))).toBeUndefined()
    expect(implementDenial(plan, [], turn(2, '進めて'))).toBeUndefined()
    expect(implementDenial([...plan, { skill: 'nt-developer:implement', typed: true, turn: 2 }], [], turn(2, 'x'))).toBeUndefined()
    expect(implementDenial([{ skill: 'nt-developer:plan', agentId: 'a1', turn: 1 }], [], turn(1, 'x'))).toBeUndefined()
    expect(implementDenial([], [], turn(1, 'x'))).toBeUndefined()
  })

  test('Skill の implement と handoff の implement を止め、handoff の plan と人が見ていない実行は止めない', async ($, on) => {
    gateEngine(on)
    await start($)
    await $.prompt.submit({ text: 'dossier_id の列を消して' } as never)
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:plan' } as never)
    expect((await $.tool.call({ tool: 'Skill', skill: 'nt-developer:implement' } as never)).deny).toContain('計画の確定の承認')
    expect((await $.tool.call({ tool: 'mcp__nt-developer__handoff', skill: 'implement', target: '1' } as never)).deny).toContain('計画の確定の承認')
    expect(String((await $.tool.call({ tool: 'mcp__nt-developer__handoff', skill: 'plan', target: '1' } as never)).deny ?? '')).not.toContain('計画の確定の承認')
    await $.tool.call({ tool: 'mcp__nt-developer__plan_confirm', background: '理由', changes: '- 列を消す。', url: 'https://x/1' } as never)
    expect((await $.tool.call({ tool: 'Skill', skill: 'nt-developer:implement' } as never)).deny).toBeUndefined()
  })

  test('人が見ていない実行では plan の後でも止めない', async ($, on) => {
    gateEngine(on)
    await start($, false)
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:plan' } as never)
    expect((await $.tool.call({ tool: 'Skill', skill: 'nt-developer:implement' } as never)).deny).toBeUndefined()
  })
})
