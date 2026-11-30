# Orca のセットアップスクリプトを登録する

依存パッケージ（`node_modules` / `vendor`）や `.env` を持つリポジトリは、ワークツリーを作った直後にそれらを用意しないと作業できない。Orca のリポジトリごとのセットアップスクリプトの枠へ登録しろ。

- 値を書き込む CLI は無い。実体は `~/Library/Application Support/orca/profiles/local-default/orca-data.json` の `repos[].hookSettings.scripts` だが、Orca を起動したまま直接編集するな（起動中はメモリ上の状態が正で、次の保存で編集が消える）

1. nt-developer の `references/orca-worktree-setup.sh` を対象リポジトリの `scripts/orca-worktree-setup.sh` としてコピーし、`COPY_FROM_MAIN` と `INSTALL_TARGETS` をそのリポジトリに合わせて書き換えてコミットしろ
2. Orca アプリでそのリポジトリの設定を開き、セットアップスクリプトの欄に `bash scripts/orca-worktree-setup.sh` の1行だけを入れろ（設定欄は Git 管理外なので、実体はリポジトリ側に置け）
3. `orca repo show --repo path:<絶対パス> --json` の `hookSettings.scripts.setup` に値が入ったことを確認しろ

- 用意が必要なもの（本体からコピーする Git 管理外ファイル・依存インストールを走らせるディレクトリ）は対象リポジトリの `CLAUDE.local.md` を読め。書いていなければユーザーに確認し、そこへ追記しろ
- Docker で開発環境を立てるリポジトリでは、依存インストールをホスト側で走らせるな（コンテナ内のボリュームが実体だ）
