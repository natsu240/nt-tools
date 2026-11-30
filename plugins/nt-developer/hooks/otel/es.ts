import type { EngineInterface } from 'claude-code'

export const ES_URL = 'http://localhost:9200'
export const LOG_INDEX = 'logs-generic.otel-default'
export const RATE_LIMIT_INDEX = 'claude-rate-limits'
export const DENIAL_INDEX = 'claude-hook-denials'

// この時刻より前の claude-sonnet-5 の cost_usd は、内部単価が公式単価の 1.5 倍で計算されている。
const SONNET_5_OVERPRICED_UNTIL_MS = Date.parse('2026-08-22T13:20:00+09:00')
const COST_FIELD = 'attributes.cost_usd'
const OFFICIAL_COST_FIELD = 'cost_usd_official'
const OFFICIAL_COST_SCRIPT = `
double c = 0;
if (doc.containsKey('attributes.cost_usd') && doc['attributes.cost_usd'].size() > 0) { c = doc['attributes.cost_usd'].value; }
if (doc.containsKey('attributes.model.keyword') && doc['attributes.model.keyword'].size() > 0
    && doc['attributes.model.keyword'].value == 'claude-sonnet-5'
    && doc['@timestamp'].value.toInstant().toEpochMilli() < params.until) { c = c / 1.5; }
emit(c);
`

export type Period = { from?: string; to?: string }
export type EsBody = Record<string, unknown>

/** Console の API キーで動く無人実行の job。週間制限を消費しないので、使用率と突き合わせる消費から外す。 */
const API_KEY_JOBS = ['auto-code-review', 'auto-code-reply']

/** 期間内のサブスクリプションの api_request（API キーの無人実行を除く）を絞る条件。 */
export function subscriptionRequests(range: EsBody): EsBody {
  return { bool: { filter: [{ term: { event_name: 'api_request' } }, { range: { '@timestamp': range } }], must_not: [{ terms: { 'resource.attributes.job.keyword': API_KEY_JOBS } }] } }
}

/** 検索の本文の cost_usd を公式単価へ補正した値に置き換え、期間を渡されたら条件を足す。検索でない本文（PIT を閉じる等）には期間を渡すな。 */
export function prepare(body: EsBody, period?: Period): EsBody {
  let out = body
  const text = JSON.stringify(body)
  if (text.includes(COST_FIELD)) {
    out = JSON.parse(text.replaceAll(COST_FIELD, OFFICIAL_COST_FIELD)) as EsBody
    out.runtime_mappings = {
      ...((out.runtime_mappings as Record<string, unknown> | undefined) ?? {}),
      [OFFICIAL_COST_FIELD]: { type: 'double', script: { source: OFFICIAL_COST_SCRIPT, params: { until: SONNET_5_OVERPRICED_UNTIL_MS } } },
    }
  }
  const bounds = { ...(period?.from ? { gte: period.from } : {}), ...(period?.to ? { lt: period.to } : {}) }
  if (Object.keys(bounds).length > 0) out = { ...out, query: { bool: { filter: [out.query ?? { match_all: {} }, { range: { '@timestamp': bounds } }] } } }
  return out
}

export class EsError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

const readyTemplates = new Set<string>()

/** 時間内に返った状態コード。繋がらない・時間切れなら undefined。 */
async function statusOf($: EngineInterface, path: string, init: { method: string; body?: string }, timeoutMs: number): Promise<number | undefined> {
  const request = $.http.fetch(`${ES_URL}${path}`, { ...init, headers: { 'Content-Type': 'application/json' } }).catch(() => undefined)
  const r = await Promise.race([request, $.clock.sleep(timeoutMs).then(() => undefined)])
  return r?.status
}

/** インデックスの型をテンプレートで先に決める（無いと Elasticsearch が型を推測し、数値が丸められ文字列が kuromoji で分解される）。置けなければ次の呼び出しでやり直す。 */
export async function ensureIndexTemplate($: EngineInterface, index: string, templatePath: string): Promise<void> {
  if (readyTemplates.has(index)) return
  const path = `/_index_template/${index}`
  const probe = await statusOf($, path, { method: 'GET' }, 2_000)
  if (probe === 200) {
    readyTemplates.add(index)
    return
  }
  if (probe !== 404) return
  const body = await $.fs.read(`${$.plugin.root}/${templatePath}`)
  if ((await statusOf($, path, { method: 'PUT', body }, 5_000)) === 200) readyTemplates.add(index)
}

/** Elasticsearch へ JSON を送る。`$.http.fetch` は打ち切りの指定を持たないので、時間内に返らなければ失敗にする。 */
export async function esRequest($: EngineInterface, path: string, body?: EsBody, method = 'POST', timeoutMs = 60_000): Promise<Record<string, unknown>> {
  const request = $.http.fetch(`${ES_URL}${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const r = await Promise.race([request.catch(() => undefined), $.clock.sleep(timeoutMs).then(() => 'timeout' as const)])
  if (r === 'timeout') throw new EsError(`Elasticsearch が ${timeoutMs / 1000} 秒以内に返さなかった`, 0)
  if (r === undefined) throw new EsError(`Elasticsearch に接続できない（${ES_URL}）。'bash ~/.claude/otel/compose.sh up -d' でコンテナを起動しろ`, 0)
  if (!r.ok) throw new EsError(`Elasticsearch が ${r.status} を返した: ${r.text.slice(0, 400)}`, r.status)
  return JSON.parse(r.text) as Record<string, unknown>
}

/** 補正と期間を足して _search を投げる。 */
export async function search($: EngineInterface, index: string, body: EsBody, period?: Period): Promise<Record<string, unknown>> {
  return esRequest($, `/${index}/_search`, prepare(body, period))
}
