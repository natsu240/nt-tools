import { blocksApproval, CATEGORY_LABELS, DECISION_LABELS, postKind, sortFindings, type ClassifiedFinding, type PostKind, type PreviousStatus } from './findings'
import type { RuntimeCheck } from './runtime'

export type ReportInput = {
  target: string
  recordKey: string
  isOwnChange: boolean
  auto: boolean
  isLight: boolean
  lightReason: string
  diffFrom: string
  warnings: string[]
  statusLines: string[]
  findings: (ClassifiedFinding & { runtime?: RuntimeCheck })[]
  previousStatus: PreviousStatus[]
}

const RUNTIME_LABELS: Record<RuntimeCheck['result'], string> = {
  reproduced: '動かして再現した',
  not_reproduced: '動かしたが再現しなかった',
  unverified: '動かして確かめられなかった',
}

function findingBlock(f: ReportInput['findings'][number], showApproval: boolean): string {
  const lines = [
    `- [${f.id}] ${f.file}:${f.line}（${CATEGORY_LABELS[f.category]}）${f.description}`,
    `  - 困る人: ${(f.impact ?? '').replace(/\s*\n\s*/g, ' ')}`,
    `  - 根拠: ${f.evidence.replace(/\s*\n\s*/g, ' ')}`,
    `  - 判断: ${f.deferred ? `前提が変わらなければ${DECISION_LABELS[f.decision]}。${f.reason}` : f.reason}`,
  ]
  if (showApproval && f.decision !== 'reject') lines.push(`  - approve: ${blocksApproval(f) ? APPROVAL_BLOCKED : APPROVAL_ASKING}`)
  if (f.runtime) lines.push(`  - 実行確認: ${RUNTIME_LABELS[f.runtime.result]}（${f.runtime.observation.replace(/\s*\n\s*/g, ' ')}）`)
  for (const m of f.media ?? []) lines.push(`  - 画像・動画: ${m.path}（${m.label || '説明なし'}）${m.frames.length > 0 ? ` 抜いたコマ: ${m.frames.join(' ')}` : ''}`)
  return lines.join('\n')
}

function section(title: string, items: ReportInput['findings'], showApproval = false): string[] {
  if (items.length === 0) return [`## ${title}（0 件）`, '']
  return [`## ${title}（${items.length} 件）`, '', ...sortFindings(items).map(f => findingBlock(f, showApproval)), '']
}

export const DEFERRED_SECTION = '前提が決まってから見る'
export const APPROVAL_BLOCKED = '止める'
export const APPROVAL_ASKING = '止めずに聞く'
export const CONFIRM_BLOCKING_SECTION = '作者に確認（approve を止める）'
export const CONFIRM_ASKING_SECTION = '作者に確認（approve して聞く）'

export const POST_KIND_LABELS: Record<PostKind, string> = {
  'request-changes': '--request-changes',
  'approve-asking': '--approve（確認を添える）',
  approve: '--approve',
}

function previousLabel(p: PreviousStatus): string {
  if (p.fixed) return '直った'
  return p.withdrawn ? '取り下げた' : '直っていない'
}

/** モデルが読んで採否を進めるための結果の本文を組み立てる。 */
export function renderReport(r: ReportInput): string {
  const deferred = r.findings.filter(f => f.deferred)
  const current = r.findings.filter(f => !f.deferred)
  const ask = current.filter(f => f.decision === 'ask')
  const askUser = r.isOwnChange ? ask.filter(f => f.category === 'design') : ask
  const decideByPlan = r.isOwnChange ? ask.filter(f => f.category !== 'design') : []
  const confirm = current.filter(f => f.decision === 'confirm')
  const confirmBlocking = confirm.filter(blocksApproval)
  const confirmAsking = confirm.filter(f => !blocksApproval(f))
  const reject = current.filter(f => f.decision === 'reject')
  const adopt = current.filter(f => f.decision === 'adopt')
  const lines = [
    `# deep-review の結果（${r.target || '手元の変更'}）`,
    '',
    `- 記録のキー: ${r.recordKey}`,
    `- 見た差分: ${r.diffFrom}からの差分`,
    `- 変更の持ち主: ${r.isOwnChange ? '自分' : '他人'}`,
    ...(r.isLight ? [`- 軽いレビュー: ${r.lightReason}。Claude 1本だけで見て、検証はしていない`] : []),
    ...(r.auto ? [`- 投稿種別: ${POST_KIND_LABELS[postKind(r.findings)]}`] : []),
    ...r.statusLines.map(l => `- ${l}`),
    '',
  ]
  if (r.warnings.length > 0) lines.push('## 警告', '', ...r.warnings.map(w => `- ${w}`), '')
  const showApproval = !r.isOwnChange
  if (!r.auto && (!r.isOwnChange || askUser.length > 0)) lines.push(...section('ユーザーに聞く', askUser, showApproval))
  if (!r.auto && r.isOwnChange) lines.push(...section('計画を根拠に採否を決める', decideByPlan))
  if (r.auto || confirmBlocking.length > 0) lines.push(...section(CONFIRM_BLOCKING_SECTION, confirmBlocking))
  if (r.auto || confirmAsking.length > 0) lines.push(...section(CONFIRM_ASKING_SECTION, confirmAsking))
  lines.push(...section('却下', reject))
  lines.push(...section(r.isOwnChange ? '自動で採用（修正の材料）' : '自動で採用（PR コメントの材料）', adopt, showApproval && !r.auto))
  if (deferred.length > 0) lines.push(...section(DEFERRED_SECTION, deferred))
  if (r.previousStatus.length > 0) {
    lines.push('## 前回の指摘の状況', '', ...r.previousStatus.map(p => `- [${p.id}] ${previousLabel(p)}: ${p.note}`), '')
  }
  return lines.join('\n')
}

const MEDIA_GUIDE = '投稿する指摘に「画像・動画」があれば、pr-comment の「画像・動画を添える」節に従って添えろ。'

/** 結果を受け取ったモデルがやることの指示。 */
export function renderGuide(r: Pick<ReportInput, 'recordKey' | 'isOwnChange' | 'auto'>, decideTool: string): string {
  if (r.auto) {
    return [
      'deep-review の結果を受け取った。ユーザーには何も聞かずに次の順で進めろ。',
      `- \`nt-developer:pr-comment\` を起動し、無人実行として「自動で採用」と「${CONFIRM_BLOCKING_SECTION}」「${CONFIRM_ASKING_SECTION}」の指摘を PR に投稿しろ。「却下」と「${DEFERRED_SECTION}」の指摘は書くな`,
      '- 投稿種別は結果の「投稿種別」に従え',
      `- ${MEDIA_GUIDE}`,
      '- 投稿したら終われ',
    ].join('\n')
  }
  const after = r.isOwnChange
    ? '採用した指摘と「自動で採用」の指摘を、Edit で直せ。'
    : `採用した指摘と「自動で採用」の指摘で、\`nt-developer:pr-comment\` を起動して PR の作者へのコメントを作れ。相手に伝わって直してもらえる書き方にしろ。投稿種別は、採用した指摘の「approve」が1件でも「${APPROVAL_BLOCKED}」なら --request-changes、「${APPROVAL_ASKING}」だけなら --approve に確認を添え、採用した指摘が無ければ --approve にしろ。${MEDIA_GUIDE}`
  return [
    'deep-review の結果を受け取った。次の順で進めろ。',
    r.isOwnChange
      ? `- 「計画を根拠に採否を決める」の各指摘は、ユーザーに聞かず、計画のゴール・決めたこと・\`quality-axes.md\` の対応の要否の軸（直さなかったら誰がどれくらい困るか・直すと何が増えるか）を根拠に採用か取り下げかを自分で決め、\`${decideTool}\` を1回呼んで record_key に「${r.recordKey}」、decisions に各指摘の id・採否・決めた理由（reason）を渡せ。要件が決まっておらず計画から決められない指摘だけ、下の書き方で説明を本文に出し、同じ呼び出しの questions に質問文を渡してユーザーに聞け。「ユーザーに聞く」の指摘は前提・設計を疑うもので計画そのものを問うので、計画を根拠に決めず、同じ呼び出しの questions に渡して聞け`
      : `- 「ユーザーに聞く」の各指摘は、下の書き方で説明を本文に出し、questions に各指摘の id と質問文を渡して \`${decideTool}\` を1回呼べ（record_key は「${r.recordKey}」）。ツールが1件ずつ「採用する / 取り下げる」を聞いて記録する`,
    '- ユーザーに聞く指摘は、ツールを呼ぶ前に各指摘の説明を本文に出せ。説明は、どの画面・操作で → 何が起きる → 直すとどう変わる、の順に、コードを見ていない人に通じる書き方にしろ（ファイル名・行番号・関数名・コード片を出すな）。questions の質問文は、どの指摘かが分かる1文にしろ',
    '- 「却下」の一覧は、各指摘を「何が起きるという指摘か・なぜ却下したか」の1行に、ユーザーに聞く指摘の説明と同じ書き方で書き直して表示しろ。ユーザーが採用に変えたいと言ったものだけ採用として記録しろ',
    '- ユーザーが deep-review の出さなかった問題を指摘したとき、同じ種類の指摘を何度も取り下げたときは、`nt-developer:gripe` を起動し、その種類を拾う・拾わない規則として（例を並べずに）レビュアーの指示文に足すよう頼め',
    `- 「${DEFERRED_SECTION}」の指摘は、前提・設計の指摘の採否が決まるまで採否を決めるな・直すな・PR コメントに書くな。前提を変えないと決まったら、各指摘の「判断」の分け方どおりに扱え`,
    `- ${after}`,
  ].join('\n')
}
