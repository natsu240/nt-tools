# shellcheck shell=bash
# GitHub・Gmail・カレンダーで自分宛ての出来事が起きたら、Haiku が緊急かを判定し、緊急のときだけ Opus が読んで bot のチャットに知らせる（Orca の bot がイベントで起動）
FILES=(
  "urgent-notify.sh|~/.claude/scripts/urgent-notify.sh|755"
  "urgent-notify-prompt.md|~/.claude/scripts/urgent-notify-prompt.md|644"
)
REQUIRED=(BOT GOOGLE_EMAIL)
DEFAULTS=("BOT=personal-assistant" "DEPENDABOT_REPOS=")

URGENT_FORBID="GitHub・メール・カレンダー・ドキュメントに書き込むな。\`orca bot reply\` を使うな。"

# 改行区切りの --on の条件。Dependabot の PR は app の操作で github.pr_opened が起きないので、同じリポジトリのセキュリティアラートで起こす。
urgent_rules() {
  local email
  email="$(val GOOGLE_EMAIL)"
  printf '%s\n' "github.mentioned" "github.assigned" \
    "gmail.new_email to=$email account=$email" "calendar.starting_soon before=1440 account=$email"
  [[ -z "$(val DEPENDABOT_REPOS)" ]] || printf '%s\n' "github.security_alert in=$(val DEPENDABOT_REPOS)"
}

job_register() {
  local script="$HOME/.claude/scripts/urgent-notify.sh" event="$HOME/.claude/state/urgent-notify/event-<今の日時を数字だけで>.txt"
  register_bot urgent-notify "$(val BOT)" \
    "この回を起こした出来事が緊急かを、出来事の中身だけで判定しろ。予定は文面だけで準備が要るか読み取れないと決めず、\`orca calendar get <予定の ID>\` で説明文と参加者を読み、説明にリンクや案件名があれば 各ツールで中身を確かめてから判定しろ。緊急とするのは、持ち主にメンションか To が付いた依頼・催促、期限が今日〜明後日のもの、今日・明日に迫った予定で準備が要るもの、github.security_alert だ。CI・デプロイの失敗、会議の何分前という通知、持ち主宛てでないもの、宣伝・自動送信のメールは緊急でない。緊急でなければ最後のメッセージを NO_REPLY の1語だけにして終われ。理由や判定を書くな。緊急なら、出来事の中身（Orca が付けた行と引用の全部）を省かず変えずに Write ツールで \`$event\` に書け。出来事の中身を Bash のコマンドに入れるな。次に \`bash $script <書いたファイルのパス>\` だけを、Bash ツールの timeout を 600000 にして1回だけ実行しろ。出力が空なら最後のメッセージを NO_REPLY の1語だけにして終われ。理由や判定を書くな。空でなければ出力をそのまま最後のメッセージに書いて終われ。ユーザーには何も聞くな。" \
    "$(urgent_rules)" "" "--model haiku --effort low" "chat" "$URGENT_FORBID"
}

job_uninstall() {
  [[ -n "$DRY_REGISTER" ]] || orca_remove_by_name urgent-notify
}
