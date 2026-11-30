# 提案カテゴリと判定基準

「開発向け」に ✓ の付いた分類は、軽くするとき一覧の後ろに並べる。

| カテゴリ | 開発向け | 提案条件 |
|---|---|---|
| plugin (nt-tools)（作者モードのみ） |  | 「explorer 並列調査」で nt-tools 側 explorer が報告したプラグインのうち、インストール済みの plugin に無く、調査のシグナルと合致するもの |
| nt-tools ノウハウ（利用者モードのみ） |  | nt-tools 側 explorer の調査結果と、ユーザー環境側 explorer（`claude-config` / `local-repos`）の現状を突き合わせ、手元に無くて有益そうな個別の仕組みを列挙する。プラグイン単位ではなく「この mod」「この workflow パターン」「このセットアップ手順」単位で拾え |
| 運用ノウハウ（考え方）（作者モード・利用者モードの両方） |  | nt-tools 側の思想パターンのうち `~/.claude/CLAUDE.md` に無いものを列挙する。各 repo の `CLAUDE.md` や `.claude/` に置かれたルールは対象にするな。実装物を伴わない「なぜその運用にしているか」の考え方が対象 |
| plugin (公式) |  | 公式 marketplace に該当があり、ユーザーの行動シグナルと合致するもの。自動実行の仕組みは hook の上位互換の mod を前提にし、hook を作る公式 plugin は出すな |
| MCP |  | セッション履歴で関連ツールの利用や言及があるが `claude mcp list` に無い（nt-tools 側 explorer が報告した同梱 MCP を含めて判定しろ） |
| mod | ✓ | nt-tools 側 explorer が報告した mod のうち、提供元プラグインが未導入で、ユーザーの行動シグナルや CLAUDE.md のルールと合致するもの。利用者モードでは棚卸し表示フォーマット（3択なし）で提示しろ |
| subagent | ✓ | セッション履歴で重い grep / 多ファイル Read を頻繁にやっているが subagent 委譲が無い。nt-tools 側 explorer が報告した agent から合致するものを出せ。利用者モードでは棚卸し表示フォーマット（3択なし）で提示しろ |
| workflow | ✓ | セッション履歴で「複数並列の独立タスク」が頻発しているが Workflow tool 未利用 |
| セットアップ |  | 「疎通確認ベースの追加調査」で未導入と判定されたセットアップのジョブ。launchd / systemd に登録するジョブなら「用語の説明」の launchd / systemd を添えろ。nt-tools 側 explorer が報告した注意書き（トークン消費等）は添えろ。何を記録・実行して何をしてくれるのかを具体的にイメージできる言い方で説明しろ |
| plugin 化候補（作者モードのみ） | ✓ | `~/.claude/skills/` 配下に独自 skill があり、汎用性がありそうで nt-tools に同名が無い。利用者モードでは棚卸し報告の対象にもしない |
| repo clone | ✓ | `checkup_gaps` の `repoClone` に出た repo |
| MCP 認証 |  | `checkup_gaps` の `mcpAuth` に出たサーバー。`unsetEnv` の環境変数を、ユーザーのシェル設定ファイルに設定するよう案内しろ |
| local-skill-collision | ✓ | `checkup_gaps` の `localSkillCollision` に出た skill。ローカル優先でプラグイン版が無効化されている旨を伝え、ローカル skill の削除を提案する |
| mcp-scope-duplicate | ✓ | `checkup_gaps` の `mcpScopeDuplicate` に出たサーバー。`claude mcp remove <name> -s user` での削除を提案する |
| 未導入のコマンド | ✓ | `checkup_gaps` の `missingCommands` に出たコマンド。`usedBy`（何に使うか）を添え、`install` のコマンドでの導入を提案する |

## 用語の説明

一覧の項目名・一言説明に次の用語が出るときは、その用語の説明を1行添えろ。

| 用語 | 説明 |
|---|---|
| CLAUDE.md | Claude Code が会話のたびに必ず読み込む、ルールを書いたファイル |
| mod | プラグインに入っていて、特定のタイミングで自動実行される小さなプログラム |
| workflow | 複数のサブエージェントを決まった手順で連携させる仕組み |
| launchd | Mac 自身が決まった時刻やログイン時にプログラムを起動する、OS 標準の仕組み |
| systemd | Linux 自身が決まった時刻やログイン時にプログラムを起動する、OS 標準の仕組み（launchd の Linux 版） |
