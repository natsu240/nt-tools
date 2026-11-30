---
name: code-style-cicd
description: GitHub Actions 等の CI/CD ワークフローを書く・編集する前に起動しろ。
---

# CI/CD の規約

- 必須チェックにした workflow のトリガーを `on.pull_request.paths` で絞るな（走らない PR はチェックが待ちのままマージできなくなる）。ジョブの中で差分を見て絞れ
- `dorny/paths-filter` のフィルタで `!` の除外を使うなら `predicate-quantifier: 'some-with-excludes'` を付けろ（既定の `some` では除外が効かず、除外したつもりのファイルにも一致する）
- 衝突しうる本番デプロイの workflow 同士は `concurrency: { group: <共通名>, cancel-in-progress: false }` で直列化しろ
- `runs-on` に `ubuntu-latest` を使うな。最新 LTS の版（`ubuntu-XX.04` / `ubuntu-XX.04-arm`）を明示しろ（`latest` は移行期間中に版が混ざり結果がぶれる）
