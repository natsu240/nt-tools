# shellcheck shell=bash
# uv・npm・Homebrew のキャッシュと古い Podman イメージ・アプリ更新ファイル・Claude Code の旧版を毎日3時に消す
FILES=("mac-cache-cleanup.sh|~/.claude/scripts/mac-cache-cleanup.sh|755")
LAUNCHD_PLIST="com.claude.mac-cache-cleanup.plist"
