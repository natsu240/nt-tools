import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { memoryFs, ran, stubEngine } from '../testing'
import { parseMode } from './register'
import { isDenied, withDenied } from './toggle'

const SETTINGS = '/home/u/.claude/settings.json'
const HOLDERS = '/home/u/.claude/state/artifact-switch'
const DENIED = '{\n  "permissions": {\n    "deny": [\n      "Bash(git clean:*)",\n      "Artifact"\n    ]\n  }\n}\n'
const ENABLED = '{\n  "permissions": {\n    "deny": [\n      "Bash(git clean:*)"\n    ]\n  }\n}\n'

/** settings.json と印のフォルダを表で持ち、rm だけを process.run で受ける。 */
function switchEngine(on: On, settings: string, sessionId = 's1'): Map<string, string> {
  const files = new Map([[SETTINGS, settings]])
  on('session.id', () => ({ value: sessionId }))
  on('ui.toast', () => ({ value: undefined }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('tool.register', ($, e) => ({ value: { tool: e.name } }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  memoryFs(on, files)
  on('process.run', ($, e) => {
    if (e.argv[0] === 'rm') files.delete(e.argv[2] ?? '')
    return ran()
  })
  on('skill.prompt', ($, e) => ({ text: e.text }))
  on('turn.complete', () => ({ text: '' }))
  return files
}

function state(files: Map<string, string>): string {
  const names = [...files.keys()].filter(p => p.startsWith(`${HOLDERS}/`)).map(p => p.slice(HOLDERS.length + 1)).sort()
  return `${isDenied(files.get(SETTINGS) ?? '') ? 'denied' : 'enabled'} [${names.join(' ')}]`
}

const endTurn = ($: Engine, agentId?: string) => $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer', ...(agentId ? { agentId } : {}) })
const runCommand = ($: Engine, args: string) => $.command.run({ command: 'artifact-switch', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })

describe('skill の起動とターンの終わり', () => {
  test('artifact skill の展開で deny を外して印を置き、メインのターンの終わりで戻す', async ($, on) => {
    const files = switchEngine(on, DENIED)
    await $.skill.prompt({ skill: 'nt-developer:artifact', text: '本文' })
    expect(state(files)).toBe('enabled [s1]')
    await endTurn($, 'agent-1')
    expect(state(files)).toBe('enabled [s1]')
    await endTurn($)
    expect(state(files)).toBe('denied []')
  })

  test('Skill ツールでの起動でも印を置き、他の skill では置かない', async ($, on) => {
    const files = switchEngine(on, DENIED)
    on('tool.call', () => ({ result: 'Launching skill' }))
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:artifact-design' })
    expect(state(files)).toBe('denied []')
    await $.tool.call({ tool: 'Skill', skill: 'artifact' })
    expect(state(files)).toBe('enabled [s1]')
  })

  test('元から有効なら印を置かず、deny に戻さない', async ($, on) => {
    const files = switchEngine(on, ENABLED)
    await $.skill.prompt({ skill: 'artifact', text: '本文' })
    await endTurn($)
    expect(state(files)).toBe('enabled []')
  })

  test('他のセッションが使っている間は deny に戻さない', async ($, on) => {
    const files = switchEngine(on, DENIED)
    files.set(`${HOLDERS}/s2`, '')
    await $.skill.prompt({ skill: 'artifact', text: '本文' })
    await endTurn($)
    expect(state(files)).toBe('enabled [s2]')
  })
})

describe('/artifact-switch', () => {
  test('引数の先頭の語で on / off / 反転を決める', () => {
    expect(parseMode('on')).toBe('on')
    expect(parseMode('off もう使わない')).toBe('off')
    expect(parseMode('')).toBe('toggle')
  })

  test('手で on にしたら自動では戻さず、off で印を全部消して deny にする', async ($, on) => {
    const files = switchEngine(on, DENIED)
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: false })
    files.set(`${HOLDERS}/s2`, '')
    expect((await runCommand($, 'on')).text).toContain('有効')
    await endTurn($)
    expect(state(files)).toBe('enabled [manual s2]')
    await runCommand($, 'off')
    expect(state(files)).toBe('denied []')
  })
})

describe('settings.json の書き換え', () => {
  test('書式を保って Artifact の行だけを足し引きする', () => {
    expect(withDenied(DENIED, false)).toBe(ENABLED)
    expect(withDenied(ENABLED, true)).toBe(DENIED)
    expect(withDenied(DENIED, true)).toBeUndefined()
    expect(JSON.parse(withDenied('{\n  "model": "opus"\n}\n', true) ?? '{}')).toEqual({ model: 'opus', permissions: { deny: ['Artifact'] } })
  })
})
