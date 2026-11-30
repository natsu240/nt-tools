#!/usr/bin/env bash
# Claude Code の新バージョンを要約して Orca の bot へ送る orca automations のジョブ。precheck は新着があるときだけ 0 を返し、start は claude への指示文を出し、finish は記録を進めて送る。

set -euo pipefail
# bash 5.2 以降は置き換え後の文字列の & を一致した文字列に化けさせる。
shopt -u patsub_replacement 2>/dev/null || true

export TZ=Asia/Tokyo
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

SCRIPT_PATH="$HOME/.claude/scripts/version-upgrade-notify.sh"
CONFIG_FILE="${VERSION_NOTIFY_CONFIG:-$HOME/.claude/version-upgrade-notify.json}"
STATE_DIR="$HOME/.claude/state/version-upgrade-notify"
LOG_DIR="$STATE_DIR/logs"
STATE_FILE="$STATE_DIR/state.json"
PROMPT_TEMPLATE="${VERSION_NOTIFY_PROMPT:-$HOME/.claude/scripts/version-upgrade-notify-prompt.md}"
SUMMARY_FILE="$STATE_DIR/summary.md"
INTERESTS_FILE="$HOME/.claude/scripts/version-upgrade-notify-interests.md"
CHANGELOG_URL="https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md"
# 同じ失敗を毎回繰り返してトークンを使い続けないための打ち切り回数。
MAX_CONSECUTIVE_FAILURES=3
# start から finish までの上限。これを過ぎた実行中の印は、落ちた実行の残りとみなす。
PENDING_TTL_SECONDS=$((2 * 60 * 60))
LOG_RETENTION_DAYS=30

LOG_FILE="$LOG_DIR/$(date '+%Y%m%d').log"

log() {
    mkdir -p "$LOG_DIR"
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG_FILE"
}

# 好みを聞いていなくても setup は空の写しを置くので、中身の有無で決める。
interests_file() {
    if grep -q '[^[:space:]]' "$INTERESTS_FILE" 2>/dev/null; then
        echo "$INTERESTS_FILE"
        return
    fi
    echo "（なし）"
}

state() {
    if [[ -f "$STATE_FILE" ]]; then
        jq -r --arg k "$1" '.[$k] // empty' "$STATE_FILE" 2>/dev/null || true
    fi
}

# 渡した jq の式で記録を書き換える。
update_state() {
    mkdir -p "$STATE_DIR"
    [[ -f "$STATE_FILE" ]] || printf '{}\n' > "$STATE_FILE"
    jq --arg now "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$@" "$STATE_FILE" > "${STATE_FILE}.tmp"
    mv "${STATE_FILE}.tmp" "$STATE_FILE"
}

notify_bot_name() {
    jq -r '.notify_bot // empty' "$CONFIG_FILE" 2>/dev/null || true
}

# 件名を引数で、本文を標準入力で受け、持ち主に知らせるよう Orca の bot に送る。
notify_bot() {
    orca orchestration send --to "bot:$(notify_bot_name)" --type escalation --subject "$1" --body-file - --json >/dev/null 2>&1
}

latest_version() {
    curl -s --max-time 15 "$CHANGELOG_URL" | grep -m 1 '^## ' | awk '{print $2}' || true
}

# 平日 2:00〜7:00 に claude を起動すると利用枠の5時間の区切りがその時刻起点になり、7:00 の session-warmup が効かなくなる。
is_quiet_hour() {
    local weekday hour
    read -r weekday hour <<<"$(date '+%u %H')"
    [[ "$weekday" -le 5 && "$hour" > "01" && "$hour" < "07" ]]
}

# claude を経由せずに送る。認証切れで claude が起動できないときでも届く。
notify_giveup() {
    local version=$1
    if notify_bot "Claude Code ${version} の要約の失敗" <<<"Claude Code ${version} がリリースされたが、要約の生成に${MAX_CONSECUTIVE_FAILURES}回続けて失敗したため本文を送れなかった。持ち主にそのまま知らせろ。"; then
        log "要約を諦めたことを bot へ通知した"
    else
        log "要約を諦めたことの bot への通知にも失敗した"
    fi
}

send_summary() {
    local version=$1
    if ! { printf '新しい Claude Code のリリースの要約だ。手を加えずにそのまま持ち主に知らせろ。\n\n### Claude Code %s\n\n' "$version"; cat "$SUMMARY_FILE"; } | notify_bot "Claude Code ${version} のリリース"; then
        log "bot への送信に失敗した"
        return 1
    fi
    log "bot へ送った"
}

cmd_precheck() {
    local latest last failures pending_at
    is_quiet_hour && exit 1
    [[ -n "$(notify_bot_name)" ]] || exit 1
    pending_at="$(state pending_at_epoch)"
    if [[ -n "$pending_at" ]]; then
        [[ $(( $(date +%s) - pending_at )) -ge $PENDING_TTL_SECONDS ]] || exit 1
        # finish まで辿り着かずに終わった回も失敗として数える。
        failures="$(state consecutive_failures)"
        update_state --argjson f "$(( ${failures:-0} + 1 ))" '.consecutive_failures = $f | del(.pending_version, .pending_at_epoch)'
        log "前回の実行が finish を呼ばずに終わったので失敗として数える"
    fi
    latest="$(latest_version)"
    last="$(state last_seen_version)"
    failures="$(state consecutive_failures)"
    # 取得に失敗した（ネットワーク断・CHANGELOG の形式の変更など）か、新着が無い。
    [[ -n "$latest" && "$latest" != "$last" ]] || exit 1
    if [[ "${failures:-0}" -ge "$MAX_CONSECUTIVE_FAILURES" ]]; then
        log "${MAX_CONSECUTIVE_FAILURES}回続けて失敗したため、この新着（${latest}）は諦めて記録だけ進める"
        notify_giveup "$latest"
        update_state --arg v "$latest" '.last_seen_version = $v | .consecutive_failures = 0 | .last_checked_at = $now'
        exit 1
    fi
    exit 0
}

cmd_start() {
    local latest last prompt
    latest="$(latest_version)"
    [[ -n "$latest" ]] || { echo "CHANGELOG を取得できなかった。何もせず終われ。"; exit 1; }
    last="$(state last_seen_version)"
    [[ "$latest" != "$last" ]] || { echo "新着が無い。何もせず終われ。"; exit 1; }
    update_state --arg v "$latest" --argjson at "$(date +%s)" '.pending_version = $v | .pending_at_epoch = $at'
    rm -f "$SUMMARY_FILE"
    find "$LOG_DIR" -name '*.log' -type f -mtime "+${LOG_RETENTION_DAYS}" -delete 2>/dev/null || true
    log "開始（${last:-<記録なし>} -> ${latest}）"
    prompt="$(cat "$PROMPT_TEMPLATE")"
    prompt="${prompt//__PREVIOUS_VERSION__/${last:-なし（初回セットアップ）}}"
    prompt="${prompt//__LATEST_VERSION__/$latest}"
    prompt="${prompt//__INTERESTS_FILE__/$(interests_file)}"
    prompt="${prompt//__SUMMARY_FILE__/$SUMMARY_FILE}"
    prompt="${prompt//__SCRIPT__/$SCRIPT_PATH}"
    printf '%s\n' "$prompt"
}

cmd_finish() {
    local status=${1:-} detail=${2:-} pending failures
    pending="$(state pending_version)"
    if [[ -z "$pending" ]]; then
        echo "start を実行していないため何もしない"
        exit 1
    fi
    failures="$(state consecutive_failures)"
    if [[ "$status" == ok && -s "$SUMMARY_FILE" ]] && send_summary "$pending"; then
        update_state --arg v "$pending" '.last_seen_version = $v | .consecutive_failures = 0 | .last_checked_at = $now | del(.pending_version, .pending_at_epoch)'
        log "完了: ${pending} を bot へ通知した"
        echo "完了: ${pending} を bot へ通知した"
        return 0
    fi
    [[ "$status" != ok || -s "$SUMMARY_FILE" ]] || detail="要約が書き出されていない"
    update_state --argjson f "$(( ${failures:-0} + 1 ))" '.consecutive_failures = $f | .last_checked_at = $now | del(.pending_version, .pending_at_epoch)'
    log "未完了: ${detail:-送信に失敗した}。記録は進めず次回に回す"
    echo "未完了: ${detail:-送信に失敗した}。記録は進めず次回に回す"
}

case "${1:-}" in
    precheck) cmd_precheck ;;
    start) cmd_start ;;
    finish) shift; cmd_finish "$@" ;;
    *) echo "使い方: version-upgrade-notify.sh precheck | start | finish ok|fail [<理由>]" >&2; exit 2 ;;
esac
