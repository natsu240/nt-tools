import type { EngineInterface } from 'claude-code'
import { downWorktreeApp } from './compose'
import { git, realPath, run } from './process'

const ORCA_TIMEOUT_MS = 20_000

/** orca を JSON で呼ぶ。orca は失敗しても終了コード0を返すことがあるので、`ok` で判定する。 */
export async function orcaJson($: EngineInterface, args: readonly string[]): Promise<{ ok: boolean; result?: unknown }> {
  const r = await run($, ['orca', ...args, '--json'], { timeoutMs: ORCA_TIMEOUT_MS })
  try {
    const parsed = JSON.parse(r.stdout) as { ok?: boolean; result?: unknown }
    return { ok: parsed.ok === true, result: parsed.result }
  } catch {
    return { ok: false }
  }
}

/** 端末が繋がっているワークツリーの実体のパス。繋がっていれば別の会話が居る。 */
export async function liveWorktreePaths($: EngineInterface): Promise<Set<string>> {
  const { ok, result } = await orcaJson($, ['worktree', 'ps', '--limit', '200'])
  if (!ok) return new Set()
  const worktrees = (result as { worktrees?: { path: string; liveTerminalCount?: number; hasAttachedPty?: boolean }[] }).worktrees ?? []
  const live = worktrees.filter(w => (w.liveTerminalCount ?? 0) > 0 || w.hasAttachedPty === true)
  return new Set(await Promise.all(live.map(w => realPath($, w.path))))
}

/** orca agent launch・orca worktree create --agent の起動結果。 */
export type AgentLaunch = { outcome?: { handle?: string }; prompt?: { outcome?: string } }

/** Claude が起動し、指示文の受け取りの結果が返っていて、それが not-delivered でない。 */
export function agentLaunched(launch: unknown): launch is AgentLaunch & { outcome: { handle: string } } {
  const { outcome, prompt } = (launch ?? {}) as AgentLaunch
  return outcome?.handle !== undefined && prompt?.outcome !== undefined && prompt.outcome !== 'not-delivered'
}

export async function hasLocalChanges($: EngineInterface, path: string): Promise<boolean> {
  return (await git($, path, ['status', '--porcelain'])).stdout.trim() !== ''
}

/** origin にそのブランチがもう無いか。問い合わせに失敗したら false。 */
export async function isRemoteBranchGone($: EngineInterface, repo: string, branch: string): Promise<boolean> {
  const r = await run($, ['git', '-C', repo, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { timeoutMs: ORCA_TIMEOUT_MS })
  return r.ok && r.stdout.trim() === ''
}

/**
 * ワークツリーを畳む。本体・未コミットの変更がある・端末が繋がっているものは畳まない。畳む前にそのワークツリーの compose を down する。
 *
 * Orca の管理下なら `orca worktree rm --run-hooks` で畳み、失敗しても git worktree remove へ切り替えない（git だと Orca のカードが残り、`--run-hooks` が無いと archive フックが飛ぶ。CLI が落ちても Orca は削除を続けており、git が同じフォルダを消すと途中で止まる）。
 */
export async function removeWorktree($: EngineInterface, path: string, main: string, live?: Set<string>): Promise<boolean> {
  if (path === main || (await hasLocalChanges($, path))) return false
  if ((live ?? (await liveWorktreePaths($))).has(await realPath($, path))) return false
  await downWorktreeApp($, path)
  if ((await orcaJson($, ['worktree', 'show', '--worktree', `path:${path}`])).ok) {
    return (await orcaJson($, ['worktree', 'rm', '--worktree', `path:${path}`, '--run-hooks'])).ok
  }
  return (await git($, main, ['worktree', 'remove', path])).ok
}
