import type { QuestionRecord, SkillRecord, TurnRecord } from '../../types'
import { isSkillNamed } from '../shell/records'

/** plan_confirm が出した確定の質問の記録に付ける札。AskUserQuestion の `metadata.source` にこの値があれば止める。 */
export const PLAN_CONFIRM = 'plan-confirm'

/** AskUserQuestion で計画の確定を聞いたときの拒否文。 */
export const CONFIRM_BY_TOOL = '🚫 計画の確定は AskUserQuestion で聞くな。mcp__nt-developer__plan_confirm に計画の「背景」「変わること」節の全文・確かめてほしいこと・URL を渡して聞き直せ。'

/** deep-review の指摘の採否を聞く質問に入れる `metadata.source`。 */
export const DEEP_REVIEW_QUESTION = 'deep-review'

/** skill が決まった手順の質問に入れる `metadata.source` の形（`nt-developer:<skill>`・`nt-setup:<skill>`）。 */
const FIXED_TAG = /^nt-(?:developer|setup):[a-z-]+$/

const APPROVAL = /進めて|進めろ|実装して|実装しろ|着手して|着手しろ|承認/

const DECLINE = /しない|せず|直す|やめ|待って|保留|まだ|前に|[?？]/

/**
 * 調べずに出してよい、決まった手順の質問か。札の skill をメインのループが起動済みのときだけ認める。
 * deep-review の札は、メインのループが deep_review_decide を呼んだ後だけ認める。
 */
export function isFixedQuestion(source: string | undefined, skills: readonly SkillRecord[], deepReviewDecided = false): boolean {
  if (source === DEEP_REVIEW_QUESTION) return deepReviewDecided
  if (source === undefined || !FIXED_TAG.test(source)) return false

  return skills.some(s => s.agentId === undefined && (s.skill === source || `nt-developer:${s.skill}` === source))
}


/** plan の確定の質問で、sinceTurn 以降に確定の答えが返っているか。 */
export function confirmedByQuestion(records: readonly QuestionRecord[], sinceTurn: number): boolean {
  return records.some(r => r.agentId === undefined && r.source === PLAN_CONFIRM && (r.turn ?? 0) >= sinceTurn && Object.values(r.answers).some(a => /確定/.test(a) && !DECLINE.test(a)))
}

/** 最後の発言が着手の承認か。否定・保留・疑問を含む発言は承認と数えない。 */
export function isApprovalPrompt(prompt: string): boolean {
  return APPROVAL.test(prompt) && !DECLINE.test(prompt)
}

/** メインのループで最後に plan を起動した後に、確定の答えも、承認の発言も、人の /implement も無ければ拒否文を返す。 */
export function implementDenial(skills: readonly SkillRecord[], questions: readonly QuestionRecord[], turn: TurnRecord): string | undefined {
  const main = skills.filter(s => s.agentId === undefined)
  const plans = main.filter(s => isSkillNamed(s.skill, ['plan']))
  if (plans.length === 0) return undefined

  const planTurn = Math.max(...plans.map(s => s.turn ?? 0))
  if (main.some(s => s.typed === true && isSkillNamed(s.skill, ['implement']) && (s.turn ?? 0) > planTurn)) return undefined
  if (confirmedByQuestion(questions, planTurn)) return undefined
  if (turn.index > planTurn && isApprovalPrompt(turn.prompt)) return undefined

  return [
    '🚫 計画の確定の承認を取らずに実装へ進もうとしている。',
    'plan skill の「実装に着手する前に承認を取れ」に従い、mcp__nt-developer__plan_confirm で確定を聞け。確定が返るまで implement も handoff も呼ぶな。',
  ].join('\n')
}
