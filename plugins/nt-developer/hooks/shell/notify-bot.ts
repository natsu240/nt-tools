import type { EngineInterface } from 'claude-code'
import { run } from './process'

/** 持ち主へ知らせる Orca の bot の名前。nt-setup の auto-code-review が auto-review.json の notifyBot に書く。 */
async function botName($: EngineInterface, home: string): Promise<string | undefined> {
  try {
    return (JSON.parse(await $.fs.read(`${home}/.claude/state/deep-review/auto-review.json`)) as { notifyBot?: string }).notifyBot || undefined
  } catch {
    return undefined
  }
}

/** Orca の bot に送り、bot から持ち主へ知らせさせる。送れなかったら理由を、bot が未設定なら空文字を返す。 */
export async function notifyBot($: EngineInterface, subject: string, body: string): Promise<string> {
  const bot = await botName($, (await $.env.get('HOME')) ?? '')
  if (bot === undefined) return ''
  const sent = await run($, ['orca', 'orchestration', 'send', '--to', `bot:${bot}`, '--type', 'escalation', '--subject', subject, '--body-file', '-', '--json'], { stdin: body })
  return sent.ok ? '' : `bot ${bot} への連絡に失敗した（終了コード ${sent.exitCode}）`
}
