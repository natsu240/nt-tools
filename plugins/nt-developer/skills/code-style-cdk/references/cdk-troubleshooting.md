# CDK のエラー対応表

出所: [aws/agent-toolkit-for-aws](https://github.com/aws/agent-toolkit-for-aws) の `aws-core` プラグイン同梱 `aws-cdk` skill（Apache-2.0）の抜粋訳。

| エラー | 原因 → 対処 |
|---|---|
| `DeployFailed` / `DeploymentError` | CDK が出すこのエラー自体は原因ではない。CloudFormation のイベントを見ろ: `aws cloudformation describe-stack-events --stack-name $STACK --query "StackEvents[?contains(ResourceStatus,'FAILED')]"` |
| `NoCredentials` / `ExpiredToken` / `AssumeRoleFailed` | SSO の期限切れ、スタックの `env` 未指定、`sts:AssumeRole` 権限不足。`aws sts get-caller-identity` と `cdk doctor` で切り分けろ |
| アセット関連（`CannotFindAsset` / `FailedToBundleAsset` / `AssetBuildFailed` / `AssetPublishFailed`） | パスの誤り、Docker 未起動、bootstrap バケットの権限不足。パスは `path.join(__dirname, ...)` で組め |
| `AppRequired` | `cdk.json` に `"app": "npx tsx bin/my-app.ts"` を書け |
| `AnnotationErrors` | 指摘された問題そのものを直せ。`NagSuppressions` での抑制は最後の手段だ |
| `ConcurrentReadLock` / `ConcurrentWriteLock` | `rm -rf cdk.out` してやり直せ。CI で並列実行するなら `--output ./cdk.out.$BUILD_ID` で出力先を分けろ |
| `BootstrapVersionValidation` | bootstrap をやり直せ。`--qualifier` は全箇所で揃えろ |
| `DependencyCycle` | 共有リソースを第3のスタックへ切り出すか、SSM 経由の遅延解決にしろ |
| `UnresolvedAccount` | スタックに `env: { account, region }` を明示しろ。`cdk.context.json` はコミットしろ |
| `NoStacksMatched` | CDK が見るのは論理 ID（コンストラクタの第2引数）で CloudFormation 上の名前ではない。`cdk list` で ID を確認しろ |
| `Cannot find module`（synth 時） | `npx tsc --noEmit` で型エラーを見ろ。`cdk.json` の app パスと `tsconfig.json` の `outDir` が食い違っていないか、古い `.js` が残っていないかを確認しろ |
| V1 の import パスが残っている / `aws-cdk-lib` の重複 | V1 の `@aws-cdk/*` からの import、`Construct` の import 元の誤り、モノレポでのライブラリ重複を疑え |
| `Cannot find module`（Lambda 実行時） | handler の指定ミス、SDK v3 への移行漏れ、依存のバンドル漏れを疑え |
| API Gateway のステージ競合 | `RestApi` に `deploy: false` を指定し、`Deployment` と `Stage` を自分で作れ |
