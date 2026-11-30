import type { EngineInterface } from 'claude-code'
import { setConfirming } from '../shell/plan-confirm'

export type ConfirmInput = { background?: string; changes?: string; checks?: string[]; url?: string }

export const CONFIRM_QUESTION = 'この計画の内容で確定していいか？'

const CONFIRM_OPTIONS = ['確定する', '直してほしい']

/** 確定のダイアログの質問文。計画の中身の全文の後に、確定を聞く1文を置く。 */
export function confirmBody(input: Required<Pick<ConfirmInput, 'background' | 'changes' | 'url'>> & Pick<ConfirmInput, 'checks'>): string {
  const checks = (input.checks ?? []).map(c => c.trim()).filter(c => c !== '')
  const sections = [`## 背景\n${input.background.trim()}`, `## 変わること\n${input.changes.trim()}`]
  if (checks.length > 0) sections.push(`## 確かめてほしいこと\n${checks.map(c => `- ${c}`).join('\n')}`)

  return [...sections, `計画: ${input.url.trim()}`, CONFIRM_QUESTION].join('\n\n')
}

/** 計画の中身をダイアログに全文で出して確定を聞き、答えを返す。中身が欠けていれば聞かずに突き返す。 */
export async function planConfirm($: EngineInterface, input: ConfirmInput): Promise<string> {
  const missing = (['background', 'changes', 'url'] as const).filter(k => (input[k] ?? '').trim() === '')
  if (missing.length > 0) return `${missing.join('・')} が空なので聞かなかった。計画の「背景」「変わること」節の全文と、Issue の URL か plan.md の絶対パスを渡して呼び直せ。`

  const body = confirmBody({ background: input.background ?? '', changes: input.changes ?? '', url: input.url ?? '', checks: input.checks })
  setConfirming(body)
  try {
    return `ユーザーの答え: ${await $.ui.ask(body, { options: CONFIRM_OPTIONS, header: '計画確定' })}`
  } catch (error) {
    return `確定の質問を出せなかった（${String(error)}）。確定していない。`
  } finally {
    setConfirming(undefined)
  }
}
