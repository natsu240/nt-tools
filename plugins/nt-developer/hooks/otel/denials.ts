import type { EngineInterface } from 'claude-code'
import { mainRoot } from '../shell/repo'
import { DENIAL_INDEX, ensureIndexTemplate, esRequest } from './es'

type Call = { tool: string; agentId?: string }

/** 拒否文とは別の欄に残す集計用の値。opened_count・skipped_count・nudged は過去の会話を促すかを決めたときの内訳。 */
export type DenialDetail = {
  doc_keys?: string[]
  doc_sources?: string[]
  keywords?: string[]
  doc_count?: number
  followup?: 'asked' | 'not-asked'
  skip_reasons?: string[]
  opened_count?: number
  skipped_count?: number
  nudged?: boolean
}

const REASON_LIMIT = 200
const ES_TIMEOUT_MS = 2_000

/** 止めていない記録の reason の書き出し。拒否を数える集計はこれで始まる記録を除く。 */
export const NOTE_PREFIXES = ['note: ', 'followup: '] as const

async function recordDenial($: EngineInterface, call: Call, mod: string, reason: string, detail: DenialDetail = {}): Promise<void> {
  await ensureIndexTemplate($, DENIAL_INDEX, 'hooks/otel/denials-index-template.json')
  const cwd = await $.session.cwd()
  const now = await $.clock.now()
  const root = (await mainRoot($, cwd)) ?? cwd
  const doc = {
    '@timestamp': new Date(now).toISOString(),
    mod,
    tool: call.tool,
    reason: reason.slice(0, REASON_LIMIT),
    session_id: await $.session.id(),
    ...(call.agentId === undefined ? {} : { agent_id: call.agentId }),
    project: root.slice(root.lastIndexOf('/') + 1),
    ...detail,
  }
  await esRequest($, `/${DENIAL_INDEX}/_doc`, doc, 'POST', ES_TIMEOUT_MS)
}

/** 拒否の後の動き（聞き直したか・聞かずにターンを終えたか）を、拒否と同じ索引に残す。 */
export async function recordDenialFollowup($: EngineInterface, call: Call, mod: string, followup: 'asked' | 'not-asked'): Promise<void> {
  await recordDenial($, call, mod, `followup: ${followup}`, { followup }).catch(() => undefined)
}

/** 止めていない記録（飛ばした理由・促すかの判定）を、拒否と同じ索引に reason `note: <label>` で残す。 */
export async function recordNote($: EngineInterface, call: Call, mod: string, label: string, detail: DenialDetail): Promise<void> {
  await recordDenial($, call, mod, `${NOTE_PREFIXES[0]}${label}`, detail).catch(() => undefined)
}

/** tool.call で返す拒否を作り、mod が止めたことを Elasticsearch に残す。記録は待たないので、Elasticsearch が止まっていても拒否はそのまま返る。 */
export function denied($: EngineInterface, call: Call, mod: string, reason: string, detail?: DenialDetail): { deny: string } {
  void recordDenial($, call, mod, reason, detail).catch(() => undefined)
  return { deny: reason }
}
