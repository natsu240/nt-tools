---
name: code-style-cdk
description: AWS CDKのコードを書く・編集する前に起動しろ。
---

# AWS CDK の規約

`cdk synth` / デプロイが落ちたら `${CLAUDE_SKILL_DIR}/references/cdk-troubleshooting.md` でエラー名から原因を引け。

## データを壊す操作

- Construct の ID を変える・移すとリソースが作り直され、DB・バケットの中身が消える。デプロイ前に必ず `cdk diff` を読み、置換（replace）が無いか確かめろ
- 中身のあるバケットを消せるようにするなら `removalPolicy: DESTROY` と `autoDeleteObjects: true` を両方指定しろ
- スタック間参照を消すときは2回に分けてデプロイしろ（1回目で参照側の import を消して export 側に `this.exportValue()` を足し、2回目で `exportValue()` を消す）
- `UPDATE_ROLLBACK_FAILED` は `cdk rollback $STACK` で戻せ。特定リソースが原因なら `--orphan <LogicalId>` で切り離せ

## 書き終えたら

`aws-iac-mcp-server` があれば、`cdk synth` のテンプレートを `validate_cloudformation_template` と `check_cloudformation_template_compliance` で検証しろ。
