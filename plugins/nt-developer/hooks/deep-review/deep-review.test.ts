import { describe, expect, mock, test } from 'claude-code/testing'
import { cancelledAgents, cancelledStep, isReadOnlySpecTool, ReviewCancelled, waitFor } from './agents'
import { awaitPost, CLAIM_TTL_MS, cleanupAfterTurn, latestTime, namesOthers, notePostCommand, requestedDirectly, postsTo, SKIPPED_POST_NOTICE, describeWorktree, loginList, notificationText, ownsClaim, pickPr, releaseClaim, removeWorktreeLater, runAuto, settleWorktree, watchClaim, type RequestedPr } from './auto'
import { askAboutCarriedOver, askAuthors, blocksApproval, CARRIED_OVER_REASON, classify, deferDetails, MACRO_ENGINE, sortFindings, fingerprint, isBotLogin, isDocsOrLockOnly, mergeByFingerprint, parseReviewerOutput, parseVerifierOutput, postKind, type ClassifiedFinding, type Finding, type RawFinding } from './findings'
import { collectHistory, historyKeywords, relatedPrNumbers } from './history'
import { collectOpenPrs, overlappingPrs, type OpenPr } from './open-prs'
import { changedFilesOf, librariesInDiff, personalRulePaths, prepare, SKIPPED_SPEC_WARNING, type Prepared } from './prepare'
import { appendRun, applyDecisions, markPostSkipped, previousFingerprints, previousOpenFindings, RESURFACED_REASON, resurfaceDeferred, type ReviewRecord, type RunRecord } from './record'
import { decideResultText, decisionOf, deliveryText, parseCommandArgs } from './register'
import { autoReviewRules, legacySourceText, loadAutoReviewRules, loadRepoConfig, specSourcesText } from './repo-config'
import { CONFIRM_ASKING_SECTION, CONFIRM_BLOCKING_SECTION, DEFERRED_SECTION, renderGuide, renderReport } from './report'
import { anchorExistedAt, anchorOf, applyRuntime, designReviewer, designSection, INCREMENTAL_SECTION, parseAgentFile, reviewerRequest, specSections, touchedByDiff } from './run'
import { APP_STOP_WARNING, builtImages, appToStop, composeUrls, downArgs, downCommand, envFileFor, imagesToRemove, isLocalAppUrl, runsSomething, settleBrowserChecks, settleRequestChecks, sharedImages, startApp, stopApp, type RuntimeCheck } from './runtime'
import { hasOwnProject } from '../shell/compose'

const base: RawFinding = { file: 'app/A.php', line: 10, category: 'bug', trigger: 'app/A.php:10', depends_on_intent: false, description: '空のときに落ちる', evidence: 'A.php:10', impact: '画面を開いた利用者が毎回エラーを見る' }

function finding(id: string, over: Partial<Finding> = {}): Finding {
  return { ...base, id, engines: ['claude'], ...over }
}

describe('振り分け', () => {
  test('security の指摘は検証役が却下しても「ユーザーに聞く」に残る', async () => {
    const [f] = classify([finding('a', { category: 'security' })], [{ id: 'a', decision: 'reject', reason: '誤り' }], false)
    expect(f?.decision).toBe('ask')
  })

  test('前提・設計の指摘は検証役が却下しても「ユーザーに聞く」に残る', async () => {
    const [f] = classify([finding('a', { category: 'design' })], [{ id: 'a', decision: 'reject', reason: 'PR の範囲外' }], false)
    expect(f?.decision).toBe('ask')
  })

  test('前提・設計の指摘は検証役が採用にしても「ユーザーに聞く」に回る', async () => {
    const [f] = classify([finding('a', { category: 'design' })], [{ id: 'a', decision: 'adopt', reason: '' }], false)
    expect(f?.decision).toBe('ask')
  })

  test('検証役が分類を前提・設計に変えた指摘は、その分類で「ユーザーに聞く」に回る', async () => {
    const [f] = classify([finding('a')], [{ id: 'a', decision: 'ask', reason: '目的がぶつかる', category: 'design' }], false)
    expect([f?.category, f?.decision]).toEqual(['design', 'ask'])
  })

  test('security と前提・設計以外の却下はそのまま却下になる', async () => {
    const [f] = classify([finding('a')], [{ id: 'a', decision: 'reject', reason: '誤り' }], false)
    expect(f?.decision).toBe('reject')
  })

  test('検証役の判定が無い指摘は「ユーザーに聞く」に回る', async () => {
    const [f] = classify([finding('a')], [], false)
    expect(f?.decision).toBe('ask')
  })

  test('軽いレビューでは採用の判定があっても全件「ユーザーに聞く」になる', async () => {
    const [f] = classify([finding('a')], [{ id: 'a', decision: 'adopt', reason: '' }], true)
    expect(f?.decision).toBe('ask')
  })

  test('approve を止めないのは検証役が止めないと判定した確認だけで、直させる指摘・判定の無い確認は止める', async () => {
    const verdicts = [
      { id: 'q', decision: 'confirm' as const, reason: '', blocks_approval: false },
      { id: 'a', decision: 'adopt' as const, reason: '', blocks_approval: false },
      { id: 'm', decision: 'ask' as const, reason: '', blocks_approval: false },
      { id: 'd', decision: 'ask' as const, reason: '', blocks_approval: false },
      { id: 'n', decision: 'confirm' as const, reason: '' },
    ]
    const findings = [finding('q'), finding('a'), finding('m', { category: 'design', engines: [MACRO_ENGINE] }), finding('d', { category: 'design' }), finding('n'), finding('x')]
    expect(classify(findings, verdicts, false).map(blocksApproval)).toEqual([false, true, false, false, true, true])
  })

  test('前提・設計の担当でない前提・設計の指摘は、検証役が confirm で返しても approve を止めない判定が残る', async () => {
    const [f] = askAuthors(classify([finding('d', { category: 'design' })], [{ id: 'd', decision: 'confirm', reason: '', blocks_approval: false }], false))
    expect([f?.decision, f && blocksApproval(f)]).toEqual(['confirm', false])
  })

  test('持ち込んでいない問題・手で組み立てるリクエスト・範囲外の前提の確認だけなら、動かして再現しても自動レビューは approve に確認を添える', async () => {
    const verdicts = ['a', 'b', 'c'].map(id => ({ id, decision: 'confirm' as const, reason: '', blocks_approval: false }))
    const findings = [finding('a', { category: 'security' }), finding('b'), finding('c', { category: 'design' })]
    const reproduced = (id: string): RuntimeCheck => ({ id, result: 'reproduced', procedure: '', observation: '' })
    const classified = askAuthors(classify(findings, verdicts, false)).map(f => applyRuntime(f, reproduced(f.id)))
    expect(classified.map(f => f.decision)).toEqual(['confirm', 'confirm', 'confirm'])
    expect(postKind(deferDetails(classified))).toBe('approve-asking')
  })

  test('動かして再現した確認は、approve を止めるものだけ直させる指摘に上げる', async () => {
    const check: RuntimeCheck = { id: 'a', result: 'reproduced', procedure: '', observation: '' }
    expect(applyRuntime({ ...finding('a'), decision: 'confirm', reason: 'r' }, check).decision).toBe('adopt')
    expect(applyRuntime({ ...finding('a'), decision: 'confirm', reason: 'r', blocks_approval: false }, check).decision).toBe('confirm')
  })

  test('approve を止めないという検証役の判定は、自動レビューで「作者に確認」に回しても残る', async () => {
    const [f] = askAuthors(classify([finding('q')], [{ id: 'q', decision: 'ask', reason: '', blocks_approval: false }], false))
    expect([f?.decision, f && blocksApproval(f)]).toEqual(['confirm', false])
  })

  test('前提・設計の指摘が出た回は、後回しにした細部が approve して聞く確認でも投稿種別を --request-changes にする', async () => {
    const macro = { ...finding('m', { category: 'design', engines: [MACRO_ENGINE] }), decision: 'confirm' as const, reason: '' }
    const detail = { ...finding('d'), decision: 'confirm' as const, reason: '', blocks_approval: false }
    expect(postKind(deferDetails<ClassifiedFinding>([macro, detail]))).toBe('request-changes')
    expect(postKind([detail, { ...finding('r'), decision: 'reject' as const, reason: '' }])).toBe('approve-asking')
  })

  test('自動レビューの回は「ユーザーに聞く」だけを「作者に確認」に回し、ほかの判定は変えない', async () => {
    const classified = classify([finding('a'), finding('b'), finding('c')], [{ id: 'b', decision: 'adopt', reason: '' }, { id: 'c', decision: 'reject', reason: '' }], false)
    expect(askAuthors(classified).map(f => f.decision)).toEqual(['confirm', 'adopt', 'reject'])
  })

  test('前回からあった行への指摘は、採用・聞く・作者に確認のどれでも「ユーザーに聞く」になり、作者に選ばせる一文が付く', async () => {
    const classified = [finding('a'), finding('b'), finding('c')].map((f, i) => ({ ...f, decision: (['adopt', 'ask', 'confirm'] as const)[i]!, reason: '根拠' }))
    const result = askAboutCarriedOver(classified, new Set(['a', 'b', 'c']))
    expect(result.map(f => f.decision)).toEqual(['ask', 'ask', 'ask'])
    expect(result.map(f => f.reason)).toEqual(Array(3).fill(`根拠／${CARRIED_OVER_REASON}`))
  })

  test('前回からあった行への指摘でも、却下は却下のまま残る', async () => {
    const [f] = askAboutCarriedOver([{ ...finding('a'), decision: 'reject' as const, reason: '誤り' }], new Set(['a']))
    expect([f?.decision, f?.reason]).toEqual(['reject', '誤り'])
  })

  test('前回からあった行でない指摘は判定も理由も変わらない', async () => {
    const [f] = askAboutCarriedOver([{ ...finding('a'), decision: 'adopt' as const, reason: '根拠' }], new Set(['b']))
    expect([f?.decision, f?.reason]).toEqual(['adopt', '根拠'])
  })

  test('自動レビューでは、前回からあった行への指摘が askAuthors の後に「作者に確認」になる', async () => {
    const [f] = askAuthors(askAboutCarriedOver([{ ...finding('a'), decision: 'adopt' as const, reason: '根拠' }], new Set(['a'])))
    expect(f?.decision).toBe('confirm')
  })

  test('起点行の場所は trigger の場所を優先し、無ければ file と line を使う', async () => {
    expect(anchorOf({ ...base, trigger: './app/B.php:L20 で呼ぶ' })).toEqual({ file: 'app/B.php', line: 20 })
    expect(anchorOf({ ...base, trigger: '' })).toEqual({ file: 'app/A.php', line: 10 })
    expect(anchorOf({ ...base, trigger: '', line: 0 })).toBeUndefined()
  })

  test('前回からの差分で変わった行と、行を消した位置の直前・直後の行は差分に触れた行になる', async () => {
    const diff = '@@ -3,2 +3,3 @@\n-a\n+b\n@@ -10,2 +11,0 @@\n-c\n'
    expect([2, 3, 5, 6, 10, 11, 12, 13].map(line => touchedByDiff(diff, line))).toEqual([false, true, true, false, false, true, true, false])
    expect(touchedByDiff('@@ -7 +7 @@\n-a\n+b\n', 7)).toBe(true)
  })

  test('起点行が前回からあったかは、差分に触れず、書いたコミットが前回のコミットの祖先のときだけ真になる', async () => {
    const reply = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: '' })
    const engine = (o: { diff?: string; blame?: ReturnType<typeof reply>; ancestor?: boolean }) =>
      ({
        process: {
          run: async (argv: string[]) => {
            const command = argv[3]
            if (command === 'diff') return reply(o.diff ?? '')
            if (command === 'blame') return o.blame ?? reply('abc123 10 10 1\nauthor x\n')
            if (command === 'merge-base') return reply('', o.ancestor === false ? 1 : 0)
            return reply('', 1)
          },
        },
      }) as never
    const f = { ...base, trigger: 'app/A.php:10' }
    expect(await anchorExistedAt(engine({}), '/wt', 'last', f)).toBe(true)
    expect(await anchorExistedAt(engine({ diff: '@@ -11,1 +10,0 @@\n-x\n' }), '/wt', 'last', f)).toBe(false)
    expect(await anchorExistedAt(engine({ blame: reply('', 128) }), '/wt', 'last', f)).toBe(false)
    expect(await anchorExistedAt(engine({ blame: reply('0000000000000000000000000000000000000000 10 10 1\n') }), '/wt', 'last', f)).toBe(false)
    expect(await anchorExistedAt(engine({ ancestor: false }), '/wt', 'last', f)).toBe(false)
  })
})

describe('指紋', () => {
  test('行番号がずれても起点行の文字列が同じなら同じ指紋になる', async () => {
    const a = await fingerprint({ ...base, line: 10 }, '  if ($x)   {')
    const b = await fingerprint({ ...base, line: 42 }, 'if ($x) {')
    expect(a).toBe(b)
  })

  test('category が違えば別の指紋になる', async () => {
    const a = await fingerprint(base, 'if ($x) {')
    const b = await fingerprint({ ...base, category: 'spec' }, 'if ($x) {')
    expect(a === b).toBe(false)
  })

  test('同じ指紋は1件にまとめ、見つけたエンジンを集める', async () => {
    const merged = mergeByFingerprint([
      { finding: base, engine: 'claude', fingerprint: 'f'.repeat(64) },
      { finding: base, engine: 'verifier', fingerprint: 'f'.repeat(64) },
    ])
    expect(merged.length).toBe(1)
    expect(merged[0]?.engines).toEqual(['claude', 'verifier'])
  })
})

describe('答えの読み取り', () => {
  test('前置きとコードフェンスが付いていてもレビュアーの JSON を読める', async () => {
    const out = parseReviewerOutput('結果です\n```json\n{"findings": [{"file": "a.ts", "line": 1, "category": "spec", "description": "x", "impact": "y"}], "previous_status": []}\n```')
    expect(out?.findings[0]?.category).toBe('spec')
  })

  test('知らない category は other になる', async () => {
    const out = parseReviewerOutput('{"findings": [{"file": "a.ts", "line": 1, "category": "style", "description": "x", "impact": "y"}]}')
    expect(out?.findings[0]?.category).toBe('other')
  })

  test('困る人（impact）が空・無い指摘は捨てる', async () => {
    const out = parseReviewerOutput('{"findings": [{"file": "a.ts", "description": "x", "impact": " "}, {"file": "b.ts", "description": "x"}, {"file": "c.ts", "description": "x", "impact": "利用者が困る"}]}')
    expect(out?.findings.map(f => f.file)).toEqual(['c.ts'])
    const verified = parseVerifierOutput('{"verdicts": [], "new_findings": [{"file": "a.ts", "description": "x"}]}')
    expect(verified?.new_findings).toEqual([])
  })

  test('前回の指摘の取り下げを読み、直った指摘は取り下げにしない', async () => {
    const out = parseReviewerOutput('{"findings": [], "previous_status": [{"id": "a", "fixed": false, "withdrawn": true, "note": "反論に筋が通る"}, {"id": "b", "fixed": true, "withdrawn": true, "note": ""}]}')
    expect(out?.previous_status.map(p => [p.id, p.fixed, p.withdrawn])).toEqual([['a', false, true], ['b', true, false]])
  })

  test('findings が無い答えは読めないものとして扱う', async () => {
    expect(parseReviewerOutput('指摘はありません')).toBe(undefined)
  })

  test('検証役の「作者に確認」の判定をそのまま読む', async () => {
    const out = parseVerifierOutput('{"verdicts": [{"id": "a", "decision": "confirm", "reason": ""}], "new_findings": []}')
    expect(out?.verdicts[0]?.decision).toBe('confirm')
  })

  test('検証役の approve を止めない判定は false のときだけ読む', async () => {
    const out = parseVerifierOutput('{"verdicts": [{"id": "a", "decision": "confirm", "reason": "", "blocks_approval": false}, {"id": "b", "decision": "confirm", "reason": "", "blocks_approval": "no"}], "new_findings": []}')
    expect(out?.verdicts.map(v => v.blocks_approval)).toEqual([false, undefined])
  })

  test('検証役が足した指摘の approve を止めない判定も false のときだけ読む', async () => {
    const out = parseVerifierOutput('{"verdicts": [], "new_findings": [{"file": "a.ts", "description": "x", "impact": "y", "blocks_approval": false}, {"file": "b.ts", "description": "x", "impact": "y", "blocks_approval": true}]}')
    expect(out?.new_findings.map(f => f.blocks_approval)).toEqual([false, undefined])
  })

  test('検証役の判定の category は design のときだけ読む', async () => {
    const out = parseVerifierOutput('{"verdicts": [{"id": "a", "decision": "ask", "reason": "", "category": "design"}, {"id": "b", "decision": "ask", "reason": "", "category": "bug"}], "new_findings": []}')
    expect(out?.verdicts.map(v => v.category)).toEqual(['design', undefined])
  })

  test('検証役が分類を下げても、前提・設計と security の指摘は「ユーザーに聞く」に残る', async () => {
    const out = parseVerifierOutput('{"verdicts": [{"id": "a", "decision": "adopt", "reason": "", "category": "bug"}, {"id": "b", "decision": "reject", "reason": "", "category": "other"}], "new_findings": []}')
    const classified = classify([finding('a', { category: 'design' }), finding('b', { category: 'security' })], out?.verdicts ?? [], false)
    expect(classified.map(f => [f.category, f.decision])).toEqual([['design', 'ask'], ['security', 'ask']])
  })

  test('検証役の知らない判定は「ユーザーに聞く」として読む', async () => {
    const out = parseVerifierOutput('{"verdicts": [{"id": "a", "decision": "maybe", "reason": ""}], "new_findings": []}')
    expect(out?.verdicts[0]?.decision).toBe('ask')
  })

})

describe('軽いレビューの判定', () => {
  test('docs 配下・README・ロックファイルだけなら軽いレビューにする', async () => {
    expect(isDocsOrLockOnly(['docs/a.md', 'README.md', 'composer.lock', 'web/package-lock.json'])).toBe(true)
  })

  test('SKILL.md など docs 配下でない .md を含めば通常のレビューにする', async () => {
    expect(isDocsOrLockOnly(['docs/a.md', 'plugins/x/skills/y/SKILL.md'])).toBe(false)
  })

  test('gh が返す GitHub App の作者名を bot として扱う', async () => {
    expect(isBotLogin('app/dependabot')).toBe(true)
    expect(isBotLogin('natsu240')).toBe(false)
  })

  test('変更が無ければ軽いレビューにしない', async () => {
    expect(isDocsOrLockOnly([])).toBe(false)
  })
})

describe('準備', () => {
  test('差分から変更後のパスと削除したファイルを拾う', async () => {
    const diff = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', 'diff --git a/old.ts b/old.ts', '--- a/old.ts', '+++ /dev/null'].join('\n')
    expect(changedFilesOf(diff)).toEqual(['a.ts', 'old.ts'])
  })

  test('他人の変更には判断軸だけを渡し、書き方の個人ルールは自分の変更にだけ渡す', async () => {
    const o = { hasRulesSkill: false, hasCdk: true, changedFiles: ['a.tsx', '.github/workflows/ci.yml'] }
    expect(personalRulePaths('/p', { ...o, isOwnChange: false })).toEqual(['/p/references/quality-axes.md'])
    expect(personalRulePaths('/p', { ...o, isOwnChange: true })).toEqual([
      '/p/references/quality-axes.md',
      '/p/skills/code-style/SKILL.md',
      '/p/skills/code-style-baseline/SKILL.md',
      '/p/skills/code-style-frontend/SKILL.md',
      '/p/skills/code-style-cicd/SKILL.md',
      '/p/skills/code-style-cdk/SKILL.md',
    ])
  })

  test('差分で使うライブラリだけを版つきで拾う', async () => {
    const diff = ['+use Illuminate\\Support\\Str;', "+import { ref } from 'vue'", "+import x from '@scope/pkg/sub'", " import y from 'unused'"].join('\n')
    const libs = librariesInDiff(
      diff,
      { packages: [{ name: 'laravel/framework', version: 'v11.0.0', autoload: { 'psr-4': { 'Illuminate\\': '' } } }, { name: 'other/pkg', version: '1.0.0', autoload: { 'psr-4': { 'Other\\': '' } } }] },
      { packages: { 'node_modules/vue': { version: '3.5.0' }, 'node_modules/@scope/pkg': { version: '2.0.0' }, 'node_modules/unused': { version: '1.0.0' } } },
    )
    expect(libs).toEqual(['@scope/pkg 2.0.0（npm）', 'laravel/framework v11.0.0（composer）', 'vue 3.5.0（npm）'])
  })
})

describe('仕様の URL', () => {

  test('依頼文では取得済みの仕様に元の URL を添え、置き場所の一覧は検索が要る仕様と別の節にする', async () => {
    const parts = specSections([{ url: 'https://docs.google.com/spreadsheets/d/A', path: '/out/a.txt' }], [], '## 仕様書\n- QA')
    expect(parts).toEqual(['## 仕様（取得済み）\n\n- /out/a.txt（https://docs.google.com/spreadsheets/d/A）', '## 仕様の置き場所と位置づけ（「仕様（取得済み）」に無い資料は MCP で探して読め。どれも位置づけに従って使え）\n\n## 仕様書\n- QA'])
  })

  test('取得した仕様が無くても置き場所の一覧は MCP で探す対象として渡す', async () => {
    const parts = specSections([], [], '## 仕様書\n- QA')
    expect(parts).toEqual(['## 仕様の置き場所と位置づけ（「仕様（取得済み）」に無い資料は MCP で探して読め。どれも位置づけに従って使え）\n\n## 仕様書\n- QA'])
  })
})

describe('レビュアーに渡す MCP ツール', () => {
  test('仕様の検索・取得に使う読み取りのツールは渡す', async () => {
    for (const tool of ['mcp__laravel-boost__database-query', 'mcp__laravel-boost__search-docs', 'mcp__awslabs_aws-iac-mcp-server__validate_cloudformation_template']) {
      expect(isReadOnlySpecTool(tool)).toBe(true)
    }
  })

  test('書き込み・送信のツールは渡さない', async () => {
    for (const tool of ['mcp__laravel-boost__tinker', 'mcp__laravel-boost__database-write']) {
      expect(isReadOnlySpecTool(tool)).toBe(false)
    }
  })

  test('仕様に関係しないサーバーのツールは渡さない', async () => {
    expect(isReadOnlySpecTool('mcp__plugin_nt-developer_sample-db__search_items')).toBe(false)
  })
})

describe('実行確認の跡', () => {
  const check = (over: Partial<RuntimeCheck> = {}): RuntimeCheck => ({ id: 'a', result: 'reproduced', procedure: '', observation: '', commands: [], ...over })
  const bash = (command: string) => ({ tool: 'Bash', input: { command } })

  test('ファイルを読んだだけのやり取りで reproduced と答えたら unverified に直す', async () => {
    const uses = [{ tool: 'Read', input: { file_path: '/r/A.vue' } }, bash('grep -rl PageTopLink /r/html | wc -l')]
    const [c] = settleRequestChecks([check({ commands: ['grep -rl PageTopLink /r/html | wc -l'] })], uses)
    expect(c?.result).toBe('unverified')
  })

  test('リクエストを実行し、その文字列を commands に写した判定はそのまま残す', async () => {
    const command = "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:30080/property"
    const [c] = settleRequestChecks([check({ result: 'not_reproduced', commands: [command] })], [bash(command)])
    expect(c?.result).toBe('not_reproduced')
  })

  test('やり取りに無いコマンドを commands に書いた判定は unverified に直す', async () => {
    const [c] = settleRequestChecks([check({ commands: ['docker compose exec web php artisan test'] })], [bash('ls /r')])
    expect(c?.result).toBe('unverified')
  })

  test('包むコマンドの中で読むだけのコマンドは、動かしたことにしない', async () => {
    for (const command of ['docker compose exec web cat html/resources/js/Editor.vue', 'bash -c "grep -r PageTopLink html"', 'docker compose --project-directory /r exec -T -w /var/www/html web grep -r x .', 'timeout 10 cat a.txt']) {
      expect(runsSomething(command)).toBe(false)
    }
  })

  test('包むコマンドの中で動かしたコマンドは、動かしたことにする', async () => {
    for (const command of ['docker compose exec web php artisan test --filter=EditorTest', 'ls routes | xargs -I {} curl -s http://127.0.0.1:30080/{}', 'docker compose run --rm web npm test', 'env APP_ENV=testing php artisan test']) {
      expect(runsSomething(command)).toBe(true)
    }
  })

  test('画面を開いていない画面担当の判定は unverified に直し、開いていれば残す', async () => {
    expect(settleBrowserChecks([check()], [bash('orca snapshot')])[0]?.result).toBe('unverified')
    expect(settleBrowserChecks([check()], [{ tool: 'mcp__nt-developer__browser_open', input: {} }])[0]?.result).toBe('reproduced')
  })
})

describe('アプリの状態', () => {
  test('.env の見本から置くべき .env を決め、見本でないファイルは外す', async () => {
    expect(envFileFor('html/.env.example')).toBe('html/.env')
    expect(envFileFor('.env.testing.example')).toBe('.env.testing')
    expect(envFileFor('html/env.php')).toBe(undefined)
  })

  test('アプリを消すときだけ、down にボリューム・孤立したコンテナを消す指定を付け、--rmi は付けない', async () => {
    expect(downArgs('/r', false)).toEqual(['docker', 'compose', '--project-directory', '/r', 'down'])
    expect(downArgs('/r', true)).toEqual(['docker', 'compose', '--project-directory', '/r', 'down', '--volumes', '--remove-orphans'])
  })

  test('レビューの最後に止めるのは自動レビューが PR 側で立ち上げたアプリだけで、手動レビュー・起動前から動いていたアプリは止めない', async () => {
    expect(appToStop(true, true, '/pr')).toBe('/pr')
    expect(appToStop(false, true, '/pr')).toBeUndefined()
    expect(appToStop(true, false, '/pr')).toBeUndefined()
  })

  test('compose のプロジェクト名が本体と同じか取れないときは、ボリュームを本体と共有しているとみなす', async () => {
    expect(hasOwnProject({ name: 'app-pr' }, { name: 'app' })).toBe(true)
    expect(hasOwnProject({ name: 'app' }, { name: 'app' })).toBe(false)
    expect(hasOwnProject(undefined, { name: 'app' })).toBe(false)
    expect(hasOwnProject({ name: 'app-pr' }, undefined)).toBe(false)
  })

  const main = { name: 'app', services: { web: { image: 'app-web:local', build: {} }, db: { image: 'mysql:8' } } }

  test('ビルドするイメージは image の名前か、無ければ <プロジェクト名>-<サービス名> にし、ビルドしないサービスは外す', async () => {
    expect(builtImages({ name: 'pr', services: { web: { image: 'app-web:pr', build: {} }, worker: { build: {} }, db: { image: 'mysql:8' } } })).toEqual(['app-web:pr', 'pr-worker'])
  })

  test('後始末で消すイメージから本体の compose が使う名前を除き、どちらかの設定が読めなければ消さない', async () => {
    const pr = { name: 'pr', services: { web: { image: 'app-web:local', build: {} }, nginx: { image: 'app-nginx:pr', build: {} }, worker: { build: {} }, db: { image: 'mysql:8' } } }
    expect(imagesToRemove(pr, main)).toEqual(['app-nginx:pr', 'pr-worker'])
    expect(imagesToRemove(undefined, main)).toEqual([])
    expect(imagesToRemove(pr, undefined)).toEqual([])
  })

  test('本体と同じ名前のイメージをビルドするときだけ重なりとして返す', async () => {
    expect(sharedImages({ name: 'pr', services: { web: { image: 'app-web:local', build: {} }, db: { image: 'mysql:8' } } }, main)).toEqual(['app-web:local'])
    expect(sharedImages({ name: 'pr', services: { web: { image: 'app-web:pr', build: {} } } }, main)).toEqual([])
  })

  function appEngine(options: { setup: string; separates: boolean; setupFails?: boolean; mainBroken?: boolean }) {
    const runs: { argv: string[]; options?: { cwd?: string; env?: Record<string, string> } }[] = []
    let setUp = false
    const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' })
    const engine = {
      process: {
        run: async (argv: string[], runOptions?: { cwd?: string; env?: Record<string, string> }) => {
          runs.push({ argv, options: runOptions })
          const joined = argv.join(' ')
          if (joined.endsWith('config --services')) return ok('web')
          if (joined.includes(' ps ')) return ok('')
          if (joined.endsWith('config --format json')) {
            if (argv[3] === '/main' && options.mainBroken) return { exitCode: 1, stdout: '', stderr: '壊れている' }
            const tag = argv[3] === '/pr' && setUp && options.separates ? 'pr' : 'local'
            return ok(JSON.stringify(argv[3] === '/main' ? main : { name: 'pr', services: { web: { image: `app-web:${tag}`, build: {} } } }))
          }
          if (argv[0] === 'orca') return ok(JSON.stringify({ result: { repo: { hookSettings: { scripts: { setup: options.setup } } } } }))
          if (argv[0] === 'bash') {
            setUp = true
            return options.setupFails ? { exitCode: 1, stdout: '', stderr: 'だめ' } : ok()
          }
          return ok()
        },
      },
    } as never
    return { engine, ups: () => runs.filter(r => r.argv.includes('up')).length, setups: () => runs.filter(r => r.argv[0] === 'bash') }
  }

  test('自動レビューで本体と同じ名前のイメージをビルドするなら準備の処理を走らせてから起動する', async () => {
    const world = appEngine({ setup: 'bash setup.sh', separates: true })
    const app = await startApp(world.engine, '/pr', 'rules', '/main')
    expect(app.enabled).toBe(true)
    const [setup] = world.setups()
    expect(world.setups()).toHaveLength(1)
    expect(setup?.argv).toEqual(['bash', '-c', 'bash setup.sh'])
    expect(setup?.options?.cwd).toBe('/pr')
    expect(setup?.options?.env).toEqual({ ORCA_ROOT_PATH: '/main', ORCA_WORKTREE_PATH: '/pr', ORCA_WORKSPACE_NAME: 'pr' })
    expect(world.ups()).toBe(1)
  })

  test('準備の処理の後も重なる・準備の処理が無い・失敗した・本体の設定が読めないなら起動しない', async () => {
    for (const options of [
      { setup: 'bash setup.sh', separates: false },
      { setup: '', separates: true },
      { setup: 'bash setup.sh', separates: true, setupFails: true },
      { setup: 'bash setup.sh', separates: true, mainBroken: true },
    ]) {
      const world = appEngine(options)
      const app = await startApp(world.engine, '/pr', 'rules', '/main')
      expect(app.enabled).toBe(false)
      expect(world.ups()).toBe(0)
    }
  })

  test('本体を渡さない起動は準備の処理を走らせない', async () => {
    const world = appEngine({ setup: 'bash setup.sh', separates: true })
    expect((await startApp(world.engine, '/pr', 'rules')).enabled).toBe(true)
    expect(world.setups()).toEqual([])
  })

  test('止めたあと、渡したイメージのうち手元にあるものだけを消す', async () => {
    const runs: string[][] = []
    const engine = {
      process: {
        run: async (argv: string[]) => {
          runs.push(argv)
          return { exitCode: argv[2] === 'inspect' && argv[3] === 'gone:1' ? 1 : 0, stdout: '', stderr: '' }
        },
      },
    } as never
    expect(await stopApp(engine, '/r', true, ['kept:1', 'gone:1'])).toBe(true)
    expect(runs.at(-1)).toEqual(['docker', 'image', 'rm', 'kept:1'])
  })

  test('手で実行する停止のコマンドは、空白を含むパスも1語になるよう引数ごとに引用符で囲み、イメージの削除をつなげる', async () => {
    expect(downCommand('/a b', false)).toBe(`'docker' 'compose' '--project-directory' '/a b' 'down'`)
    expect(downCommand('/r', true, ['x:1'])).toBe(`'docker' 'compose' '--project-directory' '/r' 'down' '--volumes' '--remove-orphans' && 'docker' 'image' 'rm' 'x:1'`)
  })

  test('compose の公開ポートを URL にし、公開していないポートは外す', async () => {
    const ps = [
      JSON.stringify({ Service: 'nginx', Publishers: [{ URL: '127.0.0.1', TargetPort: 443, PublishedPort: 30443 }, { URL: '', TargetPort: 9000, PublishedPort: 0 }] }),
      JSON.stringify({ Service: 'web', Publishers: [] }),
    ].join('\n')
    expect(composeUrls(ps)).toEqual({ services: ['nginx', 'web'], ports: [30443], urls: ['https://127.0.0.1:30443'] })
  })

  test('APP_URL は手元のホストか compose が公開したポートを指すときだけ確かめる', async () => {
    expect(isLocalAppUrl('https://ws.local-app.example.jp:30443', [30443])).toBe(true)
    expect(isLocalAppUrl('http://localhost/', [])).toBe(true)
    expect(isLocalAppUrl('https://app.example.jp', [30443])).toBe(false)
    expect(isLocalAppUrl('https://app.example.jp:8443', [30443])).toBe(false)
  })
})

describe('記録', () => {
  const run = (findings: RunRecord['findings'], previous_status: RunRecord['previous_status'] = []): RunRecord => ({
    started_at: '', target: '', mode: 'full', head: '', diff_from: '', is_own_change: true, unattended: false, aborted: '', warnings: [], stages: [], previous_status, findings,
  })
  const recorded = (id: string, over: Partial<RunRecord['findings'][number]> = {}) => ({ ...finding(id), decision: 'ask' as const, reason: '', fingerprint: id, ...over })

  test('直っていない指摘は、出た実行より後の実行が何回あっても追い続ける', async () => {
    const record: ReviewRecord = { repo: 'o/r', key: 'k', last_reviewed_commit: '', runs: [run([recorded('a')]), run([]), run([])] }
    expect(previousOpenFindings(record).map(f => f.id)).toEqual(['a'])
  })

  test('採否は、その指摘が出た一番新しい実行に書き込み、記録に無い id は返す', async () => {
    const record: ReviewRecord = { repo: 'o/r', key: 'k', last_reviewed_commit: '', runs: [run([recorded('a')]), run([recorded('b')])] }
    const result = applyDecisions(record, [{ id: 'a', decision: 'withdrawn' }, { id: 'z', decision: 'adopted' }])
    expect(result).toEqual({ updated: 1, missing: ['z'] })
    expect(record.runs[0]?.findings[0]?.user_decision).toBe('withdrawn')
  })

  test('採否と一緒に渡した理由を記録する', async () => {
    const record: ReviewRecord = { repo: 'o/r', key: 'k', last_reviewed_commit: '', runs: [run([recorded('a')])] }
    applyDecisions(record, [{ id: 'a', decision: 'adopted', reason: '計画のゴールに合う' }])
    expect(record.runs[0]?.findings[0]?.decision_reason).toBe('計画のゴールに合う')
  })

  test('後回しにした指摘は、次の回で直った・取り下げたと返らなければ印を外して今回の指摘に戻し、次の次の回で二重に戻さない', async () => {
    const deferredA = recorded('a', { deferred: true, reason: 'r' })
    const record: ReviewRecord = { repo: 'o/r', key: 'k', last_reviewed_commit: '', runs: [run([deferredA, recorded('b', { deferred: true })])] }
    const previous = previousOpenFindings(record)
    const statuses = [{ id: 'b', fixed: true, withdrawn: false, note: '' }]
    const back = resurfaceDeferred(previous, statuses)
    expect(back.map(f => [f.id, f.deferred, f.reason])).toEqual([['a', undefined, `r／${RESURFACED_REASON}`]])
    record.runs.push(run(back, statuses))
    expect(resurfaceDeferred(previousOpenFindings(record), [])).toEqual([])
  })

  test('再レビューで取り下げた指摘は追わない', async () => {
    const record: ReviewRecord = { repo: 'o/r', key: 'k', last_reviewed_commit: '', runs: [run([recorded('a'), recorded('b')]), run([], [{ id: 'a', fixed: false, withdrawn: true, note: '' }])] }
    expect(previousOpenFindings(record).map(f => f.id)).toEqual(['b'])
  })

  test('直ったと確かめた指摘・取り下げた指摘・却下した指摘は追わない', async () => {
    const record: ReviewRecord = {
      repo: 'o/r', key: 'k', last_reviewed_commit: '',
      runs: [run([recorded('a'), recorded('b', { user_decision: 'withdrawn' }), recorded('c', { decision: 'reject' })]), run([], [{ id: 'a', fixed: true, withdrawn: false, note: '' }])],
    }
    expect(previousOpenFindings(record)).toEqual([])
  })

  test('投稿を見送った回の指摘は前回の指摘に入れず、差分の起点をその回を足す前の起点に戻す', async () => {
    const record: ReviewRecord = {
      repo: 'o/r', key: 'k', last_reviewed_commit: 'h2',
      runs: [{ ...run([recorded('a')]), head: 'h1' }, { ...run([]), head: 'h1b' }, { ...run([]), head: 'h2', aborted: '中止' }, { ...run([recorded('b')]), head: 'h2', prior_reviewed_commit: 'h0' }],
    }
    expect(markPostSkipped(record, 'h2', '2026-11-17T08:02:22.000Z')).toBe(true)
    expect(record.runs[3]?.skipped_post_at).toBe('2026-11-17T08:02:22.000Z')
    expect(record.last_reviewed_commit).toBe('h0')
    expect(previousOpenFindings(record).map(f => f.id)).toEqual(['a'])
    expect([...previousFingerprints(record)]).toEqual(['a'])
    expect(markPostSkipped(record, 'h3', '2026-11-17T08:02:22.000Z')).toBe(false)
  })
})

describe('リポジトリ固有の設定', () => {
  test('specSources のオブジェクトを「仕様書」の見出しつきの文章にする', async () => {
    const text = specSourcesText({ documents: [{ name: 'QA', url: 'https://example.com/a', role: '受入条件' }] })
    expect(text).toBe('## 仕様書\n- QA\n  - URL: https://example.com/a\n  - 位置づけ: 受入条件')
  })

  test('legacySource のオブジェクトを移行元の説明にする', async () => {
    expect(legacySourceText({ path: '/src/old', structure: '構成' })).toBe('移行元は `/src/old` にある。参照専用なので書き込むな。\n\n構成')
  })

  test('画面操作の決まりには browser.login.form.fields の値を入れない', async () => {
    const local = { browser: { url: 'https://x', login: { form: { url: 'https://x/login', fields: { '#password': 'secret' }, submit: 'button' } } } }
    const fs = { exists: async (path: string) => path === '/main/claude.local.json', read: async () => JSON.stringify(local), list: async () => [] }
    const { browserRules } = await loadRepoConfig({ fs } as never, '/wt', '/main')
    expect(browserRules).toContain('https://x/login')
    expect(browserRules).not.toContain('secret')
    expect(browserRules).not.toContain('fields')
  })

  test('autoReview は本体の claude.local.json から読み、無い・形が違う値は規則なしにする', async () => {
    const local = { autoReview: { ignoreBases: ['^master$', 1], approveOnly: [{ head: '^staging$', base: '^develop$' }, { head: '^x$' }] } }
    const fs = { exists: async (path: string) => path === '/main/claude.local.json', read: async () => JSON.stringify(local) }
    expect(await loadAutoReviewRules({ fs } as never, '/main')).toEqual({ ignoreBases: ['^master$'], approveOnly: [{ head: '^staging$', base: '^develop$' }] })
    expect(await loadAutoReviewRules({ fs } as never, '/other')).toEqual({ ignoreBases: [], approveOnly: [] })
    expect(autoReviewRules('x')).toEqual({ ignoreBases: [], approveOnly: [] })
  })

})

describe('引数と報告', () => {
  test('/deep-review の引数から対象・比較元・無人実行を読む', async () => {
    expect(parseCommandArgs('123 --base develop --unattended')).toEqual({ target: '123', base_branch: 'develop', unattended: true })
  })

  test('/deep-review の引数から自動レビューの指定を読む', async () => {
    expect(parseCommandArgs('--auto --unattended')).toEqual({ auto: true, unattended: true })
  })

  test('/deep-review の引数から止める指定を読む', async () => {
    expect(parseCommandArgs('--stop')).toEqual({ stop: true })
  })

  test('会話に届ける本文は結果のあとに指示を続ける', async () => {
    expect(deliveryText({ text: '結果', guide: '指示', done: true })).toBe('結果\n\n---\n\n指示')
    expect(deliveryText({ text: '中止した', guide: '', done: false })).toBe('中止した')
  })

  test('画面の答えを採否にし、「その他」の自由記述は本文を残す', async () => {
    expect(decisionOf('a', '採用する')).toEqual({ id: 'a', decision: 'adopted' })
    expect(decisionOf('a', '取り下げる')).toEqual({ id: 'a', decision: 'withdrawn' })
    expect(decisionOf('a', 'テストだけ足して')).toEqual({ id: 'a', decision: 'other', answer: 'テストだけ足して' })
  })

  test('「その他」以外の未決には答えを載せない', async () => {
    expect(decideResultText('/p', 0, [], [{ id: 'a', decision: '' }]).endsWith('\n- a: 未決')).toBe(true)
  })

  test('採否の結果に「その他」で答えた本文を載せる', async () => {
    const text = decideResultText('/p', 1, [], [{ id: 'a', decision: 'adopted' }, { id: 'b', decision: 'other', answer: 'テストだけ足して' }])
    expect(text.includes('- a: 採用')).toBe(true)
    expect(text.includes('- b: 未決（ユーザーの答え: テストだけ足して）')).toBe(true)
  })

  test('他人の PR では「自動で採用」を PR コメントの材料として出す', async () => {
    const text = renderReport({
      target: '1', recordKey: 'pr-1', isOwnChange: false, auto: false, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [], previousStatus: [],
      findings: [{ ...finding('a'), decision: 'adopt', reason: 'r' }],
    })
    expect(text.includes('自動で採用（PR コメントの材料）（1 件）')).toBe(true)
  })

  test('自動レビューの結果は「ユーザーに聞く」を出さず「作者に確認」を出す', async () => {
    const text = renderReport({
      target: '1', recordKey: 'pr-1', isOwnChange: false, auto: true, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [], previousStatus: [],
      findings: [{ ...finding('a'), decision: 'confirm', reason: 'r' }],
    })
    expect(text.includes('ユーザーに聞く')).toBe(false)
    expect(text.includes(`## ${CONFIRM_BLOCKING_SECTION}（1 件）`)).toBe(true)
    expect(text.includes(`## ${CONFIRM_ASKING_SECTION}（0 件）`)).toBe(true)
  })

  test('自動レビューの「作者に確認」は、approve を止める確認と止めない確認を別の節に出し、投稿種別を添える', async () => {
    const asking = { ...finding('q'), decision: 'confirm' as const, reason: 'r', blocks_approval: false }
    const blocking = { ...finding('b', { category: 'spec' }), decision: 'confirm' as const, reason: 'r' }
    const render = (findings: ClassifiedFinding[]) => renderReport({ target: '1', recordKey: 'pr-1', isOwnChange: false, auto: true, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [], previousStatus: [], findings })
    const both = render([asking, blocking])
    expect(both.includes(`## ${CONFIRM_BLOCKING_SECTION}（1 件）\n\n- [b]`)).toBe(true)
    expect(both.includes(`## ${CONFIRM_ASKING_SECTION}（1 件）\n\n- [q]`)).toBe(true)
    expect(both.includes('- 投稿種別: --request-changes')).toBe(true)
    expect(render([asking]).includes('- 投稿種別: --approve（確認を添える）')).toBe(true)
    expect(render([]).includes('- 投稿種別: --approve\n')).toBe(true)
  })

  test('他人の PR の手動レビューでは、却下以外の指摘に approve を止めるかを添える', async () => {
    const text = renderReport({
      target: '1', recordKey: 'pr-1', isOwnChange: false, auto: false, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [], previousStatus: [],
      findings: [{ ...finding('q'), decision: 'ask', reason: 'r', blocks_approval: false }, { ...finding('a'), decision: 'adopt', reason: 'r' }, { ...finding('j'), decision: 'reject', reason: 'r' }],
    })
    expect(text.includes('- [q] app/A.php:10（誤動作）空のときに落ちる\n  - 困る人: 画面を開いた利用者が毎回エラーを見る\n  - 根拠: A.php:10\n  - 判断: r\n  - approve: 止めずに聞く')).toBe(true)
    expect(text.includes('  - approve: 止める')).toBe(true)
    expect(text.split('  - approve:').length).toBe(3)
  })

  test('自分の変更では「ユーザーに聞く」を出さず、計画を根拠に Claude に採否を決めさせる', async () => {
    const text = renderReport({
      target: '1', recordKey: 'k', isOwnChange: true, auto: false, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [], previousStatus: [],
      findings: [{ ...finding('a'), decision: 'ask', reason: 'r' }],
    })
    expect(text.includes('ユーザーに聞く')).toBe(false)
    expect(text.includes('## 計画を根拠に採否を決める（1 件）')).toBe(true)
    const guide = renderGuide({ recordKey: 'k', isOwnChange: true, auto: false }, 'decide')
    expect(guide.includes('ユーザーに聞かず')).toBe(true)
    expect(guide.includes('decisions')).toBe(true)
  })

  test('前提・設計の担当が前提・設計の指摘を出した回だけ、ほかの指摘を security を除いて後回しにする', async () => {
    const macro = { ...finding('m', { category: 'design', engines: [MACRO_ENGINE] }), decision: 'ask' as const, reason: '' }
    const detail = { ...finding('d'), decision: 'adopt' as const, reason: '' }
    const security = { ...finding('s', { category: 'security' }), decision: 'confirm' as const, reason: '' }
    const microDesign = { ...finding('x', { category: 'design' }), decision: 'ask' as const, reason: '' }
    expect(deferDetails<ClassifiedFinding>([macro, detail, security, microDesign]).map(f => [f.id, f.deferred ?? false])).toEqual([['m', false], ['d', true], ['s', false], ['x', false]])
    const macroBug = { ...finding('b', { engines: [MACRO_ENGINE] }), decision: 'adopt' as const, reason: '' }
    expect(deferDetails<ClassifiedFinding>([macroBug, detail]).some(f => f.deferred)).toBe(false)
  })

  test('後回しにした指摘は別の節に出し、自動レビューでは投稿させない', async () => {
    const findings = [{ ...finding('d'), decision: 'adopt' as const, reason: 'r', deferred: true as const }, { ...finding('a'), decision: 'confirm' as const, reason: 'r' }]
    const text = renderReport({ target: '1', recordKey: 'pr-1', isOwnChange: false, auto: true, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [], previousStatus: [], findings })
    expect(text.includes(`## ${DEFERRED_SECTION}（1 件）\n\n- [d]`)).toBe(true)
    expect(text.includes('## 自動で採用（PR コメントの材料）（0 件）')).toBe(true)
    expect(text.includes('  - 困る人: 画面を開いた利用者が毎回エラーを見る')).toBe(true)
    expect(renderGuide({ recordKey: 'pr-1', isOwnChange: false, auto: true }, 'decide').includes(`「${DEFERRED_SECTION}」の指摘は書くな`)).toBe(true)
  })

  test('前回の指摘の状況に取り下げを出し、困る人の無い過去の記録も空欄で出す', async () => {
    const old = { ...finding('o'), decision: 'reject' as const, reason: 'r' } as Record<string, unknown>
    delete old.impact
    const text = renderReport({
      target: '1', recordKey: 'pr-1', isOwnChange: false, auto: false, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [],
      previousStatus: [{ id: 'a', fixed: false, withdrawn: true, note: 'n' }], findings: [old as never],
    })
    expect(text.includes('- [a] 取り下げた: n')).toBe(true)
    expect(text.includes('  - 困る人: \n')).toBe(true)
  })

  test('前提・設計の指摘は security より前に並べる', async () => {
    const sorted = sortFindings([finding('a', { category: 'security' }), finding('b', { category: 'bug' }), finding('c', { category: 'design' })])
    expect(sorted.map(f => f.category)).toEqual(['design', 'security', 'bug'])
  })

  test('自分の変更でも、前提・設計の指摘は「ユーザーに聞く」に出し、採否を聞くツールで聞かせる', async () => {
    const r = { target: '', recordKey: 'k', isOwnChange: true, auto: false }
    const text = renderReport({ ...r, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [], previousStatus: [], findings: [{ ...finding('a', { category: 'design' }), decision: 'ask', reason: 'r' }] })
    expect(text.includes('## ユーザーに聞く（1 件）\n\n- [a]')).toBe(true)
    expect(renderGuide(r, 'decide').includes('questions')).toBe(true)
  })

  test('自動レビューの案内はユーザーに聞かずに pr-comment で投稿させ、採否を聞くツールを使わせない', async () => {
    const guide = renderGuide({ recordKey: 'pr-1', isOwnChange: false, auto: true }, 'decide')
    expect(guide.includes('`nt-developer:pr-comment`')).toBe(true)
    expect(guide.includes('ユーザーには何も聞かず')).toBe(true)
    expect(guide.includes('decide')).toBe(false)
  })
})

describe('自動レビュー', () => {
  const pr = (number: number, over: Partial<RequestedPr> = {}): RequestedPr => ({ number, title: 't', url: `https://x/${number}`, headRefOid: `h${number}`, headRefName: `f${number}`, baseRefName: 'main', isCrossRepository: false, isDraft: false, author: { login: `a${number}` }, reviews: [], reviewRequests: [], ...over })
  const recordOf = (heads: string[], aborted = ''): ReviewRecord => ({
    repo: 'o/r', key: 'k', last_reviewed_commit: '',
    runs: heads.map(head => ({ started_at: '', target: '', mode: 'full' as const, head, diff_from: '', is_own_change: false, unattended: true, aborted, warnings: [], stages: [], previous_status: [], findings: [] })),
  })

  test('Draft と、最新コミットで走らせ済み（中止した回を含む）の PR は選ばない', async () => {
    const records = new Map([[2, recordOf(['h2'], '仕様を取得できなかった')]])
    expect(pickPr([pr(1, { isDraft: true }), pr(2), pr(3)], records, {}, 0, 'me')?.number).toBe(3)
  })

  test('投稿を見送った回のコミットは、見送った後に依頼があるときだけ選び、投稿した回のコミットは選ばない', async () => {
    const skipped = recordOf(['h1'])
    skipped.runs[0]!.skipped_post_at = '2026-11-17T08:02:22.000Z'
    const records = new Map([[1, skipped]])
    expect(pickPr([pr(1)], records, {}, 0, 'me')).toBe(undefined)
    expect(pickPr([pr(1)], records, {}, 0, 'me', undefined, undefined, new Map([[1, '2026-11-17T08:00:00Z']]))).toBe(undefined)
    expect(pickPr([pr(1)], records, {}, 0, 'me', undefined, undefined, new Map([[1, '2026-11-17T09:00:00Z']]))?.number).toBe(1)
    const posted = recordOf(['h1', 'h1'])
    posted.runs[0]!.skipped_post_at = '2026-11-17T08:02:22.000Z'
    expect(pickPr([pr(1)], new Map([[1, posted]]), {}, 0, 'me', undefined, undefined, new Map([[1, '2026-11-17T09:00:00Z']]))).toBe(undefined)
  })

  test('指定の PR への gh pr review / gh pr comment だけを投稿として数える', async () => {
    expect(postsTo('gh pr review 493 --comment --body-file /tmp/b.md', 493)).toBe(true)
    expect(postsTo('gh pr comment 493 --attach "/tmp/a.png#画面"', 493)).toBe(true)
    expect(postsTo('cd /repo && gh pr review --approve 493', 493)).toBe(true)
    expect(postsTo('gh pr view 493 --comments', 493)).toBe(false)
    expect(postsTo('gh pr review 4931 --comment', 493)).toBe(false)
    expect(postsTo('gh pr review 12 --comment; echo 493', 493)).toBe(false)
  })

  test('依頼の時刻は一番新しいものを取る', async () => {
    expect(latestTime('2026-11-17T09:00:00Z\n2026-11-17T07:00:00Z\n')).toBe('2026-11-17T09:00:00Z')
    expect(latestTime('')).toBe('')
  })

  test('今の依頼に自分が個人で入っていれば直接の依頼とみなし、チームだけ・他人だけなら直接とみなさない', async () => {
    expect(requestedDirectly(pr(1, { reviewRequests: [{ login: 'me' }, { slug: 't' }] }), 'me')).toBe(true)
    expect(requestedDirectly(pr(1, { reviewRequests: [{ slug: 'me' }, { login: 'other' }] }), 'me')).toBe(false)
  })

  test('個人で指名された login に自分以外がいるときだけ、他人を指名した PR とみなす', async () => {
    expect(namesOthers('other\n', 'me')).toBe(true)
    expect(namesOthers('me\nother\n', 'me')).toBe(true)
    expect(namesOthers('me\n', 'me')).toBe(false)
    expect(namesOthers('', 'me')).toBe(false)
  })

  test('前に走らせたのと違うコミットが積まれていれば、もう一度選ぶ', async () => {
    expect(pickPr([pr(2)], new Map([[2, recordOf(['old'])]]), {}, 0, 'me')?.number).toBe(2)
  })

  test('同じコミットに実行中の印があれば選ばず、印が古ければ選ぶ', async () => {
    const claims = { '1': { head: 'h1', at: 0 } }
    expect(pickPr([pr(1)], new Map(), claims, CLAIM_TTL_MS - 1, 'me')).toBe(undefined)
    expect(pickPr([pr(1)], new Map(), claims, CLAIM_TTL_MS, 'me')?.number).toBe(1)
  })

  test('自分が Approve・Request changes を付けた PR（外れたものを含む）は選ばず、コメントだけ・他人のレビューなら選ぶ', async () => {
    const review = (login: string, state: string) => ({ author: { login }, state })
    for (const state of ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']) {
      expect(pickPr([pr(1, { reviews: [review('me', state)] })], new Map(), {}, 0, 'me')).toBe(undefined)
    }
    expect(pickPr([pr(1, { reviews: [review('me', 'COMMENTED'), review('other', 'APPROVED')] })], new Map(), {}, 0, 'me')?.number).toBe(1)
  })

  test('作成者の絞り込みに合わない PR は選ばない', async () => {
    const prs = [pr(1, { author: { login: 'Offshore' } }), pr(2)]
    expect(pickPr(prs, new Map(), {}, 0, 'me', { only: ['offshore'], except: [] })?.number).toBe(1)
    expect(pickPr(prs, new Map(), {}, 0, 'me', { only: [], except: ['offshore'] })?.number).toBe(2)
    expect(pickPr([pr(1, { author: null })], new Map(), {}, 0, 'me', { only: ['offshore'], except: [] })).toBe(undefined)
    expect(pickPr(prs, new Map(), {}, 0, 'me')?.number).toBe(1)
  })

  test('autoReview の ignoreBases の base とフォークでない approveOnly の head→base の PR は選ばない', async () => {
    const rules = { ignoreBases: ['^master$'], approveOnly: [{ head: '^dev-\\d+\\.\\d+\\.\\d+$', base: '^develop$' }] }
    const prs = [pr(1, { baseRefName: 'master' }), pr(2, { headRefName: 'dev-1.2.3', baseRefName: 'develop' }), pr(3, { headRefName: 'feature', baseRefName: 'develop' })]
    expect(pickPr(prs, new Map(), {}, 0, 'me', { only: [], except: [] }, rules)?.number).toBe(3)
    expect(pickPr(prs.slice(0, 2), new Map(), {}, 0, 'me', { only: [], except: [] }, rules)).toBe(undefined)
    expect(pickPr(prs, new Map(), {}, 0, 'me')?.number).toBe(1)
    expect(pickPr([pr(2, { headRefName: 'dev-1.2.3', baseRefName: 'develop', isCrossRepository: true })], new Map(), {}, 0, 'me', { only: [], except: [] }, rules)?.number).toBe(2)
  })

  test('autoReview の壊れた正規表現は当たらない扱いにする', async () => {
    expect(pickPr([pr(1, { baseRefName: 'master' })], new Map(), {}, 0, 'me', { only: [], except: [] }, { ignoreBases: ['('], approveOnly: [] })?.number).toBe(1)
  })

  test('login の一覧はカンマ区切りの文字列でも配列でも受け取る', async () => {
    expect(loginList(' a, b ,,c ')).toEqual(['a', 'b', 'c'])
    expect(loginList(['a', ' b '])).toEqual(['a', 'b'])
    expect(loginList(undefined)).toEqual([])
  })

  test('印は head と時刻が一致するときだけ自分のものとみなす', async () => {
    const mine = { head: 'h1', at: 10 }
    expect(ownsClaim({ head: 'h1', at: 10 }, mine)).toBe(true)
    expect(ownsClaim({ head: 'h2', at: 20 }, mine)).toBe(false)
    expect(ownsClaim({ head: 'h1', at: 20 }, mine)).toBe(false)
    expect(ownsClaim(undefined, mine)).toBe(false)
  })

  test('別の回が上書きした印は消さず、自分の印だけを消す', async () => {
    const mine = { head: 'h1', at: 10 }
    const newer = { '1': { head: 'h2', at: 20 }, '2': { head: 'h3', at: 0 } }
    expect(releaseClaim(newer, '1', mine)).toEqual(newer)
    expect(releaseClaim({ '1': mine, '2': { head: 'h3', at: 0 } }, '1', mine)).toEqual({ '2': { head: 'h3', at: 0 } })
  })

  /** 読むたびに contents の次の中身を返し、書いた中身を written に残す fs と、すぐ終わる sleep だけを持つ偽物。 */
  const fakeFs = (contents: string[], written: string[] = []) =>
    ({
      fs: {
        exists: async () => true,
        read: async () => contents.shift() ?? contents.at(-1) ?? '{}',
        write: async (_: string, text: string) => void written.push(text),
      },
      process: { run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) },
    }) as never

  test('印が別のコミットの回に上書きされたら止め、印が無い・読めないうちは止めない', async () => {
    const mine = { head: 'h1', at: 10 }
    const control = new AbortController()
    const superseded = await watchClaim(fakeFs(['{}', '{壊れた', JSON.stringify({ '1': mine }), JSON.stringify({ '1': { head: 'h2abcdef9', at: 20 } })]), '/c', '1', mine, control)
    expect(superseded).toBe(true)
    expect(String(control.signal.reason)).toBe('PR #1 に新しいコミット h2abcde の自動レビューが始まった')
  })

  test('レビューが先に終わって見張りを止めたら、上書きとはみなさない', async () => {
    const control = new AbortController()
    control.abort('自動レビューが終わった')
    expect(await watchClaim(fakeFs([JSON.stringify({ '1': { head: 'h2', at: 20 } })]), '/c', '1', { head: 'h1', at: 10 }, control)).toBe(false)
  })

  test('準備のあとに別の回が保存していても、その回を消さずに今回の回を足す', async () => {
    const saved = recordOf(['other'])
    const written: string[] = []
    await appendRun(fakeFs([JSON.stringify(saved)], written), '/r', 'o/r', 'k', recordOf(['mine']).runs[0] as RunRecord, 'mine')
    const after = JSON.parse(written[0] ?? '{}') as ReviewRecord
    expect(after.runs.map(r => r.head)).toEqual(['other', 'mine'])
    expect(after.last_reviewed_commit).toBe('mine')
  })

  test('準備で中止した記録は、準備の間に別の回が保存した記録を消さずに足す', async () => {
    const saved = recordOf(['other'])
    const reads = [JSON.stringify(recordOf([])), JSON.stringify(saved)]
    const written: string[] = []
    const outputs: [RegExp, string][] = [
      [/--show-toplevel/, '/r'],
      [/--git-common-dir/, '/r/.git'],
      [/^gh repo view/, 'o/r'],
      [/^gh pr view/, JSON.stringify({ number: 1, title: 't', body: '', headRefName: 'b', baseRefName: 'main', headRefOid: 'new', author: { login: 'a' } })],
      [/rev-parse HEAD$/, 'old'],
      [/--abbrev-ref HEAD$/, 'b'],
    ]
    const engine = {
      plugin: { root: '/p' },
      env: { get: async () => '/home' },
      session: { root: async () => '/r' },
      clock: { now: async () => 0 },
      fs: {
        exists: async (path: string) => path.endsWith('pr-1.json'),
        read: async () => reads.shift() ?? '{}',
        write: async (path: string, text: string) => void (path.endsWith('pr-1.json') && written.push(text)),
      },
      process: {
        run: async (argv: string[]) => {
          const line = argv[0] === 'git' ? argv.slice(3).join(' ') : argv.join(' ')
          return { exitCode: 0, stdout: outputs.find(([pattern]) => pattern.test(line))?.[1] ?? '', stderr: '' }
        },
      },
    } as never
    expect((await prepare(engine, { target: '1', baseBranch: '', unattended: true, auto: true })).kind).toBe('abort')
    expect((JSON.parse(written[0] ?? '{}') as ReviewRecord).runs.map(r => r.head)).toEqual(['other', 'old'])
  })

  /** git の引数ごとに stdout を返し、渡されたコマンドと環境変数を calls に残す偽物。 */
  const fakeProcess = (outputs: Record<string, string>, calls: { argv: string[]; env?: Record<string, string> }[] = []) =>
    ({
      process: {
        run: async (argv: string[], init: { env?: Record<string, string> }) => {
          calls.push({ argv, env: init.env })
          return { exitCode: 0, stdout: outputs[argv.slice(3).join(' ')] ?? '', stderr: '' }
        },
      },
    }) as never

  test('ワークツリーのブランチ名と本体を控え、detached・本体そのものではブランチを空にする', async () => {
    const listed = 'worktree /repo\nHEAD a\nbranch refs/heads/main\n\nworktree /wt\nHEAD b\nbranch refs/heads/auto-1\n'
    const outputs = (branch: string) => ({ 'symbolic-ref --quiet --short HEAD': branch, 'worktree list --porcelain': listed })
    expect(await describeWorktree(fakeProcess(outputs('auto-1\n')), '/wt')).toEqual({ root: '/wt', branch: 'auto-1', main: '/repo' })
    expect((await describeWorktree(fakeProcess(outputs('')), '/wt')).branch).toBe('')
    expect((await describeWorktree(fakeProcess(outputs('main\n')), '/repo')).branch).toBe('')
  })

  test('ワークツリーを畳んだ後、ブランチが残っていれば本体から消し、ブランチを控えていなければ畳むだけにする', async () => {
    const calls: { argv: string[]; env?: Record<string, string> }[] = []
    await removeWorktreeLater(fakeProcess({}, calls), { root: '/wt', branch: 'auto-1', main: '/repo' })
    await removeWorktreeLater(fakeProcess({}, calls), { root: '/wt', branch: '', main: '/repo' })
    const [pruned, removedOnly] = calls.map(c => c.argv.join(' '))
    expect(pruned?.includes('orca worktree rm --worktree "path:$WORKTREE" --force --run-hooks --json; git -C "$MAIN" show-ref --verify --quiet "refs/heads/$BRANCH" && git -C "$MAIN" branch -D "$BRANCH"')).toBe(true)
    expect(calls[0]?.env).toEqual({ WORKTREE: '/wt', BRANCH: 'auto-1', MAIN: '/repo' })
    expect(removedOnly?.includes('branch -D')).toBe(false)
    expect(removedOnly?.includes('orca worktree rm')).toBe(true)
  })

  test('冒頭で中止した回もワークツリーを畳む', async () => {
    const listed = 'worktree /repo\nHEAD a\nbranch refs/heads/main\n\nworktree /wt\nHEAD b\nbranch refs/heads/auto-1\n'
    const cases: { root: string; repo: string; prList: boolean; login: string; reason: string }[] = [
      { root: '', repo: '', prList: true, login: 'me', reason: 'GitHub のリポジトリではない' },
      { root: '/wt', repo: '', prList: true, login: 'me', reason: 'GitHub のリポジトリではない' },
      { root: '/wt', repo: 'o/r', prList: false, login: 'me', reason: 'gh pr list に失敗した' },
      { root: '/wt', repo: 'o/r', prList: true, login: '', reason: '自分のログインを取れなかった' },
    ]
    for (const c of cases) {
      const commands: string[] = []
      const reply = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: '' })
      const engine = {
        session: { root: async () => '/wt' },
        env: { get: async () => '/home' },
        process: {
          run: async (argv: string[]) => {
            const line = argv.join(' ')
            commands.push(line)
            if (line.endsWith('rev-parse --show-toplevel')) return reply(c.root, c.root ? 0 : 128)
            if (line.endsWith('symbolic-ref --quiet --short HEAD')) return reply('auto-1\n')
            if (line.endsWith('worktree list --porcelain')) return reply(listed)
            if (line.startsWith('gh repo view')) return reply(c.repo)
            if (line.startsWith('gh pr list')) return c.prList ? reply('[]') : reply('', 1)
            if (line.startsWith('gh api user')) return reply(c.login)
            return reply('')
          },
        },
      } as never
      const outcome = await runAuto(engine, 'decide', { only: [], except: [] })
      expect(outcome.text.includes(c.reason)).toBe(true)
      expect(commands.some(line => line.includes('orca worktree rm'))).toBe(true)
    }
  })

  test('自分以外が個人で指名された PR は、タイムラインを見て選ばない', async () => {
    const commands: string[] = []
    const reply = (stdout: string) => ({ exitCode: 0, stdout, stderr: '' })
    const listed = [pr(1), pr(2, { isDraft: true }), pr(3, { reviewRequests: [{ slug: 't' }] })]
    const engine = {
      session: { root: async () => '/wt' },
      env: { get: async () => '/home' },
      clock: { now: async () => 0 },
      fs: { exists: async () => false, read: async () => '', write: async () => undefined },
      process: {
        run: async (argv: string[]) => {
          const line = argv.join(' ')
          commands.push(line)
          if (line.endsWith('rev-parse --show-toplevel')) return reply('/wt')
          if (line.startsWith('gh repo view')) return reply('o/r')
          if (line.startsWith('gh pr list')) return reply(JSON.stringify(listed))
          if (line.startsWith('gh api user')) return reply('me')
          if (line.includes('/issues/1/timeline')) return reply('other\n')
          if (line.includes('/issues/3/timeline')) return reply('me\nother\n')

          return reply('')
        },
      },
    } as never

    const outcome = await runAuto(engine, 'decide', { only: [], except: [] })

    expect(outcome.text.startsWith('レビューする PR が無かった')).toBe(true)
    expect(commands.filter(line => line.includes('/timeline')).length).toBe(2)
  })

  test('ターンの終わりに、投稿しなかった回だけを見送りとして記録し、依頼を外すコメントを書く', async () => {
    const engine = (files: Map<string, string>, calls: string[][]) =>
      ({
        fs: { exists: async (p: string) => files.has(p), read: async (p: string) => files.get(p) ?? '', write: async (p: string, c: string) => void files.set(p, c) },
        clock: { now: async () => Date.parse('2026-11-17T08:02:22Z') },
        process: { run: async (argv: string[]) => (calls.push(argv), { exitCode: 0, stdout: '', stderr: '' }) },
      }) as never
    const base = (): ReviewRecord => ({ repo: 'o/r', key: 'pr-1', last_reviewed_commit: 'h1', runs: [{ started_at: '', target: '1', mode: 'full', head: 'h1', diff_from: '', is_own_change: false, unattended: true, aborted: '', warnings: [], stages: [], previous_status: [], findings: [], prior_reviewed_commit: '' }] })
    const post = { root: '/wt', repo: 'o/r', number: 1, head: 'h1', path: '/rec.json', posted: false }

    const skippedFiles = new Map([['/rec.json', JSON.stringify(base())]])
    const skippedCalls: string[][] = []
    awaitPost({ ...post })
    notePostCommand('gh pr view 1 --comments')
    await cleanupAfterTurn(engine(skippedFiles, skippedCalls))
    const saved = JSON.parse(skippedFiles.get('/rec.json') ?? '{}') as ReviewRecord
    expect(saved.runs[0]?.skipped_post_at).toBe('2026-11-17T08:02:22.000Z')
    expect(saved.last_reviewed_commit).toBe('')
    expect(skippedCalls.some(a => a.join(' ') === `gh pr review 1 --comment --body ${SKIPPED_POST_NOTICE}`)).toBe(true)

    const postedFiles = new Map([['/rec.json', JSON.stringify(base())]])
    const postedCalls: string[][] = []
    awaitPost({ ...post })
    notePostCommand('gh pr review 1 --comment --body-file /tmp/b.md')
    await cleanupAfterTurn(engine(postedFiles, postedCalls))
    expect((JSON.parse(postedFiles.get('/rec.json') ?? '{}') as ReviewRecord).runs[0]?.skipped_post_at).toBe(undefined)
    expect(postedCalls).toEqual([])
  })

  test('PR への投稿を待つ回はターンの終わりまで畳まず、それ以外はすぐに畳む', async () => {
    const worktree = { root: '/wt', branch: 'auto-1', main: '/repo' }
    const removed = (calls: { argv: string[] }[]) => calls.filter(c => c.argv.join(' ').includes('orca worktree rm')).length
    const posting: { argv: string[]; env?: Record<string, string> }[] = []
    await settleWorktree(fakeProcess({}, posting), worktree, true)
    expect(removed(posting)).toBe(0)
    await cleanupAfterTurn(fakeProcess({}, posting))
    expect(removed(posting)).toBe(1)
    const other: { argv: string[]; env?: Record<string, string> }[] = []
    await settleWorktree(fakeProcess({}, other), worktree, false)
    expect(removed(other)).toBe(1)
    await cleanupAfterTurn(fakeProcess({}, other))
    expect(removed(other)).toBe(1)
  })

  test('中止した回は失敗として知らせる', async () => {
    const text = notificationText('o/r', pr(1), recordOf(['h1'], '仕様を取得できなかった'), '/p')
    expect(text.startsWith('🚫 自動コードレビュー失敗')).toBe(true)
    expect(text.includes('仕様を取得できなかった')).toBe(true)
  })

  test('今回のコミットの回が記録に無ければ失敗として知らせる', async () => {
    expect(notificationText('o/r', pr(1), recordOf(['old']), '/p').startsWith('🚫')).toBe(true)
  })

  test('警告の無い回と、通知しない警告だけの回は知らせない', async () => {
    expect(notificationText('o/r', pr(1), recordOf(['h1']), '/p')).toBe('')
    const quiet = recordOf(['h1'])
    quiet.runs[0]?.warnings.push(`${SKIPPED_SPEC_WARNING}（ページが無いか権限が無い）: https://x`, `${APP_STOP_WARNING}。docker compose down を手で実行しろ`)
    expect(notificationText('o/r', pr(1), quiet, '/p')).toBe('')
  })

  test('通知する警告がある回は、警告と件数と記録の場所を載せ、指摘の本文は載せない', async () => {
    const record = recordOf(['h1'])
    record.runs[0]?.warnings.push('検証役の答えが読めなかった: boom', '画面の探索で変更前後の操作を試せなかった: ログインできない')
    record.runs[0]?.findings.push({ ...finding('a'), decision: 'confirm', reason: '', fingerprint: 'a' }, { ...finding('b'), decision: 'confirm', reason: '', blocks_approval: false, fingerprint: 'b' })
    const text = notificationText('o/r', pr(1), record, '/p')
    expect(text.startsWith('⚠️ 自動コードレビュー警告')).toBe(true)
    expect(text.includes('- 検証役の答えが読めなかった: boom')).toBe(true)
    expect(text.includes('- 画面の探索で変更前後の操作を試せなかった')).toBe(true)
    expect(text.includes(base.description)).toBe(false)
    expect(text.includes('作者に確認 2件（うち approve を止める 1件）')).toBe(true)
    expect(text.endsWith('記録: /p')).toBe(true)
  })
})

describe('裏で走らせる・止める', () => {
  const REVIEW_TOOL = 'mcp__nt-developer__deep_review'

  /** waitFor が使う $ の呼び出しだけを持つ偽物。 */
  const fakeEngine = (status: string) =>
    ({
      clock: { now: async () => 0 },
      agent: { list: async () => [{ id: 'agent-1', description: 'deep-review: レビュー', status }] },
      session: { messages: async () => [] },
      process: { run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) },
    }) as never

  test('対話中のツール呼び出しは起動役を1回起動してすぐ返り、起動役が呼ぶ内部ツールがレビューの結果をプロンプトとして届ける', async ($, on) => {
    const clock = mock.clock(on)
    const submitted: string[] = []
    const spawned: string[] = []
    const toasts: string[] = []
    on('ui.toast', ($, e) => (toasts.push(JSON.stringify(e)), { value: {} }) as never)
    on('prompt.submit', ($, e) => {
      submitted.push(e.text)
      return { text: e.text }
    })
    on('tool.list', () => ({ value: [{ name: 'mcp__nt-developer__deep_review_run' }] }) as never)
    on('agent.register', ($, e) => ({ value: { agent: `nt-developer:${e.name}` } }) as never)
    on('agent.spawn', ($, e) => {
      spawned.push(e.prompt)
      return { model: 'haiku' }
    })
    const result = await $.tool.call({ tool: REVIEW_TOOL, target: '1' } as never)
    expect(JSON.stringify(result)).toContain('裏で始めた')
    expect(spawned.length).toBe(1)
    expect(submitted).toEqual([])
    const key = (spawned[0] ?? '').replace('key: ', '')
    await $.tool.call({ tool: 'mcp__nt-developer__deep_review_run', key } as never)
    await clock.advance(1)
    await clock.settle()
    expect(toasts).toEqual([])
    expect(submitted.length).toBe(1)
  })

  test('裏で始めた直後に止めると、起動役が内部ツールを呼んでもレビューを始めず、結果も届けない', async ($, on) => {
    const clock = mock.clock(on)
    const submitted: string[] = []
    const spawned: string[] = []
    on('prompt.submit', ($, e) => {
      submitted.push(e.text)
      return { text: e.text }
    })
    on('tool.list', () => ({ value: [{ name: 'mcp__nt-developer__deep_review_run' }] }) as never)
    on('agent.register', ($, e) => ({ value: { agent: `nt-developer:${e.name}` } }) as never)
    on('agent.spawn', ($, e) => {
      spawned.push(e.prompt)
      return { model: 'haiku' }
    })
    await $.tool.call({ tool: REVIEW_TOOL, target: '1' } as never)
    const stopped = await $.tool.call({ tool: REVIEW_TOOL, stop: true } as never)
    expect(JSON.stringify(stopped)).toContain('1 件止めた')
    const key = (spawned[0] ?? '').replace('key: ', '')
    const result = await $.tool.call({ tool: 'mcp__nt-developer__deep_review_run', key } as never)
    expect(JSON.stringify(result)).toContain('deep-review を止めた')
    await clock.advance(1)
    await clock.settle()
    expect(submitted).toEqual([])
    const after = await $.tool.call({ tool: REVIEW_TOOL, stop: true } as never)
    expect(JSON.stringify(after)).toContain('走っている deep-review は無い')
  })

  test('起動役の起動が拒まれたら、裏で始められなかったことを返し、走っているレビューに数えない', async ($, on) => {
    mock.clock(on)
    on('tool.list', () => ({ value: [{ name: 'mcp__nt-developer__deep_review_run' }] }) as never)
    on('agent.register', ($, e) => ({ value: { agent: `nt-developer:${e.name}` } }) as never)
    on('agent.spawn', () => ({ deny: '上限に達した' }))
    const result = await $.tool.call({ tool: REVIEW_TOOL, target: '1' } as never)
    expect(JSON.stringify(result)).toContain('裏で始められなかった: 上限に達した')
    const after = await $.tool.call({ tool: REVIEW_TOOL, stop: true } as never)
    expect(JSON.stringify(after)).toContain('走っている deep-review は無い')
  })

  test('起動役が知らない key で内部ツールを呼んでも、レビューを始めない', async $ => {
    const result = await $.tool.call({ tool: 'mcp__nt-developer__deep_review_run', key: 'none' } as never)
    expect(JSON.stringify(result).includes('裏で走らせるレビューが無い')).toBe(true)
  })

  test('走っているレビューが無いときに止めると、その旨を返す', async $ => {
    const result = await $.tool.call({ tool: REVIEW_TOOL, stop: true } as never)
    expect(JSON.stringify(result).includes('走っている deep-review は無い')).toBe(true)
  })

  test('中止の合図が来たら agent を待つのをやめ、中止した agent として覚える', async () => {
    const control = new AbortController()
    control.abort('ユーザーが止めた')
    await expect(waitFor(fakeEngine('running'), 'agent-1', 60, control.signal)).rejects.toBeInstanceOf(ReviewCancelled)
    expect(cancelledAgents.has('agent-1')).toBe(true)
    cancelledAgents.delete('agent-1')
  })

  test('タスク一覧などで止められた agent を待っていたら、レビュー全体の中止として投げる', async () => {
    await expect(waitFor(fakeEngine('killed'), 'agent-1', 60)).rejects.toBeInstanceOf(ReviewCancelled)
  })

  test('中止した agent のモデルへのリクエストだけを、送らずにツールを呼ばない答えで終わらせる', async () => {
    cancelledAgents.add('agent-9')
    expect(cancelledStep({ turnId: 't', index: 2, agentId: 'agent-9' })).toEqual({ turnId: 't', index: 2, answer: '', toolUses: [], stopReason: 'end_turn', usage: null })
    expect(cancelledStep({ turnId: 't', index: 0, agentId: 'agent-other' })).toBeUndefined()
    expect(cancelledStep({ turnId: 't', index: 0 })).toBeUndefined()
    cancelledAgents.delete('agent-9')
  })

  test('止められていない agent が失敗したら、中止にせず理由を返す', async () => {
    expect((await waitFor(fakeEngine('failed'), 'agent-1', 60)).reason).toBe('agent が failed で終わった')
  })
})

describe('過去の計画と関連 PR', () => {
  test('変更ファイルのファイル名だけを検索語にする', async () => {
    expect(historyKeywords('余白を直す', ['a/b.ts'])).toEqual(['b.ts'])
  })
  test('マージコミットと squash の件名から PR 番号を新しい順に拾い、対象の PR を除く', async () => {
    const subjects = ['Merge pull request #455 from x/y', 'fix: 何か', 'Merge pull request #397 from x/z', 'feat: 追加 (#120)', 'Merge pull request #397 from x/z'].join('\n')
    expect(relatedPrNumbers(subjects, '455', 10)).toEqual(['397', '120'])
  })
  /** git log はファイルごとに subjects を返し、gh pr view は failing の番号だけ失敗させる偽物。 */
  const historyEngine = (subjects: Record<string, string>, failing: string[], calls: string[][], written: Record<string, string>) =>
    ({
      env: { get: async () => '/home' },
      session: { cwd: async () => '/r' },
      fs: { write: async (path: string, text: string) => void (written[path] = text) },
      process: {
        run: async (argv: string[]) => {
          calls.push(argv)
          if (argv[0] === 'git' && argv[3] === 'log') return { exitCode: 0, stdout: subjects[argv[argv.length - 1] ?? ''] ?? '', stderr: '' }
          if (argv[0] === 'gh' && argv[1] === 'issue') return { exitCode: 0, stdout: '[]', stderr: '' }
          if (argv[0] === 'gh' && argv[1] === 'pr') {
            const n = argv[3] ?? ''
            return failing.includes(n) ? { exitCode: 1, stdout: '', stderr: 'not found' } : { exitCode: 0, stdout: JSON.stringify({ title: `t${n}`, body: `b${n}`, url: `u${n}` }), stderr: '' }
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        },
      },
    }) as never

  test('関連 PR はファイルごとに直近3件を first-parent で拾い、重なりと対象の PR と取れなかった PR を除いて一覧に書く', async () => {
    const merge = (ns: number[]) => ns.map(n => `Merge pull request #${n} from x/y`).join('\n')
    const calls: string[][] = []
    const written: Record<string, string> = {}
    const result = await collectHistory(historyEngine({ 'a.ts': merge([9, 8, 7, 6]), 'b.ts': merge([8, 5, 4]) }, ['4'], calls, written), '/r', 'o/r', 'origin/main', '/run', '', ['a.ts', 'b.ts'], '9')
    expect(calls.filter(c => c[3] === 'log').every(c => c.includes('--first-parent'))).toBe(true)
    expect(result.prBodyPaths).toEqual(['/run/history/pr-8.md', '/run/history/pr-7.md', '/run/history/pr-6.md', '/run/history/pr-5.md'])
    expect(written['/run/history/history.md']?.includes('- #8 t8（u8）: /run/history/pr-8.md')).toBe(true)
    expect(written['/run/history/pr-5.md']).toBe('# #5 t5\n\nu5\n\nb5')
  })

  test('関連 PR は合わせて20件で切る', async () => {
    const files = Array.from({ length: 8 }, (_, i) => `f${i}.ts`)
    const subjects = Object.fromEntries(files.map((f, i) => [f, [1, 2, 3].map(k => `x (#${i * 10 + k})`).join('\n')]))
    const result = await collectHistory(historyEngine(subjects, [], [], {}), '/r', 'o/r', 'origin/main', '/run', '', files, '')
    expect(result.prBodyPaths.length).toBe(20)
  })

  test('拾う PR は上限の件数までにする', async () => {
    expect(relatedPrNumbers(['(#1)', '(#2)', '(#3)'].map(s => `x ${s}`).join('\n'), '', 2)).toEqual(['1', '2'])
  })
})

describe('変更ファイルが重なるオープン PR', () => {
  const openPr = (number: number, files: string[], over: Partial<OpenPr> = {}): OpenPr => ({
    number,
    title: `t${number}`,
    body: `b${number}`,
    url: `u${number}`,
    headRefName: `h${number}`,
    baseRefName: 'main',
    files: files.map(path => ({ path })),
    closingIssuesReferences: [],
    ...over,
  })

  test('重なるファイルのある PR だけを重なりの多い順に選び、対象の PR と今のブランチの PR を除く', async () => {
    const prs = [openPr(1, ['a.ts']), openPr(2, ['a.ts', 'b.ts']), openPr(3, ['c.ts']), openPr(4, ['a.ts', 'b.ts']), openPr(5, ['a.ts'], { headRefName: 'mine' })]
    expect(overlappingPrs(prs, ['a.ts', 'b.ts'], '4', 'mine', 10).map(x => [x.pr.number, x.overlap])).toEqual([
      [2, ['a.ts', 'b.ts']],
      [1, ['a.ts']],
    ])
  })

  test('上限の件数で切る', async () => {
    const prs = Array.from({ length: 12 }, (_, i) => openPr(i + 1, ['a.ts']))
    expect(overlappingPrs(prs, ['a.ts'], '', 'x', 10).length).toBe(10)
  })

  /** gh pr list は prs を、gh pr diff は failing の番号だけ失敗させ、gh issue view は Issue を返す偽物。 */
  const openPrEngine = (list: { exitCode: number; stdout: string }, failing: string[], written: Record<string, string>) =>
    ({
      fs: { write: async (path: string, text: string) => void (written[path] = text) },
      process: {
        run: async (argv: string[]) => {
          if (argv[0] === 'gh' && argv[1] === 'pr' && argv[2] === 'list') return { ...list, stderr: 'boom' }
          if (argv[0] === 'gh' && argv[1] === 'pr' && argv[2] === 'diff') {
            const n = argv[3] ?? ''
            return failing.includes(n) ? { exitCode: 1, stdout: '', stderr: 'x' } : { exitCode: 0, stdout: `diff --git a/a.ts b/a.ts\n+d${n}`, stderr: '' }
          }
          if (argv[0] === 'gh' && argv[1] === 'issue') return { exitCode: 0, stdout: JSON.stringify({ title: `i${argv[3]}`, body: `ib${argv[3]}` }), stderr: '' }
          return { exitCode: 0, stdout: '', stderr: '' }
        },
      },
    }) as never

  test('重なる PR ごとに本文・紐づく Issue・差分を書き、差分を取れなかった PR を飛ばす', async () => {
    const written: Record<string, string> = {}
    const prs = [openPr(7, ['a.ts'], { closingIssuesReferences: [{ number: 70 }] }), openPr(8, ['a.ts'])]
    const result = await collectOpenPrs(openPrEngine({ exitCode: 0, stdout: JSON.stringify(prs) }, ['8'], written), '/r', '/run', ['a.ts'], '', 'mine')
    expect(result.prPaths).toEqual(['/run/open-prs/pr-7.md'])
    expect(result.listPath).toBe('/run/open-prs/open-prs.md')
    const text = written['/run/open-prs/pr-7.md'] ?? ''
    expect(['b7', '### #70 i70\n\nib70', '+d7'].every(s => text.includes(s))).toBe(true)
  })

  test('重なる PR が無ければ何もファイルを書かない', async () => {
    const written: Record<string, string> = {}
    const result = await collectOpenPrs(openPrEngine({ exitCode: 0, stdout: JSON.stringify([openPr(1, ['z.ts'])]) }, [], written), '/r', '/run', ['a.ts'], '', 'mine')
    expect([result.listPath, result.error, Object.keys(written).length]).toEqual(['', '', 0])
  })

  test('一覧を取れなければ理由を返す', async () => {
    const result = await collectOpenPrs(openPrEngine({ exitCode: 1, stdout: '' }, [], {}), '/r', '/run', ['a.ts'], '', 'mine')
    expect(result.error.startsWith('オープン PR の一覧を取れなかった')).toBe(true)
  })

  const prepared = (over: Partial<Prepared>): Prepared =>
    ({
      projectRoot: '/r',
      diffFrom: 'base',
      diffPath: '/run/diff.txt',
      rulesPath: '/run/rules.md',
      personalRuleFiles: [],
      qualityAxesPath: '',
      prContextPath: '',
      planPath: '',
      specs: [],
      searchOnlySpecUrls: [],
      repoConfig: { specSources: '', legacySource: '' },
      historyPath: '',
      historyPrPaths: [],
      libraries: [],
      docFiles: [],
      openPrsPath: '',
      openPrPaths: [],
      ...over,
    }) as unknown as Prepared

  test('再レビューの回だけ依頼文に再レビューの節を足し、前提・設計の担当は最初の通常のレビューだけで走らせる', async () => {
    expect(reviewerRequest(prepared({ isIncremental: true }), []).includes(INCREMENTAL_SECTION)).toBe(true)
    expect(reviewerRequest(prepared({ isIncremental: false }), []).includes('## 再レビュー')).toBe(false)
    const base = { isIncremental: false, isLight: false, isOwnChange: false, planPath: '' }
    expect([designReviewer(base), designReviewer({ ...base, isIncremental: true }), designReviewer({ ...base, isLight: true })]).toEqual(['macro', 'none', 'none'])
  })

  test('計画のある自分の変更だけ、前提・設計を別の担当でなくレビュアーに見させる', () => {
    const base = { isIncremental: false, isLight: false, isOwnChange: true, planPath: '/run/plan.md' }
    expect([designReviewer(base), designReviewer({ ...base, planPath: '' }), designReviewer({ ...base, isOwnChange: false }), designReviewer({ ...base, isIncremental: true })]).toEqual(['reviewer', 'macro', 'macro', 'none'])
    expect(reviewerRequest(prepared({}), [], true, '/plugin/agents/design-reviewer.md').includes(designSection('/plugin/agents/design-reviewer.md'))).toBe(true)
    expect(reviewerRequest(prepared({}), []).includes('## 前提・設計')).toBe(false)
  })

  test('agent ファイルを frontmatter の model・effort・tools と本文に分ける', async () => {
    const parsed = parseAgentFile('---\nname: x\ntools: Read, WebSearch\nmodel: fable\neffort: high\n---\n\n本文\n')
    expect(parsed).toEqual({ prompt: '本文', model: 'fable', effort: 'high', tools: ['Read', 'WebSearch'] })
    expect(parseAgentFile('本文だけ')).toEqual({ prompt: '本文だけ', model: '', effort: '', tools: [] })
  })

  test('重なる PR があるときだけ依頼文に節を足す', async () => {
    expect(reviewerRequest(prepared({}), []).includes('変更ファイルが重なるオープン PR')).toBe(false)
    const text = reviewerRequest(prepared({ openPrsPath: '/run/open-prs/open-prs.md', openPrPaths: ['/run/open-prs/pr-7.md'] }), [])
    expect(text.includes('- /run/open-prs/open-prs.md\n- /run/open-prs/pr-7.md')).toBe(true)
  })
})
