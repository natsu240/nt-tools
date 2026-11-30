import { atCommandHead, GH_SUB, GIT_SUB, SP } from './command'
import { stripQuoted } from './strip'

/** skill を通して打つべき git・gh のコマンドの種類と、それを通す skill。 */
export const GitCategory = {
  commit: { skills: ['commit'], pattern: atCommandHead(`${GIT_SUB}commit(${SP}|$)`) },
  pr: { skills: ['pr'], pattern: atCommandHead(`${GH_SUB}pr${SP}+(create|edit)(${SP}|$)`) },
  'pr-review': { skills: ['pr-comment'], pattern: atCommandHead(`${GH_SUB}pr${SP}+(review|comment)(${SP}|$)`) },
} as const

export type GitCategoryName = keyof typeof GitCategory

const API = atCommandHead(`${GH_SUB}api(${SP}|$)`)
const API_MUTATE = /(-X[ \t]*(POST|PUT|PATCH|DELETE)\b|--method[ \t]+(POST|PUT|PATCH|DELETE)\b)/i
const API_PR_PATH = /(pulls\/[0-9]+\/reviews|issues\/[0-9]+\/comments|pulls\/[0-9]+\/comments)/

/** コマンドの種類。どれにも当たらなければ undefined。 */
export function gitCommandCategory(command: string): GitCategoryName | undefined {
  const stripped = stripQuoted(command)
  if (GitCategory.commit.pattern.test(stripped)) return 'commit'
  if (GitCategory.pr.pattern.test(stripped)) return 'pr'
  if (GitCategory['pr-review'].pattern.test(stripped)) return 'pr-review'
  if (API.test(stripped) && API_MUTATE.test(command) && API_PR_PATH.test(command)) return 'pr-review'
  return undefined
}
