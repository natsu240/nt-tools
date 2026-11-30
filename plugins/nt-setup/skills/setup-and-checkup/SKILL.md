---
name: setup-and-checkup
description: Claude Code の環境セットアップ・設定チェックをするときに起動しろ。
effort: low
---

# /setup-and-checkup — Claude Code 環境セットアップ・定期チェックアップ支援

ユーザーの Claude Code 環境を対話的に整える。初回セットアップだけでなく、しばらく運用したあとの見直し・メンテナンスにも使える。現状と作業履歴を並列で調査し、ギャップを 1 つずつ提案して同意の上で適用する。

## nt-tools リポジトリ

- GitHub リポジトリ: `natsu240/nt-tools`（以下 `NT_TOOLS_REPO`）

nt-tools に何が入っているか（プラグイン・skill・mod・agent・MCP・launchd / systemd のジョブ・必要な権限）をこの SKILL.md に書くな。実行のたびに `NT_TOOLS_REPO` を読んで集めろ。

## 道具が無いとき

プラグインを入れていない・nt-developer が無い環境では、無い道具を次のとおり埋めて進めろ。

- この SKILL.md を GitHub のリンク（またはそれを貼ったメッセージ）から読んで実行しているなら、`${CLAUDE_SKILL_DIR}/references/<ファイル名>` は `gh api "repos/<NT_TOOLS_REPO>/contents/plugins/nt-setup/skills/setup-and-checkup/references/<ファイル名>" --jq '.content' | base64 -d` で読め（`NT_TOOLS_REPO` はプライベートなので WebFetch では読めない）
- `subagent_type: nt-developer:explorer` が無ければ、`subagent_type` を省いた普通のサブエージェントに同じテーマ・同じ報告項目で調べさせろ
- `mcp__nt-setup__checkup_gaps` が無ければ、直近30日の自分のコミット数だけを `CLONE_DIR` 配下の各リポジトリで自分で数え、そこから出るカテゴリ（repo clone・MCP 認証・local-skill-collision・mcp-scope-duplicate・未導入のコマンド）を出すな
- `nt-developer:otel-analysis` が無ければ OTel の調査を飛ばせ
- 「適用と検証」で委譲先の skill が無ければ、提供元プラグインのインストールが要ると伝えて次の提案へ進め

## 設計思想

- 最初に `${CLAUDE_SKILL_DIR}/references/prohibitions.md` を読み、守れ
- やっている作業の種類で「できること」をゲートするな。capability は全部提示しろ。Step 5 では行動シグナル（セッション履歴・関与 repo・MCP 接続状況）を主軸に提案しろ。「コードを書かないなら plugin は1つで十分」のような決め打ちをするな
- 提案は中立トーンで。「こういうやり方もあります」と例示し、入れる / カスタマイズ / スキップの 3 択でユーザーに選ばせろ（AskUserQuestion の `metadata.source` に `nt-setup:setup-and-checkup` を入れろ）。特定の個人名を出す帰属表現（誰の設定・実例かを名指しする言い方）は使うな
- nt-tools そのものの扱いは実行者が作者本人かどうかで変えろ（判定は Step 1 参照）。作者本人ならプラグイン単位でのインストールを気にせず提案してよい。作者以外なら、プラグインという単位ではなく中に入っている個別のノウハウ（skill / mod / workflow / script / setup 手順 / mcp 設定 / system prompt の書き方）を棚卸しして「使えそうです」と報告するだけに留め、ユーザーが興味を示してから初めて具体的な導入方法（そのまま plugin install するか自作するか）を提示しろ
- 既に入っているものは新規導入として提案するな。Step 3 の調査結果と差分を取り、未導入のものだけ Step 5 で出せ。導入済みでも壊れている・古いと確認できたものは修復として提案してよい
- 公式 plugin を再発明するな。`claude-plugins-official` に既存の機能があれば、まずそちらを案内しろ
- 破壊的操作は必ず事前確認。シェル設定ファイルへの追記・`claude mcp add`・`/plugin install` 等は、実行コマンドを diff or 全文で見せて承認を取ってから走らせろ

## Step 1 — 実行者判定と同意の取得

`NT_TOOLS_REPO` に実行者自身のコミットがあるかを GitHub の login で判定しろ（`git config user.email` では noreply アドレスのコミットを拾えない）。1 件でも返れば 作者モード だ。返らない・コマンドが失敗した場合は 利用者モード として扱え（判定に迷ったら安全側 = 利用者モードに倒せ）。

```bash
LOGIN="$(gh api user --jq .login)"
gh api "repos/<NT_TOOLS_REPO>/commits?author=${LOGIN}&per_page=1" --jq '.[0].sha' 2>/dev/null
```

- 作者モード: Step 4 の `plugin (nt-tools)` カテゴリはプラグイン単位でのインストール提案として扱ってよい
- 利用者モード: Step 4 の `plugin (nt-tools)` カテゴリは「nt-tools ノウハウ」棚卸しに切り替えろ。プラグインそのものを「入れませんか」と勧めるな（詳細は Step 4・Step 5 参照）

続けてユーザーに以下を 1 メッセージで伝えて同意を取れ。コードを書かない人にも通じるよう、専門用語やその説明を足すな（用語の説明は `${CLAUDE_SKILL_DIR}/references/categories.md` の「用語の説明」節に置く）:

> これからあなたの Claude Code の使い方を見て、入れると便利そうなものを1つずつ提案します。見るもの:
> - Claude の設定と、Claude に守らせているルール
> - このパソコンにある作業用のフォルダと、その中の Claude 向けの設定
> - 直近30日の Claude の使い方の傾向（どの機能をよく使っているか）
> - GitHub であなたが関わっているプロジェクト
> - Anthropic が公式に配っている追加機能の一覧（同じものを作り直さないため）
> - nt-tools に入っている仕組みと使い方のコツ
>
> 調べるだけで、設定やファイルは何も書き換えません。書き換えるときは1つずつ中身を見せて、OK をもらってからにします。調べるのに数分かかり、Claude の利用枠を少し使います。続けていい？

同意がなければここで止まれ。

## Step 2 — clone 先ディレクトリの自動検出と軽くするかの判定

「並列自動調査」の調査に使う repo の clone 先ディレクトリを特定しろ。`~` 直下で `.git` ディレクトリを多く含む候補ディレクトリ（`~/pj` / `~/projects` / `~/dev` / `~/repos` / `~/src` / `~/work` 等）を探し、最も git リポジトリを多く含むディレクトリを `CLONE_DIR` として採用しろ。どれも見つからなければ聞かずに `~/pj` にしろ。候補が僅差で複数あるときだけ「リポジトリはどこに clone していますか？（デフォルト: `~/pj`）」と一言聞け。

特定した `CLONE_DIR` を、以降「並列自動調査」の `local-repos` explorer、「ギャップ分析」の `plugin 化候補` カテゴリの判定、「plugin 化候補の踏み込み」節で使え。clone 先を固定パスで書くな。

続けて `mcp__nt-setup__checkup_gaps` を `cloneDir`（`CLONE_DIR`）で呼べ。返った差分（MCP 認証・mcp-scope-duplicate・local-skill-collision・repo clone・未導入のコマンド）は「ギャップ分析」で使え。`recentCommits.total`（直近30日の自分のコミット数）が0なら、以降を軽くする。軽くするかをユーザーに聞くな。軽くするときは次のとおりにしろ。出す分類は減らすな。

- 「explorer 並列調査」で local-repos を立てるな
- 「対話的提案」の一覧で、`categories.md` の「用語の説明」節に無い専門用語にも1行の説明を付け、`${CLAUDE_SKILL_DIR}/references/categories.md` で開発向けに印の付いた分類を後ろに並べろ

普段の作業の種類を本人に聞くな。「並列自動調査」の session-history 調査（直近30日のスキル・ツール利用傾向の集計）で機械的に把握しろ。

## Step 3 — 並列自動調査

### 3a. nt-tools の取得（explorer 起動前にメインで実行）

メイン Claude 側で `NT_TOOLS_REPO` の中身を `gh api` で直接読め。ローカルにファイルを作るな。

```bash
gh api "repos/<NT_TOOLS_REPO>/contents/README.md" --jq '.content' | base64 -d
gh api "repos/<NT_TOOLS_REPO>/contents/plugins" --jq '.[].name'
```

README.md からプラグイン一覧・各プラグインの用途を把握して、3b でどのプラグインを重点的に読ませるかの当たりをつけろ。個々の skill 名の収集は README.md に依存せず 3b の explorer に委ねろ。

### 3b. explorer 並列調査

`subagent_type: nt-developer:explorer` で以下を 1 メッセージで全部並列起動しろ（1 メッセージに Agent 呼び出しを並べる）。各 explorer のテーマは 1 つだけ。本数はユーザー環境側 3 本（軽くするときは local-repos を除く 2 本） + nt-tools 側 1 本だ。これより増やすな（待ち時間と利用枠が本数に比例する）。

ユーザー環境側

| explorer | テーマ | 抽出するもの |
|---|---|---|
| claude-config | `~/.claude/CLAUDE.md` / `~/.claude/settings.json` / `~/.claude/hooks/` / `~/.claude/agents/` / `~/.claude/skills/` / `~/.claude/workflows/`（あれば） を Read | CLAUDE.md のルール構成・カスタム hook/agent/skill/workflow の有無・名前一覧・`settings.json` のトップレベルキー一覧 |
| session-history | `~/.claude/projects/` 配下の直近 30 日の `.jsonl` を `mtime` でフィルタして集計（利用者モードでは本文を原文のまま引用するのは禁止、頻度のみ集計）。`Bash` で `find ~/.claude/projects -name '*.jsonl' -mtime -30 \| head -200` してファイル列挙し、必要なら `jq` で tool 名・skill 名を tally。作者モード限定で追加調査: 直近 30 日の会話ログから、公式ドキュメントや実際のコードを確認しないまま断定的な発言をして後で訂正した実例を最大 2 件探し、原文そのままではなく 1〜2 文に要約して報告しろ | 直近 30 日でよく呼ばれた skill / tool / MCP のトップ 10（コスト・モデル別傾向・作業パターンは 3c の `otel-analysis` 呼び出しに任せる）+ 作者モードのみ: 断定して後で訂正した実例の要約（最大2件） |
| local-repos | 「clone 先ディレクトリの自動検出と軽くするかの判定」で特定した `CLONE_DIR` 配下の repo 一覧 + 各 repo の `.claude/` 配下を Read | clone 済み repo + プロジェクトごとの Claude Code 設定内容 + 各 repo の owner が組織か個人か |

nt-tools 側（作者モード・利用者モード問わず常時実行）

全プラグインを 1 explorer にまとめて割り当て、`gh api "repos/<NT_TOOLS_REPO>/contents/plugins/<プラグイン名>/<パス>"` で配下のファイルを読ませろ（ローカルに clone させるな）。以下を報告させろ。

- 個別の仕組み単位（1 mod・1 skill・1 agent・1 setup 手順・1 MCP 設定 等）の一覧と、それぞれ何をしていて何が有益かの短い要約
- セットアップ系 skill（1つの skill が複数のジョブを持つなら、ジョブごと）に、その SKILL.md と参照先に書かれた「導入済みかどうかの確認方法」（記録ファイル・launchd / systemd / orca automations のジョブ名・疎通先等）と、提案時に伝えるべき注意書き（トークン消費等）
- README や各 skill の「設計思想」節から拾った、なぜその仕組みにしているかの思想パターン

並行してメイン Claude 側で以下も実行しろ（explorer に渡せないので）:

- `claude mcp list` を Bash で → 接続中の MCP 一覧
- `cat ~/.claude/plugins/installed_plugins.json` または `/plugin` 状態 → インストール済み plugin
- `WebFetch` で `https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/.claude-plugin/marketplace.json` → 公式 plugin 在庫（再発明回避用）

### 3c. 疎通確認ベースの追加調査（メイン Claude 側）

- OTel 疎通確認: `curl -fsS --max-time 2 http://localhost:9200 -o /dev/null` で Elasticsearch に疎通できるか確認しろ。成功したら Skill ツールで `nt-developer:otel-analysis` を呼び出し、「setup-and-checkup の提案材料にするため、直近 30 日でよく使われている skill / tool / MCP、モデル別・実行元別のコスト傾向、繰り返し発生している作業パターン（自動化や skill 化の余地があるもの）を教えて」と依頼しろ。この skill はバックグラウンドで走るので、結果は完了通知として後から届く。届いてから Step 4 のギャップ分析に使え
- セットアップ済みかの確認: 3b の nt-tools 側 explorer が報告した「導入済みかどうかの確認方法」を、セットアップのジョブごとにそのまま実行しろ。launchd のジョブは `launchctl list`、systemd のジョブは `systemctl --user list-timers --all` と `systemctl --user list-unit-files 'claude-*'`、orca automations のジョブは `orca automations list` で見ろ

すべての結果が揃ったら Step 4 へ。

## Step 4 — ギャップ分析

収集したシグナルを `${CLAUDE_SKILL_DIR}/references/categories.md` の提案条件と照合し、未導入で「入れる価値がありそうなもの」をカテゴリ別に列挙しろ。

作者モードでは、列挙した候補ごとに `NT_TOOLS_REPO` で過去に削除・却下した記録を探せ。候補の名前と、その仕組みの種類を指す語（言語サーバーなら `LSP` のように個々の名前でなく分類の語）で検索し、見つかった Issue・コミットの本文を読め。その分類全体を採らないと決めた記録（理由が分類全体に当てはまるもの）か、候補と同じ仕組みを消した記録のときだけ、候補を一覧から外せ。1つの仕組みを個別に消しただけの記録では、同じ分類の別の候補を外すな。

```bash
gh search issues --repo <NT_TOOLS_REPO> --state closed "<語>" --json number,title
gh search commits --repo <NT_TOOLS_REPO> "<語>" --json commit --jq '.[].commit.message|split("\n")[0]'
```

## Step 5 — 対話的提案

Step 4 の結果を全項目まとめてテーブル形式で一覧表示しろ（列: 項目名／一言で何をするか／なぜおすすめか）。一覧を出したらそこで一旦区切れ。こちらから「気になるものはありますか？」等と重ねて問いかけたり、上位のものを続けて深堀りしたりするな。ユーザーが番号や名前で選んだときだけ、その項目について下の提示フォーマットで個別に詳細を出せ。

「なぜおすすめか」にツールの呼び出し回数などの集計値をそのまま書くな。使う人のどの作業がどう楽になるかを、集計値を知らない人に通じる言葉で書け。

### 提示フォーマット（各提案ごと）

原則: nt-tools 固有の仕組み（そのまま使うにはプラグインのインストールが要るもの）を提案するときは、利用者モードでは常に下の棚卸し表示フォーマットを使う。対象カテゴリは `plugin (nt-tools)` / `mod` / `subagent` だ（`plugin (nt-tools)` は利用者モードでは「nt-tools ノウハウ」という名前で提示される）。

上記の対象カテゴリ以外（作者モードの `plugin (nt-tools)` を含む）は以下のとおり:

- 何をするか（1〜2 文）
- なぜおすすめか（Step 3 で見たどのシグナルから来た提案かを明示）
- 作者モード限定: 事実確認のルールに関わる提案で、session-history explorer が断定して後で訂正した実例を見つけていれば「実際にこういう場面がありました: 〈要約〉」を添える。利用者モードでは引き続き頻度集計のみ使え
- 具体的に入る内容（コマンド / コードスニペット / 設定ファイル全文を見せる）
- 3 択: 入れる / カスタマイズ（中身を編集してから入れる）/ スキップ

上記の対象カテゴリのうち利用者モードで提示されるもの（`nt-tools ノウハウ` / `mod` / `subagent`）は報告に留めろ。3 択は出すな:

- 何のノウハウか（1〜2 文。nt-tools のどの plugin・ファイルに実装されているかを明示）
- なぜ使えそうか（Step 3 で見つかったユーザー側のギャップ）
- ここで一旦止めろ。ユーザーが興味を示したら初めて次の 2 択を出せ:
  - nt-tools をそのまま `claude plugin install <plugin名>@nt-tools` で使う
  - 該当ファイルを参考に自分の環境（`~/.claude/hooks/` 等）に同等の仕組みを自作する（選んだら Step 6 の適用フローに合流）

「運用ノウハウ（考え方）」カテゴリは作者モード・利用者モードで表示形式を分けろ:

- 作者モード: 自分の `~/.claude/CLAUDE.md` へ横展開する提案として、他の対象カテゴリ以外と同じ3択（入れる/カスタマイズ/スキップ）で提示してよい
- 利用者モード: 他の nt-tools 固有カテゴリと同じ棚卸し報告のみに留めろ。3 択は出すな。ユーザーが興味を示したら「あなたの環境にも取り入れてみますか」に反応があった場合だけ、Step 6 の「自作する」導線へ合流する 2 択（自作する / スキップ）を出せ

特定の個人名を出す帰属表現は使うな。

専門用語やあまり馴染みのない仕組みの説明は、「〜ができるようになる」という抽象的な効能の羅列でなく、何を記録・集計して、それを使って何をしてくれるのかを具体的にイメージできる書き方をしろ。

## Step 6 — 適用と検証

ユーザーが「入れる」または「カスタマイズ」を選んだ提案（利用者モードの「nt-tools ノウハウ」で「そのまま plugin install」または「自作する」を選んだ場合も含む）について、以下の順で実行しろ:

- diff 提示: ファイル編集が伴うものは Edit ツールで差分を見せる前に「これで書きますね」と明示
- 書き換え or コマンド実行: 同意があれば実行
- 検証:
  - シェル設定ファイルへの追記 → 設定の再読み込みを案内（ユーザーが自分で実行）+ 追加した関数・変数が効いているか確認案内
  - MCP 追加 → `claude mcp list` で接続確認
  - plugin install → `/plugin` で確認
  - mod・hook 追加 → 該当コマンドを 1 回試して block されるか確認
  - セットアップに委譲する提案 → この skill 側で手順を重複実装するな。Skill ツールで該当 skill を（ジョブを持つ skill ならジョブ名を引数にして）起動し、以降の対話（前提条件確認・ユーザーへの設定聞取り・確認プロンプト・検証）はその skill に委ねろ
- 次の提案へ

途中でユーザーが「もういい」「あとは自分でやる」と言ったら即停止しろ。残りは TODO リスト形式で出力して終わり。

## plugin 化候補の踏み込み

Step 5 で「あなたの独自 skill X は nt-tools に上げると全プロジェクトで使えます」と提案し、ユーザーが同意したら以下を提案しろ:

- `NT_TOOLS_REPO` を `CLONE_DIR` 配下へ clone（既にあれば使う）
- 該当 skill を適切なプラグインの `skills/` 配下にコピー
- 以降のブランチ・バージョン・PR の手順は、clone した nt-tools の `CLAUDE.md` の運用ルールに従え
