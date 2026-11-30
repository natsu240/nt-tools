---
name: setup
description: launchd / systemd / orca automations の定期ジョブ（自動更新・掃除・監視・通知・OTel・自動レビュー等）をセットアップ・解除するときに起動しろ。
argument-hint: "[ジョブ名]"
effort: low
---

# 定期ジョブのセットアップ

対象: $ARGUMENTS

写し・置き換え・launchd（macOS）/ systemd のユーザー単位（Linux）/ orca automations への登録は `bash ${CLAUDE_SKILL_DIR}/scripts/setup.sh` がやる。手でテンプレートをコピー・置換するな。お前の仕事は値を埋めて1回呼ぶことだけだ。

## 進め方

この skill の手順で聞く AskUserQuestion には `metadata.source` に `nt-setup:setup` を入れろ。

- 対象が無ければ `setup.sh list`（ジョブ名と1行説明）の一覧を見せて選ばせろ
- `${CLAUDE_SKILL_DIR}/references/<ジョブ名>.md` を読み、前提を確かめろ。書いてある値は、既定値があれば既定値で、無ければローカルの設定・写し・リポジトリ・会話を自分で調べて埋めろ。調べても決まらない値だけ `AskUserQuestion` で1つずつ聞け
- 既に登録済みか（`~/.claude/state/nt-setup/<ジョブ名>.json` の有無。TASK_NAME を持つジョブは `<ジョブ名>@<TASK_NAME>.json`）を確かめ、あれば上書きしていいか聞け。保存済みの値は渡さなくても引き継がれる
- 登録する前に、何が起きるか（登録した瞬間に1回動くか・トークンを使うか・外へ送信するか）を伝えて承認を取れ
- `bash ${CLAUDE_SKILL_DIR}/scripts/setup.sh install <ジョブ名> <キー>=<値>...` を実行しろ。複数行の値はスクラッチパッドのファイルに書いて `<キー>=@<パス>` で渡せ
- エラーが出たら勝手に直さず、出力をそのまま報告しろ
- 解除を頼まれたら `setup.sh uninstall <ジョブ名>` を実行しろ（TASK_NAME を持つジョブは `TASK_NAME=<名前>` も渡せ）。記録・ログ・Keychain は消さないので、消すかは聞け

## シークレット

- トークン・パスワード等は値を会話・ログ・報告に出すな。置くのはユーザー自身にやらせろ
- macOS では Keychain に置かせろ。ユーザー自身に `security add-generic-password -a "$USER" -s "<サービス名>" -w` を打たせろ（入力欄に貼る）
- Linux では `~/.claude/secrets/<サービス名>` に値だけを書いた1行のファイルを置かせ、権限を 600（フォルダは 700）にさせろ

## orca automations のジョブ

- bot のジョブも含め、Orca が起動している間だけ動く。ウィンドウを閉じても動き、Cmd+Q で終了すると止まる。時刻起動で逃した回は720分以内なら起きたときに1回だけ走る。このことを伝えろ
- 登録すると、同じジョブの launchd の登録は外れる。記録ファイルは引き継ぐ
- 無人実行専用のトークン・OTel の `job=`・429 の待ち設定は付けられない（Orca がジョブごとの環境変数を渡せないため）
- テスト実行は `orca automations run <id>`、結果は `orca automations runs --id <id>` で見られる。手動実行では事前チェックが飛ぶ。本番の送信先に実際に届くことを伝えてから実行させろ

## bot のジョブ

`BOT=<bot のフォルダ名>` を渡したジョブは、その Orca の bot の automation として登録する（`BOT=` を渡すと今の orca automations に戻る）。`${CLAUDE_SKILL_DIR}/bots/<フォルダ名>/` に定義（`bot.sh` の bot 名・繋ぐ先・bot 専用の道具と `SOUL.md`）があれば定義の bot 名で、無ければ `BOT` をそのまま bot 名として登録する。既定で bot に登録するのは urgent-notify・tech-news・reply-length-watch（personal-assistant）だけだ。ほかのジョブに `BOT` を入れる前に、bot のチャットでそのジョブの指示文が使う MCP・skill（スプレッドシート・ブラウザ操作・チャットツール 等）が使えることを確かめ、使えなければ入れるな。bot は Orca の画面でしか作れないので、`setup.sh` が `ask: Orca に bot <名前> が無く` を出したら、その bot を `orca computer` で Orca の画面から作ってから `setup.sh sync` をやり直せ。

- 名前は `ask:` の行の bot 名にしろ。`ask:` ではなく「bot の一覧を取れなかった」なら、bot を作らずに Orca が起動しているかを確かめろ
- 定義のある bot は、SOUL.md に定義の `SOUL.md` を、繋ぐ先に `bot.sh` の `LINKED` と `LINKED_UNCHECKED` を使え。定義の無い bot の SOUL.md は、1行目に担当を書き、「bot の名前で外に書き込むな。`orca bot reply` を使わず、起動元へ返事をするな」と書け。担当はユーザーに聞け
- Who can ask は持ち主だけにし、権限は Full access のままにしろ
- GitHub を繋ぐ bot は、Orca GitHub アプリを対象のリポジトリの組織に入れさせろ。Google のアカウント・GitHub の組織とリポジトリは、押す前にユーザーに確認しろ。管理者の承認で止まったら、そこで止めてユーザーに相談しろ

定義の `SOUL.md`・`bot.sh` が bot の正本だ。sync は、bot の SOUL.md が前回書いた中身のままなら正本で書き換え、bot 専用の道具が足りなければ足す。SOUL.md・bot 名・繋ぐ先が正本と違う・道具がサインインしていないときは `ask:` で知らせる。

bot の SOUL.md を直接書き換えるな（hook が止める）。正本を変えるなら正本を直す PR を出し、bot の SOUL.md を正本に戻すなら `setup.sh reset-soul <bot のフォルダ名>` を実行しろ。

bot 宛ての automation は `--results-to none` で登録し、プロンプトの末尾で bot の名前での書き込みを禁じる。投稿は今のジョブと同じく持ち主の `gh` から出す。urgent-notify・tech-news・reply-length-watch は持ち主に知らせるジョブなので、bot のチャットへ結果を出して登録し、外への書き込みを禁じる。

## 写しの更新

nt-setup の mod がセッション開始時に `setup.sh sync` を走らせ、プラグインの更新でテンプレートが変わった写しを保存済みの値で書き直す。手で直した写しも上書きされる。

- プラグインの更新で増えたジョブは sync が登録せず、その知らせがユーザーの最初の入力に添えて届く
- 増えたジョブの知らせが来たら、ユーザーの依頼より先に「進め方」節の手順で登録しろ。登録するか・登録してよいかは聞くな。何が起きるかは登録した後に伝えろ
- ユーザーが登録しないと言ったら `setup.sh skip <ジョブ名>` を実行しろ（以後は知らせが来ない）
