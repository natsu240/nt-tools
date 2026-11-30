import { sha256Hex } from '../shell/hash'
import type { Media } from './media'

export const CATEGORIES = ['design', 'security', 'spec', 'bug', 'maintainability', 'test', 'other'] as const
export type Category = (typeof CATEGORIES)[number]

export const CATEGORY_LABELS: Record<Category, string> = {
  design: '前提・設計',
  security: 'セキュリティ',
  spec: '仕様との食い違い',
  bug: '誤動作',
  maintainability: '後から読む人・AI が迷う原因',
  test: 'テストの不足',
  other: 'その他',
}

export const DECISIONS = ['adopt', 'ask', 'confirm', 'reject'] as const
export type Decision = (typeof DECISIONS)[number]

export const DECISION_LABELS: Record<Decision, string> = {
  adopt: '自動で採用',
  ask: 'ユーザーに聞く',
  confirm: '作者に確認',
  reject: '却下',
}

export type RawFinding = {
  file: string
  line: number
  category: Category
  trigger: string
  depends_on_intent: boolean
  description: string
  evidence: string
  /** 直さなかったら誰がどれくらい困るか。前回までの記録には無いことがある。 */
  impact: string
  /** approve を止めないと判定した指摘だけ false。前回までの記録には無いことがある。 */
  blocks_approval?: boolean
}

export type Finding = RawFinding & {
  id: string
  engines: string[]
}

export type Verdict = {
  id: string
  decision: Decision
  reason: string
  /** 検証役が指摘を前提・設計に上げるときだけ入る。下げる向きは受け取らない。 */
  category?: 'design'
  /** false のときだけ approve して聞く。無ければ approve を止める。 */
  blocks_approval?: boolean
}

export type ClassifiedFinding = Finding & {
  decision: Decision
  reason: string
  media?: Media[]
  /** 前提・設計の指摘が出た回の、前提が決まってから見る細部の指摘。 */
  deferred?: true
}

export type PreviousStatus = {
  id: string
  fixed: boolean
  /** 作者の反論に筋が通っていたので取り下げた。 */
  withdrawn: boolean
  note: string
}

export type ReviewerOutput = {
  findings: RawFinding[]
  previous_status: PreviousStatus[]
}

export type VerifierOutput = {
  verdicts: Verdict[]
  new_findings: RawFinding[]
}

/** 文字列の中から JSON の値を探し、最も長く読めたものを返す。 */
export function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim()
  const candidates: string[] = []
  for (const m of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) candidates.push((m[1] ?? '').trim())
  candidates.push(...balancedBlocks(trimmed, '{', '}'))
  candidates.push(trimmed)
  candidates.sort((a, b) => b.length - a.length)
  for (const c of candidates) {
    try {
      return JSON.parse(c)
    } catch {
      continue
    }
  }
  return undefined
}

function balancedBlocks(text: string, open: string, close: string): string[] {
  const blocks: string[] = []
  let start = text.indexOf(open)
  while (start !== -1) {
    const end = findClose(text, start, open, close)
    if (end === -1) break
    blocks.push(text.slice(start, end + 1))
    start = text.indexOf(open, end + 1)
  }
  return blocks
}

function findClose(text: string, start: number, open: string, close: string): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (inString) {
      if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === open) depth++
    else if (ch === close && --depth === 0) return i
  }
  return -1
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function toCategory(value: unknown): Category {
  return (CATEGORIES as readonly unknown[]).includes(value) ? (value as Category) : 'other'
}

/** 1件分の値を指摘の形に揃える。file・description・impact が無いものは捨てる（困る人を書けない指摘は出さない）。 */
export function normalizeFinding(value: unknown): RawFinding | undefined {
  const r = asRecord(value)
  if (!r || typeof r.file !== 'string' || typeof r.description !== 'string' || typeof r.impact !== 'string' || r.impact.trim() === '') return undefined
  return {
    file: r.file.replace(/^\.\//, ''),
    line: Number.isInteger(r.line) ? (r.line as number) : 0,
    category: toCategory(r.category),
    trigger: typeof r.trigger === 'string' ? r.trigger : '',
    depends_on_intent: r.depends_on_intent === true,
    description: r.description,
    evidence: typeof r.evidence === 'string' ? r.evidence : '',
    impact: r.impact,
  }
}

/** レビュアーの答えを読む。形が違えば undefined を返す。 */
export function parseReviewerOutput(text: string): ReviewerOutput | undefined {
  const r = asRecord(parseJsonLoose(text))
  if (!r || !Array.isArray(r.findings)) return undefined
  const previous = Array.isArray(r.previous_status) ? r.previous_status : []
  return {
    findings: r.findings.map(normalizeFinding).filter((f): f is RawFinding => f !== undefined),
    previous_status: previous
      .map(asRecord)
      .filter((p): p is Record<string, unknown> => p !== undefined && typeof p.id === 'string')
      .map(p => ({ id: p.id as string, fixed: p.fixed === true, withdrawn: p.fixed !== true && p.withdrawn === true, note: typeof p.note === 'string' ? p.note : '' })),
  }
}

/** approve を止めない判定は false のときだけ受け取る。 */
export function notBlocking(value: { blocks_approval?: unknown }): { blocks_approval?: false } {
  return value.blocks_approval === false ? { blocks_approval: false } : {}
}

/** 検証役の答えを読む。形が違えば undefined を返す。 */
export function parseVerifierOutput(text: string): VerifierOutput | undefined {
  const r = asRecord(parseJsonLoose(text))
  if (!r || !Array.isArray(r.verdicts)) return undefined
  const verdicts = r.verdicts
    .map(asRecord)
    .filter((v): v is Record<string, unknown> => v !== undefined && typeof v.id === 'string')
    .map(v => ({
      id: v.id as string,
      decision: (DECISIONS as readonly unknown[]).includes(v.decision) ? (v.decision as Decision) : 'ask',
      reason: typeof v.reason === 'string' ? v.reason : '',
      ...(v.category === 'design' ? { category: 'design' as const } : {}),
      ...notBlocking(v),
    }))
  const added = Array.isArray(r.new_findings) ? r.new_findings : []
  const newFindings = added.flatMap(value => {
    const f = normalizeFinding(value)
    return f ? [{ ...f, ...notBlocking(asRecord(value) ?? {}) }] : []
  })
  return { verdicts, new_findings: newFindings }
}

/** 起点行の文字列から、空白の違いを無視した比較用の文字列を作る。 */
export function normalizeLineText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * 行番号ではなく起点行の文字列から指摘の指紋を作る。
 * @param anchorText 起点行の文字列。読めなかったときは説明文の先頭を使う
 */
export async function fingerprint(f: RawFinding, anchorText: string | undefined): Promise<string> {
  const anchor = anchorText !== undefined ? normalizeLineText(anchorText) : normalizeLineText(f.description).slice(0, 80)
  return sha256Hex(`${f.file}|${f.category}|${anchor}`)
}

/** 指紋が同じ指摘を1件にまとめ、見つけたエンジンを集める。先に並んだものを代表にする。 */
export function mergeByFingerprint(items: { finding: RawFinding; engine: string; fingerprint: string }[]): Finding[] {
  const byId = new Map<string, Finding>()
  for (const { finding, engine, fingerprint: fp } of items) {
    const id = fp.slice(0, 12)
    const existing = byId.get(id)
    if (existing) {
      if (!existing.engines.includes(engine)) existing.engines.push(engine)
      continue
    }
    byId.set(id, { ...finding, id, engines: [engine] })
  }
  return [...byId.values()]
}

/**
 * 検証役の判定を当てる。判定が無い指摘・前提・設計の指摘・却下された security の指摘は「ユーザーに聞く」に回す。
 * @param isLight 軽いレビューでは検証をしないので全件を「ユーザーに聞く」にする
 */
export function classify(findings: Finding[], verdicts: Verdict[], isLight: boolean): ClassifiedFinding[] {
  const byId = new Map(verdicts.map(v => [v.id, v]))
  return findings.map(original => {
    if (isLight) return { ...original, decision: 'ask', reason: '軽いレビューのため検証していない' }
    const v = byId.get(original.id)
    if (!v) return { ...original, decision: 'ask', reason: '検証役が判定を返さなかった' }
    const f = v.category ? { ...original, category: v.category } : original
    if (f.category === 'design' && v.decision !== 'ask') {
      return { ...f, decision: 'ask', reason: `前提・設計の指摘は方式を変えるかを人が決める（検証役の判断: ${v.reason}）`, ...notBlocking(v) }
    }
    if (f.category === 'security' && v.decision === 'reject') {
      return { ...f, decision: 'ask', reason: `security の指摘は自動で却下しない（検証役の判断: ${v.reason}）` }
    }
    return { ...f, decision: v.decision, reason: v.reason, ...notBlocking(v) }
  })
}

/** approve を止める指摘か。直させる指摘は止め、ほかは検証役が止めないと判定したものだけ止めない。 */
export function blocksApproval(f: ClassifiedFinding): boolean {
  if (f.decision === 'reject') return false
  if (f.decision === 'adopt') return true

  return f.blocks_approval !== false
}

export type PostKind = 'request-changes' | 'approve-asking' | 'approve'

/** 自動レビューの投稿種別。後回しにした細部が残る回・approve を止める指摘が残る回は止め、approve して聞く確認だけなら approve に確認を添える。 */
export function postKind(findings: ClassifiedFinding[]): PostKind {
  const open = findings.filter(f => f.decision !== 'reject')
  if (open.some(f => f.deferred || blocksApproval(f))) return 'request-changes'

  return open.length > 0 ? 'approve-asking' : 'approve'
}

export const DEFERRED_REASON = '前提・設計の指摘が出たため、前提が決まってから見る'

/** 前提・設計を見る担当の指摘。 */
export const MACRO_ENGINE = 'macro'

function isMacroDesign(f: Finding): boolean {
  return f.engines.includes(MACRO_ENGINE) && f.category === 'design'
}

/** 前提・設計を見る担当が前提・設計の指摘を出した回は、その担当以外の細部の指摘（前提・設計と security を除く）を「前提が決まってから見る」に回す。 */
export function deferDetails<T extends ClassifiedFinding>(findings: T[]): T[] {
  if (!findings.some(isMacroDesign)) return findings
  return findings.map(f =>
    f.engines.includes(MACRO_ENGINE) || f.category === 'design' || f.category === 'security' ? f : { ...f, deferred: true, reason: f.reason ? `${f.reason}／${DEFERRED_REASON}` : DEFERRED_REASON },
  )
}

export const CARRIED_OVER_REASON = '前回レビューしたコミットの時点からあった行への指摘。この PR で直すか別課題にするかを作者が決める'

/** 前回レビューしたコミットの時点からあった行への指摘を、却下を除いて「ユーザーに聞く」に回す。 */
export function askAboutCarriedOver<T extends ClassifiedFinding>(findings: T[], carriedOver: ReadonlySet<string>): T[] {
  return findings.map(f => (carriedOver.has(f.id) && f.decision !== 'reject' ? { ...f, decision: 'ask', reason: f.reason ? `${f.reason}／${CARRIED_OVER_REASON}` : CARRIED_OVER_REASON } : f))
}

/** 自動レビューの回は人に聞かないので、「ユーザーに聞く」を PR の作者への確認に回す。 */
export function askAuthors<T extends ClassifiedFinding>(findings: T[]): T[] {
  return findings.map(f => (f.decision === 'ask' ? { ...f, decision: 'confirm' } : f))
}

export function sortFindings<T extends RawFinding>(findings: T[]): T[] {
  return [...findings].sort((a, b) => CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category))
}

const DOC_PATH = /^(docs\/|(.*\/)?(README|CHANGELOG|LICENSE)(\.[A-Za-z0-9]+)?$)/i
const LOCK_FILE = /(^|\/)(composer\.lock|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/

/** 変更がドキュメントとロックファイルだけなら true。 */
export function isDocsOrLockOnly(changedFiles: string[]): boolean {
  return changedFiles.length > 0 && changedFiles.every(f => DOC_PATH.test(f) || LOCK_FILE.test(f))
}

/** gh pr view は GitHub App の作者を `app/<名前>` で返す。 */
export function isBotLogin(login: string | undefined): boolean {
  return login !== undefined && /\[bot\]$|^app\/|^dependabot|^renovate/i.test(login)
}
