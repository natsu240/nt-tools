import type { EngineInterface } from 'claude-code'
import { run } from '../shell/process'

const ENTRY = 'Artifact'
const MANUAL = 'manual'
const ENTRY_LINE = new RegExp(`\\n[ \\t]*"${ENTRY}"[ \\t]*,?`)

/** permissions.deny の `[ ]` の中身の範囲。 */
function denyBlock(text: string): { start: number; end: number } | undefined {
  const m = /"deny"\s*:\s*\[/.exec(text)
  if (m === null) return undefined
  let depth = 1
  let i = m.index + m[0].length
  for (; i < text.length && depth > 0; i++) {
    if (text[i] === '[') depth++
    else if (text[i] === ']') depth--
  }
  return { start: m.index + m[0].length, end: i - 1 }
}

export function isDenied(text: string): boolean {
  const block = denyBlock(text)
  return block !== undefined && ENTRY_LINE.test(text.slice(block.start, block.end))
}

/** deny の状態を変えた settings.json の本文。変わらなければ undefined。書式を保つため、JSON を組み直さずに該当行だけを足し引きする。 */
export function withDenied(text: string, denied: boolean): string | undefined {
  const block = denyBlock(text)
  if (block === undefined) {
    if (!denied) return undefined
    const data = JSON.parse(text) as { permissions?: { deny?: string[] } }
    data.permissions = { ...(data.permissions ?? {}), deny: [ENTRY] }
    return `${JSON.stringify(data, null, 2)}\n`
  }
  const body = text.slice(block.start, block.end)
  const present = ENTRY_LINE.test(body)
  if (present === denied) return undefined
  let next: string
  if (present) next = body.replace(ENTRY_LINE, '').replace(/,(\s*)$/, '$1')
  else {
    const pad = /\n([ \t]*)"/.exec(body)?.[1] ?? '      '
    const withComma = body.trim() === '' ? body : body.replace(/(\S)(\s*)$/, '$1,$2')
    next = withComma.replace(/(\s*)$/, `\n${pad}"${ENTRY}"$1`)
  }
  const result = text.slice(0, block.start) + next + text.slice(block.end)
  JSON.parse(result)
  return result
}

async function paths($: EngineInterface): Promise<{ settings: string; holders: string }> {
  const home = (await $.env.get('HOME')) ?? ''
  // settings.json は全セッション共通なので、有効にしているセッションの印を置き、最後の1つが手放すまで deny に戻さない。
  return { settings: `${home}/.claude/settings.json`, holders: `${home}/.claude/state/artifact-switch` }
}

async function holders($: EngineInterface, dir: string): Promise<string[]> {
  return (await $.fs.list(dir).catch(() => [])).map(e => e.name).sort()
}

async function setDenied($: EngineInterface, settings: string, denied: boolean): Promise<boolean> {
  const next = withDenied(await $.fs.read(settings), denied)
  if (next === undefined) return false
  await $.fs.write(settings, next)
  return true
}

/** 手動の切り替え。on は手動の印を置き、off は全セッションの印を消す。 */
export async function manualToggle($: EngineInterface, mode: 'on' | 'off' | 'toggle'): Promise<string> {
  const { settings, holders: dir } = await paths($)
  const want = mode === 'toggle' ? (isDenied(await $.fs.read(settings)) ? 'on' : 'off') : mode
  if (want === 'on') {
    await $.fs.write(`${dir}/${MANUAL}`, '')
    return (await setDenied($, settings, false)) ? 'Artifact を有効（deny から外した）にした。' : '既に有効。手で off にするまで有効のままにする。'
  }
  for (const name of await holders($, dir)) await run($, ['rm', '-f', `${dir}/${name}`])
  return (await setDenied($, settings, true)) ? 'Artifact を deny にした。' : '既に deny。変更なし。'
}

/** skill の起動で、deny なら外してこのセッションの印を置く。 */
export async function acquire($: EngineInterface, session: string): Promise<string> {
  const { settings, holders: dir } = await paths($)
  if (!isDenied(await $.fs.read(settings)) && (await holders($, dir)).length === 0) return '既に有効。このセッションは無効に戻さない。'
  await $.fs.write(`${dir}/${session}`, '')
  return (await setDenied($, settings, false)) ? 'Artifact を有効（deny から外した）にした。' : '既に有効。'
}

/** ターンの終わりに、このセッションの印を消し、印が1つも残らなければ deny に戻す。 */
export async function release($: EngineInterface, session: string): Promise<string> {
  const { settings, holders: dir } = await paths($)
  const all = await holders($, dir)
  if (!all.includes(session)) return 'このセッションは有効にしていない。変更なし。'
  const others = all.filter(n => n !== session)
  if (others.length === 0) await setDenied($, settings, true)
  await run($, ['rm', '-f', `${dir}/${session}`])
  return others.length === 0 ? 'Artifact を deny に戻した。' : '他に使っているセッションがあるので有効のままにする。'
}
