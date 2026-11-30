import { update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import { HANDOFF } from '../handoff/register'
import { denied } from '../otel/denials'
import { failedGuard } from '../shell/guard'
import { askedQuestions, calledSkills, isSkillNamed } from '../shell/records'
import { isPlanConfirmAsk } from '../shell/plan-confirm'
import { currentTurn } from '../shell/turn'
import { CONFIRM_BY_TOOL, implementDenial, PLAN_CONFIRM } from './rules'

const ATTENDED = { plugin: 'nt-developer', key: 'attended' } as const
const DEEP_REVIEW_DECIDED = { plugin: 'nt-developer', key: 'deepReviewDecided' } as const


/** session.start で、人が見ている起動かを残す。 */
export async function rememberAttended($: EngineInterface, attended: boolean): Promise<void> {
  await update($, ATTENDED, () => attended)
}

/** メインのループが deep_review_decide を呼んだことを残す。 */
export async function rememberDeepReviewDecided($: EngineInterface): Promise<void> {
  await update($, DEEP_REVIEW_DECIDED, () => true)
}

async function isAttendedSession($: EngineInterface): Promise<boolean> {
  return (await $.state.get(ATTENDED)).value === true
}


async function startDenial($: EngineInterface): Promise<string | undefined> {
  if (!(await isAttendedSession($))) return undefined

  return implementDenial(await calledSkills($), await askedQuestions($), await currentTurn($))
}

export const register: Register = on => {
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    if (isPlanConfirmAsk(e)) return next(e)
    if (e.metadata?.source === PLAN_CONFIRM) return denied($, e, 'judgment-gate', CONFIRM_BY_TOOL)
    if (e.agentId !== undefined) return next(e)

    return next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('AskUserQuestion', next.error) }))

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    if (e.agentId !== undefined || !isSkillNamed(e.skill, ['implement'])) return next(e)

    const reason = await startDenial($)

    return reason === undefined ? next(e) : denied($, e, 'judgment-gate', reason)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('Skill', next.error) }))

  on('tool.call', { tool: HANDOFF }, async ($, e, next) => {
    if (e.agentId !== undefined || (e as unknown as { skill?: string }).skill !== 'implement') return next(e)

    const reason = await startDenial($)

    return reason === undefined ? next(e) : denied($, e, 'judgment-gate', reason)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('handoff', next.error) }))
}
