import type { EngineInterface, HttpInit, HttpResponse } from 'claude-code'
import { subscriptionRequests } from '../otel/es'

export type RateLimit = { percent: number; resetsAt?: number }


const ES_URL = 'http://localhost:9200'
const RATE_LIMIT_INDEX = 'claude-rate-limits'
const SENT_KEY = 'statusline.rateLimitSent'
const FIVE_HOURS = 18_000
const WEEK = 604_800

const ES_TIMEOUT_MS = 2_000

let isRecording = false

const isoSeconds = (epochSeconds: number) => new Date(epochSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')

/** Elasticsearch へ問い合わせる。`$.http.fetch` は打ち切りの指定を持たないので、時間内に返らなければ undefined にする。 */
function fetchEs($: EngineInterface, url: string, init?: HttpInit, timeoutMs = ES_TIMEOUT_MS): Promise<HttpResponse | undefined> {
  return Promise.race([$.http.fetch(url, init).catch(() => undefined), $.clock.sleep(timeoutMs).then(() => undefined)])
}

/** 経過時間の割合で枠の終わりの使用率を見積もる。経過が1分未満なら見積もらない。 */
export function projectPercent(percent: number, elapsedSeconds: number, windowSeconds: number): number | undefined {
  if (elapsedSeconds < 60) return undefined
  return Math.round((percent * windowSeconds) / elapsedSeconds)
}

/** 5時間枠の終わりの使用率の見積もり。 */
export function projectFiveHour(limit: RateLimit, now: number): number | undefined {
  if (limit.resetsAt === undefined) return undefined
  return projectPercent(limit.percent, now - (limit.resetsAt - FIVE_HOURS), FIVE_HOURS)
}

/** 7日枠の終わりの使用率の見積もり。 */
export function projectSevenDay(limit: RateLimit, now: number): number | undefined {
  if (limit.resetsAt === undefined) return undefined
  return projectPercent(limit.percent, now - (limit.resetsAt - WEEK), WEEK)
}

/** 利用枠の使用率を Elasticsearch に残す。前に送れた値から変わったときだけ送り、送れたときだけ覚える。送っている途中なら飛ばす。 */
export async function recordRateLimits(
  $: EngineInterface,
  args: { now: number; project: string; sessionId: string; model: string; version: string; fiveHour?: RateLimit; sevenDay?: RateLimit },
): Promise<void> {
  const { fiveHour, sevenDay } = args
  if (isRecording || (!fiveHour && !sevenDay)) return
  isRecording = true
  try {
    const snapshot = `${fiveHour?.percent ?? ''}/${sevenDay?.percent ?? ''}`
    const sent = (await $.store.get(SENT_KEY)) as { snapshot?: string } | undefined
    if (sent?.snapshot === snapshot) return
    const doc: Record<string, unknown> = { '@timestamp': isoSeconds(args.now), project: args.project, session_id: args.sessionId, model: args.model }
    if (args.version) doc.version = args.version
    if (fiveHour) doc.five_hour = limitDoc(fiveHour)
    if (sevenDay) doc.seven_day = limitDoc(sevenDay)
    const r = await fetchEs($, `${ES_URL}/${RATE_LIMIT_INDEX}/_doc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(doc),
    })
    if (r?.ok) await $.store.set(SENT_KEY, { snapshot })
  } finally {
    isRecording = false
  }
}

const limitDoc = (limit: RateLimit) => ({ used_percentage: limit.percent, ...(limit.resetsAt === undefined ? {} : { resets_at: limit.resetsAt }) })

export const RATE_LIMIT_TEMPLATE = 'hooks/statusline/rate-limits-index-template.json'
