import type { EngineInterface, Register } from 'claude-code'
import { denied } from '../otel/denials'
import { failedGuard } from '../shell/guard'
import { git, run } from '../shell/process'
import { calledFullSearch, EXPLORER, explorerBashDenial, formatSearch, FULL_SEARCH, notFoundBlock, notFoundClaim, patternDenial } from './rules'

type SearchInput = { pattern?: string; repo?: string }

export async function startExplorerTools($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: FULL_SEARCH.split('__').at(-1) ?? FULL_SEARCH,
    description:
      'git リポジトリの追跡・未追跡の全ファイル（.gitignore の対象は除く）の中身とパスを、大文字小文字を区別せず正規表現で探し、探した範囲・件数・ヒット行を返す。「無い」と書く前に呼べ。',
    inputSchema: {
      type: 'object',
      required: ['pattern'],
      properties: {
        pattern: { type: 'string', description: '拡張正規表現（ERE）。\\d・\\s・\\w は使えないので [0-9]・[[:space:]] 等で書け。名前の一部など、命名規則で絞らない形で渡せ' },
        repo: { type: 'string', description: '探すリポジトリの中の絶対パス。省くと作業ディレクトリ' },
      },
    },
  })
}

async function fullSearch($: EngineInterface, input: SearchInput): Promise<{ result: string } | { deny: string }> {
  const pattern = input.pattern ?? ''
  const invalid = patternDenial(pattern)
  if (invalid !== undefined) return { deny: invalid }
  const dir = input.repo ?? (await $.session.cwd())
  const top = await git($, dir, ['rev-parse', '--show-toplevel'])
  if (!top.ok) return { deny: `${dir} は git リポジトリの外なので全件検索できない。repo に git リポジトリの中のパスを渡すか、Grep で探して「この条件では見つからない」と書け。` }
  const root = top.stdout.trim()
  const listed = await git($, root, ['ls-files', '--cached', '--others', '--exclude-standard'])
  if (!listed.ok) return { deny: `git ls-files が失敗した: ${listed.stderr.trim()}` }
  const files = [...new Set(listed.stdout.split('\n').filter(f => f !== ''))]
  // パスも中身と同じ ERE で照合する（grep の終了コードは 0 がヒット、1 がヒット無し、2 以上が失敗）。
  const paths = await run($, ['grep', '-i', '-E', '-e', pattern], { stdin: files.join('\n') })
  if (paths.exitCode > 1 || paths.exitCode < 0) return { deny: `pattern を拡張正規表現として読めない: ${paths.stderr.trim()}` }
  const grep = await git($, root, ['grep', '-n', '-I', '-i', '-E', '--untracked', '-e', pattern])
  if (!grep.ok && grep.exitCode !== 1) return { deny: `git grep が失敗した: ${grep.stderr.trim()}` }
  const pathHits = paths.stdout.split('\n').filter(f => f !== '')
  return { result: formatSearch(root, pattern, files.length, pathHits, grep.ok ? grep.stdout : '') }
}

async function isExplorer($: EngineInterface, agentId: string): Promise<boolean> {
  return (await $.agent.list()).some(a => a.id === agentId && a.type === EXPLORER)
}

export const register: Register = on => {
  on('tool.call', { tool: FULL_SEARCH }, async ($, e) => fullSearch($, e as unknown as SearchInput))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (e.agentId === undefined || !(await isExplorer($, e.agentId))) return next(e)
    const reason = explorerBashDenial(e.command)
    return reason === undefined ? next(e) : denied($, e, 'explorer', reason)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('Bash', next.error) }))

  on('classic.SubagentStop', { agent_type: EXPLORER }, async ($, e, next) => {
    const result = await next(e)
    if (e.stop_hook_active) return result
    const claim = notFoundClaim(e.last_assistant_message ?? '')
    if (claim === undefined) return result
    const transcript = await $.fs.read(e.agent_transcript_path).catch(() => '')
    if (typeof transcript === 'string' && calledFullSearch(transcript)) return result
    return { ...result, block: notFoundBlock(claim) }
  })
}
