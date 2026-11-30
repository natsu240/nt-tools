import type { EngineInterface } from 'claude-code'
import { atCommandHead, GH_SUB, GIT_SUB, postTargets, SP } from '../shell/command'
import { commandWithBodyFiles, isGhBodyPostCommand, isGhPrPostCommand } from '../shell/patterns'
import { mergePromiseRefusal, myLogin, prAuthor } from '../shell/pr-author'
import { privateLinks, sectionsNeedingSubheadings, SUBHEADING_THRESHOLD } from '../shell/pr-body'
import { gh, git } from '../shell/process'
import { askedQuestions, normalizeForMatch } from '../shell/records'
import { currentBranch, localConfig, originOwnerRepo } from '../shell/repo'
import type { BashCall } from './git-rules'

const PR_CREATE = atCommandHead(`${GH_SUB}pr${SP}+create(${SP}|$)`)
const SELF_APPROVE = new RegExp(`${GH_SUB}pr${SP}+review([ \\t][^;&|\\n]*)?[ \\t](--approve|-a)([ \\t]|$)`, 'm')

/** pr skill が下書きを提示するときの AskUserQuestion の質問文に必ず入れる語。 */
export const DRAFT_APPROVAL_MARKER = 'PR 本文の下書き'

/** 本体の claude.local.json の pr.confirmBody が true のリポジトリで、reviewer 付きの gh pr create を本文の下書きの承認を取らずに打つなら拒否文を返す。作成した瞬間に通知が飛び、後から直しても直す前の文章が届いたままになる。 */
export async function reviewerDraftDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (!PR_CREATE.test(call.stripped) || !/(^|[ \t])(--reviewer([ \t]|=)|-r[ \t])/m.test(call.stripped)) return undefined
  if ((await localConfig($, call.cwd)).pr?.confirmBody !== true) return undefined
  const marker = normalizeForMatch(DRAFT_APPROVAL_MARKER)
  if ((await askedQuestions($)).some(r => r.questions.some(q => normalizeForMatch(q).includes(marker)))) return undefined
  return `🚫 reviewer 付きの gh pr create を、本文の下書きの承認を取らずに実行しようとしています。作成した瞬間にレビュー依頼の通知が飛び、あとから本文を直しても直す前の文章が相手に届いたままになります。
gh pr create へ渡す本文の全文を会話の出力に出し、そのうえで AskUserQuestion の質問文に「${DRAFT_APPROVAL_MARKER}」を含めて承認を取ってから実行し直してください。縮めた要約を提示して済ませないでください。
先に本文を固めたくない場合は、--reviewer を外して作成し、本文を確定してから gh pr edit --add-reviewer でレビュアーを追加してください。gh pr edit も /pr の起動1回分を使うので、追加の前に Skill ツールで nt-developer:pr を起動し直してください。`
}

/** pr-comment の banned-phrases.tsv（1列目が正規表現、2列目が直し方）。 */
async function bannedPhrases($: EngineInterface): Promise<{ pattern: RegExp; fix: string }[]> {
  const text = await $.fs.read(`${$.plugin.root}/skills/pr-comment/banned-phrases.tsv`).catch(() => '')
  return text
    .split('\n')
    .map(line => line.split('\t'))
    .filter(([pattern]) => pattern !== undefined && pattern !== '')
    .map(([pattern = '', fix = '']) => ({ pattern: new RegExp(pattern, 'm'), fix }))
}

/** PR へのレビュー・コメントの本文に、pr-comment で使わない表現があれば拒否文を返す。 */
export async function bannedWordsDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (!isGhPrPostCommand(call.command)) return undefined
  const haystack = await commandWithBodyFiles($, call.command, call.cwd)
  const hits = (await bannedPhrases($)).flatMap(({ pattern, fix }) => {
    const m = pattern.exec(haystack)
    return m ? [`  - ${m[0]}: ${fix}`] : []
  })
  if (hits.length === 0) return undefined
  return `🚫 投稿しようとしている本文に pr-comment で使わない表現が入っています。直してから投稿してください:\n${hits.join('\n')}`
}

/** 自分の PR への --approve と、push していないコミットがあるのに「修正しました」と書いた投稿なら拒否文を返す。 */
export async function reviewPreconditionDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (!isGhPrPostCommand(call.command)) return undefined
  const { stripped, cwd } = call
  const targets = postTargets(call.command, stripped)
  if (SELF_APPROVE.test(stripped)) {
    const me = await myLogin($, cwd)
    for (const target of targets) {
      const author = await prAuthor($, cwd, target)
      if (author !== '' && author === me) {
        return '🚫 自分の PR は承認できない（GitHub の仕様）。--approve を --comment に変えて投稿しろ。マージの判断はこの投稿に含めるな。'
      }
    }
  }
  if (!/(修正|反映)(しました|いたしました)/.test(await commandWithBodyFiles($, call.command, cwd))) return undefined
  const current = await currentBranch($, cwd)
  const first = targets[0] ?? {}
  const head =
    first.pr === undefined
      ? current
      : (await gh($, cwd, ['pr', 'view', String(first.pr), ...(first.repo === undefined ? [] : ['-R', first.repo]), '--json', 'headRefName', '--jq', '.headRefName'], 30_000)).stdout.trim()
  if (current === undefined || head !== current) return undefined
  const ahead = Number((await git($, cwd, ['rev-list', '--count', '@{u}..HEAD'])).stdout.trim() || '0')
  if (ahead === 0) return undefined
  return `🚫 本文に「修正しました」「反映しました」があるが、push していないコミットが ${ahead} 件ある。push してリモートで確認できる状態にしてから投稿しろ。`
}

// 相手に任せる・尋ねる文（「進めていただけますか」「進めてほしい」「マージしますか」等）は当てない。
const MERGE_PROMISE = /マージ(まで|を)?(進め(?!て(いただ|くださ|下さ|もらえ|ほし|よ))|させていただ|いたし(?!ますか)|します(?!か))/

/**
 * PR へのレビュー・コメントの本文で自分がマージすると書いたのに、投稿先の PR が自分・オフショア・dependabot のどれの作成でもないか、オフショアの PR で自分以外の社内メンバーが全員 Approve していなければ拒否文を返す。
 *
 * 1回の Bash に投稿が複数あると本文と投稿先を対応付けられないので、投稿先を全部調べる。
 */
export async function mergePromiseDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (!isGhPrPostCommand(call.command)) return undefined
  const promise = MERGE_PROMISE.exec(await commandWithBodyFiles($, call.command, call.cwd))
  if (promise === null) return undefined
  const targets = postTargets(call.command, call.stripped)
  for (const target of targets.length === 0 ? [{}] : targets) {
    const refused = await mergePromiseRefusal($, call.cwd, target)
    if (refused === undefined) continue
    const why = refused.kind === 'author' ? 'この PR はマージしない' : '自分は最後の Approve ではない'
    return `🚫 本文に「${promise[0]}」とこちらでマージする旨を書いているが、${refused.reason}。${why}ので、マージする旨の文を消してから投稿しろ。`
  }
  return undefined
}

const CROSS_REPO_TARGET = new RegExp(`\\b${GH_SUB}(pr|issue)${SP}+(create|edit|comment)\\b`)
const FILE_ANCHOR = /\.(md|sh|py|php|rb|go|txt|json|ya?ml|toml|lock|html|css|scss|vue|tsx)#[0-9]+$/

/**
 * PR・Issue の本文に他リポジトリへの参照（`owner/repo#N`・GitHub の URL）があれば拒否文を返す。
 *
 * 相手リポジトリの timeline に cross-reference event が残り、本文を後から直しても消えない（GitHub の仕様。API でも削除不可）。
 */
export async function crossRepoMentionDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (!CROSS_REPO_TARGET.test(call.command)) return undefined
  const haystack = await commandWithBodyFiles($, call.command, call.cwd)
  const self = (await originOwnerRepo($, call.cwd))?.toLowerCase()
  const notSelf = (s: string) => self === undefined || !s.toLowerCase().includes(self)
  const slugs = [...haystack.matchAll(/(?:^|[^/A-Za-z0-9._-])([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+#[0-9]+)/gm)]
    .map(m => m[1] ?? '')
    .filter(s => !FILE_ANCHOR.test(s) && notSelf(s))
    .slice(0, 3)
  const urls = [...haystack.matchAll(/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/(?:pull|issues)\/[0-9]+/g)]
    .map(m => m[0])
    .filter(notSelf)
    .slice(0, 3)
  if (slugs.length === 0 && urls.length === 0) return undefined
  return `🚫 gh pr / gh issue の create / edit / comment の引数に「他リポジトリへの番号参照」または「GitHub PR/issue URL」が含まれています。

検出パターン:
${slugs.join('\n')}
${urls.join('\n')}

これらを本文に書くと相手リポジトリの timeline に永続的な cross-reference event が残り、
本文を後で編集しても event は消えません（GitHub の仕様。API でも削除不可）。

書き方:
  ❌ owner/repo#N
  ❌ https://github.com/owner/repo/pull/N
  ✅ 同リポジトリ内なら #N のみ
  ✅ 他リポジトリの番号に触れる必要があるなら # を外して「PR 番号 N」「issue 番号 N」のように数字単独で書く`
}

const PR_BODY_WRITE = atCommandHead(`${GH_SUB}pr${SP}+(create|edit)(${SP}|$)`)

/** PR・Issue の本文・コメント・レビューに、読む人が開けない私的な資料のリンクがあれば拒否文を返す。 */
export async function privateLinkDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (!isGhBodyPostCommand(call.stripped)) return undefined

  const links = privateLinks(await commandWithBodyFiles($, call.command, call.cwd))
  if (links.length === 0) return undefined

  return `🚫 投稿しようとしている本文に、チャットツール の DM・Gmail・Google Chat のリンクがある。私的な資料は判断に使ってよいが、根拠として書くな。リンクを消し、決着した内容を公開の資料・コード・PR を根拠にして文章で書け: ${links.join(' ')}`
}

/** gh pr create / edit の本文に、小見出しの要る節があれば拒否文を返す。 */
export async function prBodyRuleDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (!PR_BODY_WRITE.test(call.stripped)) return undefined

  const sections = sectionsNeedingSubheadings(await commandWithBodyFiles($, call.command, call.cwd))
  if (sections.length === 0) return undefined

  const list = sections.map(s => `${s.heading}（${s.bullets} 項目）`).join('、')

  return [
    '🚫 PR 本文が nt-developer:pr の references/body.md の規則に反している。直してから実行し直せ。',
    `- 箇条書きが ${SUBHEADING_THRESHOLD} 項目以上の節は、論点ごとに \`### <論点の名前>\` の小見出しで分けろ: ${list}`,
    'ほかの節も、論点が2つ以上混ざっていれば小見出しで分けろ。下書きの承認を取った後なら、直した全文を出して承認を取り直せ。',
  ].join('\n')
}

const COMMIT = atCommandHead(`${GIT_SUB}commit(${SP}|$)`)

/** git commit の本文に Co-Authored-By があれば拒否文を返す。 */
export async function coauthorDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (!COMMIT.test(call.stripped)) return undefined
  if (!/Co-?Authored-?By/i.test(await commandWithBodyFiles($, call.command, call.cwd))) return undefined
  return [
    '🚫 git commit に Co-Authored-By が含まれている。社内規約で禁止。',
    '   Co-Authored-By 行を外して再実行してください。',
  ].join('\n')
}
