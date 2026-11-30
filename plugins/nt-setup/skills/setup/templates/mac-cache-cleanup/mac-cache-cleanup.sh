#!/bin/bash
# uv・npm・Homebrew のキャッシュ、7日以上使っていない Podman イメージ、古いアプリ更新ファイル、zsh の .zcompdump の書きかけ、Claude Code の旧版を消す。launchd で毎日3時に実行される。
set -uo pipefail

# launchd は最小限の PATH で起動するので、各ツールのインストール先を自分で並べる。
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

LOG_FILE="$HOME/.claude/scripts/mac-cache-cleanup.log"

log() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG_FILE"
}

run() {
    local label=$1
    shift
    if "$@" >/dev/null 2>&1; then
        log "完了: $label"
    else
        log "失敗: $label"
    fi
}

CLAUDE_DIR="$HOME/.local/share/claude"
CLAUDE_VERSIONS="$CLAUDE_DIR/versions"
CLAUDE_KEEP_LATEST=3

# 版番号の名前のものを古い順に並べる。
claude_versions() {
    local path name
    for path in "$CLAUDE_VERSIONS"/*; do
        name=${path##*/}
        [[ $name =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && echo "$name"
    done | sort -t. -k1,1n -k2,2n -k3,3n
}

# stable に写した版・~/.local/bin/claude のリンク先・起動中のプロセスの版・新しい版を残し、残りを消す。
clean_claude_versions() {
    [[ -d $CLAUDE_VERSIONS ]] || return 0
    local keep link v removed=0
    keep=$(cat "$CLAUDE_DIR/stable/version" 2>/dev/null)
    link=$(readlink "$HOME/.local/bin/claude" 2>/dev/null)
    [[ $link == "$CLAUDE_VERSIONS"/* ]] && keep+=$'\n'"${link#"$CLAUDE_VERSIONS"/}"
    keep+=$'\n'$(lsof -a -d txt -Fn -u "$(id -u)" 2>/dev/null | grep -oE "^n$CLAUDE_VERSIONS/[0-9.]+$" | sed "s|.*/||")
    keep+=$'\n'$(claude_versions | tail -n "$CLAUDE_KEEP_LATEST")
    for v in $(claude_versions); do
        grep -qxF "$v" <<< "$keep" && continue
        rm -rf "${CLAUDE_VERSIONS:?}/$v" && removed=$((removed + 1))
    done
    log "完了: Claude Code の旧版 ${removed} 件削除"
}

log "開始 空き容量 $(df -h /System/Volumes/Data | awk 'NR==2 {print $4}')"

# uvx で常駐している MCP サーバーがキャッシュのロックを握り続けるので、待たずに諦めて次回に回す。
UV_LOCK_TIMEOUT=10 run "uv cache prune" uv cache prune

if podman info >/dev/null 2>&1; then
    run "podman image prune" podman image prune -a -f --filter until=168h
else
    log "スキップ: Podman が動いていない"
fi

run "npm cache clean" npm cache clean --force
run "brew cleanup" brew cleanup --prune=all

# 導入中・更新中のファイルを消さないよう、1日以上触られていないものに絞る。
run "アプリ更新ファイル" find "$HOME/Library/Caches" -maxdepth 1 \( -name '*-updater' -o -name '*.ShipIt' -o -name 'us.zoom.updater' \) -mtime +1 -exec rm -rf {} +
# zsh の compinit は .zcompdump.<ホスト名>.<pid> に書いてから差し替えるため、書き込み中に zsh が終わると残る。
run "zcompdump の書きかけ" find -E "$HOME" -maxdepth 1 -type f -regex '.*/\.zcompdump\..+\.[0-9]+' -mtime +1 -delete

clean_claude_versions

log "終了 空き容量 $(df -h /System/Volumes/Data | awk 'NR==2 {print $4}')"
