#!/usr/bin/env bash
# Claude Code の新バージョンを要約して Discord へ送る orca automations のジョブ。precheck は新着があるときだけ 0 を返し、start は claude への指示文を出し、finish は記録を進めて送る。
#
# **Discord Webhook URL をログに出すな。**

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
DISCORD_CONTENT_LIMIT=2000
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

webhook_url() {
    jq -r '.discord_webhook_url // empty' "$CONFIG_FILE" 2>/dev/null || true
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

# claude を経由せず curl だけで送る。認証切れで claude が起動できないときでも届く。
notify_giveup_to_discord() {
    local version=$1 payload
    payload="$(jq -n --arg content "Claude Code ${version} がリリースされましたが、要約の生成に${MAX_CONSECUTIVE_FAILURES}回続けて失敗したため本文を送れませんでした。" '{content: $content}')"
    if curl -s -o /dev/null --max-time 30 -X POST -H 'Content-Type: application/json' --data-binary @- "$(webhook_url)" <<<"$payload"; then
        log "要約を諦めたことを Discord へ通知した"
    else
        log "要約を諦めたことの Discord への通知にも失敗した"
    fi
}

# 見出し付きの全文を、行の途中で切らずに上限文字数以内の通に詰めて1通ずつの JSON にする。
build_discord_messages() {
    jq -c -n --rawfile summary "$SUMMARY_FILE" \
        --arg title "### Claude Code $1" \
        --argjson limit "$DISCORD_CONTENT_LIMIT" '
        ($title + "\n\n" + $summary)
        | split("\n")
        | map(if length > $limit then [range(0; length; $limit) as $i | .[$i:$i + $limit]] else [.] end)
        | add
        | reduce .[] as $line ([];
            if length > 0 and ((.[-1] | length) + 1 + ($line | length)) <= $limit
            then .[-1] += "\n" + $line
            else . + [$line]
            end)
        | map(gsub("^\n+|\n+$"; "") | select(length > 0))
        | .[]
        | {content: .}'
}

send_summary_to_discord() {
    local version=$1 messages http_code message index=0 url
    url="$(webhook_url)"
    if ! messages="$(build_discord_messages "$version")" || [[ -z "$messages" ]]; then
        log "Discord へ送るメッセージを組み立てられなかった"
        return 1
    fi
    while IFS= read -r message; do
        index=$((index + 1))
        # Webhook の連投制限（HTTP 429）を避ける。
        [[ "$index" -eq 1 ]] || sleep 1
        http_code="$(curl -s --max-time 30 -o /dev/null -w '%{http_code}' \
            -X POST -H 'Content-Type: application/json' --data-binary @- "$url" <<<"$message" || true)"
        if [[ "$http_code" != "204" && "$http_code" != "200" ]]; then
            log "Discord への送信に失敗した（${index}通目・HTTP ${http_code}）"
            return 1
        fi
    done <<<"$messages"
    log "Discord へ ${index} 通送った"
}

cmd_precheck() {
    local latest last failures pending_at
    is_quiet_hour && exit 1
    [[ -f "$CONFIG_FILE" && -n "$(webhook_url)" ]] || exit 1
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
        notify_giveup_to_discord "$latest"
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
    if [[ "$status" == ok && -s "$SUMMARY_FILE" ]] && send_summary_to_discord "$pending"; then
        update_state --arg v "$pending" '.last_seen_version = $v | .consecutive_failures = 0 | .last_checked_at = $now | del(.pending_version, .pending_at_epoch)'
        log "完了: ${pending} を Discord へ通知した"
        echo "完了: ${pending} を Discord へ通知した"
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
