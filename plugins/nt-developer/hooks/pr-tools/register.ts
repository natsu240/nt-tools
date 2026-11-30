import type { EngineInterface, Register } from 'claude-code'
import { mergePromiseRefusal } from '../shell/pr-author'
import { worktreeRoot } from '../shell/repo'
import { approvalWait, ciGuide, isAwaitingApproval, waitForCi } from './ci'
import { createPr, type CreateInput } from './create'
import { fetchReview, syncBase } from './followup'
import { mergePr, type MergeInput } from './merge'
import { preparePr, type PrepareInput } from './prepare'
import { rerequestReview } from './rerequest'
import { toast } from '../shell/chat-ui'

const TOOL = {
  prepare: 'mcp__nt-developer__pr_prepare',
  create: 'mcp__nt-developer__pr_create',
  merge: 'mcp__nt-developer__pr_merge',
  ciWait: 'mcp__nt-developer__ci_wait',
  reviewFetch: 'mcp__nt-developer__review_fetch',
  baseSync: 'mcp__nt-developer__base_sync',
  mergePromiseCheck: 'mcp__nt-developer__merge_promise_check',
  reviewRerequest: 'mcp__nt-developer__review_rerequest',
} as const

const shortName = (full: string) => full.split('__').at(-1) ?? full
const STRINGS = { type: 'array', items: { type: 'string' } } as const

export async function startPrTools($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: shortName(TOOL.prepare),
    description: 'PR を作る・編集する前の判定（mode・base の候補・遅れ・label・環境変数・Issue・統合 PR か・reviewer の login）を返す。',
    inputSchema: {
      type: 'object',
      properties: { pr: { type: 'number' }, base: { type: 'string' }, head: { type: 'string' }, reviewers: STRINGS },
    },
  })
  await $.tool.register({
    name: shortName(TOOL.create),
    description:
      'push して PR を作り（担当者は自分）、Issue を紐付ける。reviewer も draft も無ければ CI を裏で待ち、結果とマージ前の手順を次の入力で届ける。',
    inputSchema: {
      type: 'object',
      required: ['title', 'body', 'base'],
      properties: {
        title: { type: 'string' },
        body: { type: 'string', description: 'PR 本文の全文' },
        base: { type: 'string' },
        head: { type: 'string' },
        draft: { type: 'boolean' },
        reviewers: { ...STRINGS, description: 'login' },
        labels: STRINGS,
        attach: { ...STRINGS, description: "'<パス>#<説明>'。本文の ![説明](<パス>) と同じパスにしろ" },
        issues: { type: 'array', items: { type: 'number' }, description: 'Development 欄へ紐付ける Issue の番号' },
      },
    },
  })
  await $.tool.register({
    name: shortName(TOOL.merge),
    description: 'PR をマージコミット方式でマージし、後始末と deploy-watch を起動するか畳むかの判定を裏で進める（結果は次の入力で届く）。',
    inputSchema: {
      type: 'object',
      required: ['pr'],
      properties: {
        pr: { type: 'number', description: '作業中のリポジトリの PR' },
        delete_branch: { type: 'boolean' },
      },
    },
  })
  await $.tool.register({
    name: shortName(TOOL.ciWait),
    description: 'PR の CI を待ち直す。結果とマージ前の手順を返す（すぐ返り、結果は次の入力で届く）。',
    inputSchema: { type: 'object', required: ['pr'], properties: { pr: { type: 'number' } } },
  })
  await $.tool.register({
    name: shortName(TOOL.reviewFetch),
    description: 'PR のレビュー本体・行コメント・会話コメント・差分をファイルへ保存し、Flow（A: 他人の PR、B: 自分の PR）と紐付く Issue とあわせて返す。',
    inputSchema: { type: 'object', properties: { pr: { type: 'number', description: '省くとカレントブランチの open PR' } } },
  })
  await $.tool.register({
    name: shortName(TOOL.baseSync),
    description: 'コミット前に origin の base を取り込む。base を決められなければ候補を返す。コンフリクトしたら自動で解決せずに止める。',
    inputSchema: { type: 'object', properties: { base: { type: 'string' } } },
  })
  await $.tool.register({
    name: shortName(TOOL.mergePromiseCheck),
    description: 'PR へのレビュー・コメントの本文に、こちらでマージする旨を書いてよいかを返す。投稿時の hook と同じく、作成者と、オフショアの PR なら自分以外の社内メンバーが全員 Approve 済みかを見る。',
    inputSchema: {
      type: 'object',
      required: ['pr'],
      properties: { pr: { type: 'number' }, repo: { type: 'string', description: 'owner/repo。省くと作業中のリポジトリ' } },
    },
  })
  await $.tool.register({
    name: shortName(TOOL.reviewRerequest),
    description: '既存 PR へ push した後に呼ぶ。push で外れた Approve を探し、そのレビュアーへレビューを再依頼して、返信の締めの指示を返す。',
    inputSchema: { type: 'object', required: ['pr'], properties: { pr: { type: 'number', description: '作業中のリポジトリの PR' } } },
  })
}

/** こちらでマージする旨を書いてよいかを、書けないなら理由つきで返す。 */
async function checkMergePromise($: EngineInterface, input: { pr: number; repo?: string }): Promise<string> {
  const refused = await mergePromiseRefusal($, await $.session.cwd(), { pr: input.pr, ...(input.repo === undefined ? {} : { repo: input.repo }) })
  if (refused === undefined) return `書いてよい: PR #${input.pr} へのマージの宣言は投稿時の hook に止められない。書くかはリポジトリの規則に従え。`
  return `書くな: ${refused.reason}。こちらでマージする旨を本文に書くな。`
}

async function root($: EngineInterface): Promise<string> {
  const cwd = await $.session.cwd()
  return (await worktreeRoot($, cwd)) ?? cwd
}

const retryWait = (pr: number) => `マージせず mcp__nt-developer__ci_wait（pr: ${pr}）で待ち直せ。`

/** CI を待ち、マージ前の手順と一緒に Claude へ届ける。無人の実行では届け先が無いので、待ってから返す。 */
async function waitAndDeliver($: EngineInterface, dir: string, pr: number): Promise<string> {
  if (await $.env.get('NT_UNATTENDED')) return ciGuide(pr, await waitForCi($, dir, pr), await isAwaitingApproval($, dir, pr))
  $.clock.after(1, async () => {
    try {
      await $.prompt.submit({ text: ciGuide(pr, await waitForCi($, dir, pr), await isAwaitingApproval($, dir, pr)) })
    } catch (error) {
      void toast($, `PR #${pr} の CI 待ちの結果を届けられなかった: ${String(error)}`)
      await $.prompt.submit({ text: `PR #${pr} の CI 待ちが途中で失敗した（${String(error)}）。${retryWait(pr)}` }).catch(() => undefined)
    }
  })
  return `PR #${pr} の CI を裏で待ち始めた。結果は次の入力で届く。届くまでマージするな。結果が届かないまま次の入力が来たら \`gh pr checks ${pr}\` を見て、全部終わっていれば${retryWait(pr)}まだ走っていれば待ち直さずに待て。`
}

async function create($: EngineInterface, input: CreateInput, agentId: string | undefined): Promise<string> {
  const dir = await root($)
  const { pr, message } = await createPr($, dir, input, agentId)
  if (pr === undefined || input.draft === true) return message
  if ((input.reviewers ?? []).length > 0) return `${message}\n${approvalWait(pr)}`
  return `${message}\n${await waitAndDeliver($, dir, pr)}`
}

export const register: Register = on => {
  on('tool.call', { tool: TOOL.prepare }, async ($, e) => ({ result: JSON.stringify(await preparePr($, await root($), e as unknown as PrepareInput)) }))
  on('tool.call', { tool: TOOL.create }, async ($, e) => ({ result: await create($, e as unknown as CreateInput, e.agentId) }))
  on('tool.call', { tool: TOOL.merge }, async ($, e) => {
    const { ok, message } = await mergePr($, e as unknown as MergeInput)
    return ok ? { result: message } : { isError: true, result: message }
  })
  on('tool.call', { tool: TOOL.ciWait }, async ($, e) => ({ result: await waitAndDeliver($, await root($), Number(e.pr)) }))
  on('tool.call', { tool: TOOL.reviewFetch }, async ($, e) => ({ result: JSON.stringify(await fetchReview($, await root($), (e as { pr?: number }).pr)) }))
  on('tool.call', { tool: TOOL.mergePromiseCheck }, async ($, e) => ({ result: await checkMergePromise($, e as unknown as { pr: number; repo?: string }) }))
  on('tool.call', { tool: TOOL.reviewRerequest }, async ($, e) => ({ result: await rerequestReview($, await root($), Number(e.pr), e.agentId) }))
  on('tool.call', { tool: TOOL.baseSync }, async ($, e) => ({ result: (await syncBase($, await root($), (e as { base?: string }).base)).message }))
}
