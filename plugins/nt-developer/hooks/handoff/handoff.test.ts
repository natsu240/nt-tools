import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { WAITING } from '../shell/goal'
import { handoffPrompt } from './run'
import { memoryFs, ran, stubEngine } from '../testing'

const LAUNCHED = { outcome: { kind: 'structured', handle: 'chat-1' }, prompt: { outcome: 'journaled' } }

/** /repo のワークツリーとして答え、orca に送ったコマンドを積む。config は本体の claude.local.json、launch は orca agent launch の結果。 */
function handoffEngine(on: On, config?: unknown, launch: unknown = LAUNCHED): string[][] {
  stubEngine(on)
  const orca: string[][] = []
  on('session.cwd', () => ({ value: '/repo' }))
  on('env.get', ($, e) => ({ value: { HOME: '/home/u', ORCA_TERMINAL_HANDLE: 'self' }[e.name] }))
  memoryFs(on, new Map(config === undefined ? [] : [['/repo/claude.local.json', JSON.stringify(config)]]))
  on('process.run', ($, e) => {
    const argv = e.argv.join(' ')
    if (e.argv[0] === 'orca') {
      orca.push([...e.argv])
      return ran(argv.startsWith('orca agent launch') ? JSON.stringify({ result: launch }) : '{"ok":true}')
    }
    if (argv.includes('--git-common-dir')) return ran('/repo/.git\n')
    if (argv.includes('--show-toplevel')) return ran('/repo\n')
    return ran('')
  })
  return orca
}

/** implement を引き継ぎ、orca agent launch に渡した引き継ぎ文を返す。 */
async function sentPrompt($: Engine, orca: string[][]): Promise<string> {
  await $.tool.call({ tool: 'mcp__nt-developer__handoff', skill: 'implement', target: '#1' } as never)
  const launch = orca.find(a => a.slice(0, 3).join(' ') === 'orca agent launch') ?? []
  return launch[launch.indexOf('--prompt') + 1] ?? ''
}

describe('引き継ぎの起動', () => {
  test('orca agent launch で Orca の設定どおりに開き、terminal create も --surface も使わない', async ($, on) => {
    const orca = handoffEngine(on)
    await sentPrompt($, orca)
    expect(orca.some(a => a.join(' ').startsWith('orca terminal create'))).toBe(false)
    const launch = orca.find(a => a.join(' ').startsWith('orca agent launch')) ?? []
    expect(launch).toContain('path:/repo')
    expect(launch).not.toContain('--surface')
  })

  test('指示文が届かなかったら失敗を返し、自分のタブを閉じない', async ($, on) => {
    handoffEngine(on, undefined, { outcome: { kind: 'structured', handle: 'chat-1' }, prompt: { outcome: 'not-delivered' } })
    let closing = false
    on('clock.after', () => {
      closing = true
      return { value: undefined } as never
    })
    const r = await $.tool.call({ tool: 'mcp__nt-developer__handoff', skill: 'implement', target: '#1', close_self: true } as never)
    expect(closing).toBe(false)
    expect(String(r.result)).toContain('自分のタブは閉じない')
  })
})

describe('引き継ぎ文の完了条件', () => {
  test('reviewer を付けない運用の implement は deploy-watch までの条件に結果待ちで満たす一文を添える', async ($, on) => {
    const orca = handoffEngine(on, { pr: { noReviewer: true } })
    const goal = (await sentPrompt($, orca)).split('\n').at(-1) ?? ''
    expect(goal).toMatch(/^- 完了条件: /)
    expect(goal).toContain('deploy-watch で全部消化した')
    expect(goal).toContain(WAITING)
  })

  test('reviewer を付ける運用の implement は PR の作成までにする', async ($, on) => {
    const orca = handoffEngine(on)
    const goal = (await sentPrompt($, orca)).split('\n').at(-1) ?? ''
    expect(goal).toMatch(/^- 完了条件: PR を作成した。/)
    expect(goal).not.toContain('deploy-watch')
    expect(goal).not.toContain('結果待ち')
  })
})

/** 送った入力ごとに、走らせた /goal の条件を積む。 */
function submitEngine(on: On): ($: Engine, text: string) => Promise<string[]> {
  stubEngine(on)
  const clock = mock.clock(on)
  const goals: string[] = []
  on('command.list', () => ({ value: [] }))
  on('command.run', ($, e) => {
    goals.push(e.args)
    return { text: '' }
  })
  on('prompt.submit', ($, e) => ({ text: e.text }) as never)
  return async ($, text) => {
    goals.length = 0
    await $.prompt.submit({ text } as never)
    await clock.advance(1)
    return [...goals]
  }
}

describe('引き継ぎ文を受け取ったセッションの /goal', () => {
  test('完了条件の行がある引き継ぎ文なら、その条件で /goal を走らせる', async ($, on) => {
    const submit = submitEngine(on)
    expect(await submit($, handoffPrompt('implement', '#1', 'PR を作成した。'))).toEqual(['PR を作成した。'])
  })

  test('/goal を張れなければ bot から持ち主へ知らせる', async ($, on) => {
    stubEngine(on)
    const clock = mock.clock(on)
    on('session.cwd', () => ({ value: '/repo' }))
    on('env.get', ($, e) => ({ value: { HOME: '/home/u' }[e.name] }))
    memoryFs(on, new Map([['/home/u/.claude/state/deep-review/auto-review.json', JSON.stringify({ notifyBot: '個人アシスタント' })]]))
    on('command.list', () => ({ value: [] }))
    on('command.run', () => {
      throw new Error('goal failed')
    })
    on('prompt.submit', ($, e) => ({ text: e.text }) as never)
    const sent: string[] = []
    on('process.run', ($, e) => {
      sent.push(e.argv.join(' '))
      return ran('{"ok":true}')
    })
    await $.prompt.submit({ text: handoffPrompt('implement', '#1', 'PR を作成した。') } as never)
    await clock.advance(1)
    expect(sent.some(c => c.startsWith('orca orchestration send --to bot:個人アシスタント'))).toBe(true)
  })

  test('引き継ぎ文でない入力では走らせない', async ($, on) => {
    const submit = submitEngine(on)
    expect(await submit($, '- 完了条件: PR を作成した。')).toEqual([])
    expect(await submit($, handoffPrompt('plan', '#1'))).toEqual([])
  })
})

/** deploy_watch の結果が届くまでを動かせる状態にし、/goal の実行と Claude への入力を積む。 */
function goalEngine(on: On): { goals: string[]; prompts: string[]; deliver: ($: Engine) => Promise<void> } {
  stubEngine(on)
  const clock = mock.clock(on)
  on('session.cwd', () => ({ value: '/repo' }))
  on('env.get', () => ({ value: undefined }))
  on('process.run', () => ran(''))
  const goals: string[] = []
  const prompts: string[] = []
  on('command.list', () => ({ value: [] }))
  on('command.run', ($, e) => {
    goals.push(e.args)
    return { text: '' }
  })
  on('prompt.submit', ($, e) => {
    prompts.push(e.text)
    return { text: e.text } as never
  })
  async function deliver($: Engine): Promise<void> {
    await $.tool.call({ tool: 'mcp__nt-developer__deploy_watch', pr: 1, kind: 'actions', workflow: 'deploy.yml', limit_sec: 60 } as never)
    await clock.advance(1)
  }
  return { goals, prompts, deliver }
}

const runGoal = ($: Engine, args: string) => $.command.run({ command: 'goal', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })

describe('結果が届いたときの /goal', () => {
  test('結果待ちを満たしたと認める /goal でも、結果を届けた後に /goal を走らせない', async ($, on) => {
    const { goals, prompts, deliver } = goalEngine(on)
    const staged = `検証を全部消化した。${WAITING}`
    await runGoal($, staged)
    await deliver($)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('デプロイ監視の結果')
    expect(goals).toEqual([staged])
  })
})

describe('自分のタブ', () => {
  test('close_self を渡さなければ閉じない', async ($, on) => {
    handoffEngine(on)
    let closing = false
    on('clock.after', () => {
      closing = true
      return { value: undefined } as never
    })
    const r = await $.tool.call({ tool: 'mcp__nt-developer__handoff', skill: 'implement', target: '#1' } as never)
    expect(closing).toBe(false)
    expect(String(r.result)).not.toContain('このタブは閉じる')
    expect(String(r.result)).toContain('implement の作業はこのタブで続けるな')
  })

  test('close_self: true なら閉じる', async ($, on) => {
    handoffEngine(on)
    let closing = false
    on('clock.after', () => {
      closing = true
      return { value: undefined } as never
    })
    const r = await $.tool.call({ tool: 'mcp__nt-developer__handoff', skill: 'implement', target: '#1', close_self: true } as never)
    expect(closing).toBe(true)
    expect(String(r.result)).toContain('このタブは閉じる')
  })
})
