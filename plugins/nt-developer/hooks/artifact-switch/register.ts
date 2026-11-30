import type { EngineInterface, Register, TurnCompleteInput } from 'claude-code'
import { acquire, manualToggle, release } from './toggle'
import { toast } from '../shell/chat-ui'

type Mode = 'on' | 'off' | 'toggle'

const ARTIFACT_SKILL = /^(nt-developer:)?artifact$/

/** `/artifact-switch` の引数の先頭の語を読む。on / off 以外・無しは反転にする。 */
export function parseMode(args: string): Mode {
  const first = args.trim().split(/\s+/)[0]
  return first === 'on' || first === 'off' ? first : 'toggle'
}

/** 切り替えを実行し、結果の1行を返す。失敗したら画面にも出す。 */
async function toggle($: EngineInterface, action: () => Promise<string>): Promise<string> {
  try {
    return await action()
  } catch (error) {
    const failure = `Artifact の切り替えに失敗した: ${String(error)}`
    void toast($, failure)
    return failure
  }
}

/** artifact skill なら、このセッションの印を置いて有効にする。 */
async function acquireFor($: EngineInterface, skill: string): Promise<void> {
  if (!ARTIFACT_SKILL.test(skill)) return
  const session = await $.session.id()
  await toggle($, () => acquire($, session))
}

/** セッションの開始時に `/artifact-switch` を登録する。 */
export async function startArtifactSwitch($: EngineInterface): Promise<void> {
  await $.command.register({ name: 'artifact-switch', description: 'Artifact ツールの有効・無効を切り替える', argumentHint: '[on|off]' })
}

/** メインのターンの終わりに Artifact ツールを元に戻す。有効にしたかどうかはセッションごとの印で持ち、印の無いセッションでは何も変わらない。 */
export async function releaseOnTurnEnd($: EngineInterface, e: TurnCompleteInput): Promise<void> {
  if (e.agentId !== undefined) return
  const session = await $.session.id()
  await toggle($, () => release($, session))
}

export const register: Register = on => {
  on('command.run', { command: 'artifact-switch' }, async ($, e) => ({ text: await toggle($, () => manualToggle($, parseMode(e.args))) }))

  on('skill.prompt', async ($, e, next) => {
    const prompt = await next(e)
    await acquireFor($, e.skill)
    return prompt
  })

  // 組織が Claude Code を管理している環境では skill.prompt がプラグインに届かないので、Skill ツールの呼び出しでも拾う。
  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    const result = await next(e)
    await acquireFor($, e.skill)
    return result
  })
}
