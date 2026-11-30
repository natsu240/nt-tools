#!/bin/bash
# 引数をそのまま docker compose に渡す。

set -euo pipefail

exec docker compose -f "$HOME/.claude/otel/compose.yaml" "$@"
