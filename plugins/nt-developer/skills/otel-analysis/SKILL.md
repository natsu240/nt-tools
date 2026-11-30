---
name: otel-analysis
description: Claude Code のトークン消費・作業履歴を調べる前に起動しろ。
allowed-tools: Agent, mcp__nt-developer__otel_search, mcp__nt-developer__session_read
---

# otel-analysis

依頼内容: $ARGUMENTS

- 過去の会話を探す・読み返すだけなら、自分で `otel_search` で探し、`session_read` に見つけたセッション ID を渡して読め。期間があれば `from` / `to` を渡せ
- 集計・分析（コスト・利用枠・ツールやサブエージェントの内訳・止められたツール呼び出し・作業の時系列の振り返り）は、`Agent` を `subagent_type: "nt-developer:otel-analyst"` で呼び、`prompt` に依頼内容を書いて任せろ。返ってきた結果をユーザーに簡潔に伝えろ
