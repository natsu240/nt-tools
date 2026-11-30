---
name: pr
description: PRを作成する際に起動しろ。
argument-hint: "[PRタイトル|PR番号] [--draft] [--reviewer <名前|login>] [--label <label>]"
---

PR の作成・編集・既存 PR への push はこの skill でやれ。下に書いた場面以外は確認せずに実行し、URL と適用内容（タイトル・Draft か・reviewer・assignee・label）を報告しろ。下の場面で聞く AskUserQuestion には `metadata.source` に `nt-developer:pr` を入れろ。

`mcp__nt-developer__pr_prepare`（`pr`・`base`・`head`・`reviewers`）の JSON で進めろ。`error` は報告して止まれ。`base_candidates` があれば base を AskUserQuestion で選ばせ、`base` を付けて呼び直せ。`reviewers` に `ambiguous` / `unresolved` があれば login を聞け。

`mode` ごとにやれ:

- `ask_existing`: 「既存 PR #N を編集 / 新規作成 / 中止」を聞け
- `merged`: 新規は作れないと伝え、`gh pr list --state open` から編集対象を選ばせろ（中止も入れる）
- `push`: `git push` したら `mcp__nt-developer__review_rerequest`（`pr`）を呼べ。Approve が外れたと返ったら、返信の締めを返った指示どおり再承認の依頼にしろ。紐付く計画を読み直し、PR 本文と食い違えば `references/body.md` に従って `gh pr edit --body-file` で直して報告に含めろ。レビュー指摘への対応なら `nt-developer:pr-comment` を起動し、そうでなければ push したコミット数を報告しろ
- `edit`: `pr.is_own` が false なら編集していいか聞け。本文は現在の全文を読み、頼まれた変更だけを `references/body.md` に従って反映しろ。label は引数の `--label` か `labels`、assignee は入っていなければ `@me`、reviewer は `requested_reviewers` を除いて `gh pr edit` で足せ。削除・タイトル変更・Draft 化は `--remove-label` / `--title` / `gh pr ready --undo` を案内して止まれ
- `create`:
  - タイトルは引数か、無ければコミットから日本語で作れ
  - `issues` は差分と関係するものだけ使え。採用した Issue は全文読め。採用しなかったものは本文に書くな
  - `merge_count` が2以上なら統合 PR だ。新しいタイトルを作り、含まれる PR の `#<番号>` 列挙で足りるか詳細まで書くかを本文の前に聞け
  - `behind_base` が1以上なら取り込め（未コミットの変更があれば `git stash push -u` → `git pull origin <base>` → `git stash pop`）。コンフリクトしたら、両方の変更を残せる機械的な衝突（版番号・一覧の追記）は解決してから退避分を戻してよい。どちらを残すか判断が要るものは退避分も残したまま衝突箇所を示して止まれ。`--head` 指定時は取り込むな
  - `${CLAUDE_SKILL_DIR}/references/body.md` を Read して本文を書け
  - reviewer も `--draft` も無く、`reviewer_choices` が空でなく、付けない運用の明記も無ければ、`reviewer_choices` と「指定しない」から選ばせろ（空なら聞かずに reviewer 無しで作れ）。reviewer が付き、`confirm_body` が true なら、`--body-file` に渡す全文をそのまま会話に出し、質問文に「PR 本文の下書き」を含めた AskUserQuestion で承認を取ってから作れ
  - `mcp__nt-developer__pr_create` に `title`・`body`・`base`・`draft`・`reviewers`・`labels`（引数があればそれ、無ければ `labels`）・`attach`・`issues`（採用した Issue）を渡せ（`head` 指定時は `head` も）。push・作成・Issue の紐付けはツールがやる。紐付けに失敗したと返ったら、返った知らせに従ってマージまで続けろ
  - `env_keys` / `env_files` があれば、報告の最後に「このPRは env / 環境変数の変更を含みます。チームに共有してください」と添えろ（チャットツール 等へは送るな）
  - reviewer 無しで Draft でもなければ、`pr_create` が CI を裏で待ち、結果とマージ前の手順を次の入力で届ける。届くまでマージせず、届いた手順でマージまで進めろ。届かないまま次の入力が来たら、`gh pr checks` で CI が全部終わっているときだけ `mcp__nt-developer__ci_wait` で待ち直せ
- 本文・タイトルの修正を頼まれたら範囲を確かめてから直せ（疑問形を全面書き換えの指示と決めつけるな）
