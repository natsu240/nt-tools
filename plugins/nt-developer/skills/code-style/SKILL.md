---
name: code-style
description: 言語・領域を問わず何か実装する前に起動しろ。
---

# コードを書くときの段取り

言語・リポジトリを問わず全部適用しろ。判断軸は `${CLAUDE_SKILL_DIR}/../../references/quality-axes.md` にある。「進め方」にある規則以外のコードの書き方はリポジトリの rules skill（`.claude/skills` のうち名前が `rules-` で始まるか CLAUDE.md で名指しされ、description に「レビュー」を含むもの）を正にし、rules skill の無いリポジトリでは hook が `code-style-baseline` の起動を求める。領域別の skill は編集するファイルに応じて hook が起動を求める。

## 進め方

- プロジェクトのルール（CLAUDE.md・rules skill 等）と食い違ったらプロジェクト側に従え
- laravel-boost の MCP が接続されていれば、ルート・スキーマ・リレーションの確認に先に使え
- `composer.json` に `laravel/boost` があれば、`.claude/skills/` に生成された skill を PHP の実装前に起動しろ
- 統合する前に、シグネチャが同じでも各実装の中身と呼び出し元が生きているかを確かめろ。片方がデッドコードなら生きている方に合わせろ
- ブロック（if・for・try 等）が閉じた後と、2文以上続いた後の return の前に空行を入れろ。代入や呼び出しが続くだけの並びは詰めてよい。それ以外の処理のまとまり（値を取る・確かめる・何かする）の間も空行で区切れ。詰めて書いた既存コードに合わせるな
- ライブラリに渡す前に、`vendor/` / `node_modules/` に定数・専用メソッドが無いか確かめろ。自前で書く前に言語標準とフレームワークの機能を確かめろ（新規パッケージの追加はユーザーに確認しろ）

## 書き終えたら

diff を読み直し、リポジトリの rules skill（無ければ `code-style-baseline`）と領域別の規約を全部当てろ。
