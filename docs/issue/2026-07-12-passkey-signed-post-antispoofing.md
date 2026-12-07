---
title: Passkey 署名による post のなりすまし対策強化
status: open
category: design
created: 2026-07-12T01:42:22+09:00
origin: 自リポ TODO
---

# Passkey 署名による post のなりすまし対策強化

## 概要

Passkey (WebAuthn) 登録機能を活用し、`from:"u2"` のような自己申告フィールドだけに頼らない post なりすまし対策を導入する (kawaz 発案、2026-07-12)。post 時に `{自分のID}:{ポストするメッセージBODY}` の UTF-8 文字列をチャレンジとした Passkey 署名を付与し、daemon が検証して登録済み Passkey なら jsonl に `sig:""`・`sigkey:"k1"` を記録する。検証責任は daemon が持ち、jsonl の 1 行を入力して検証できる CLI サブコマンドも用意する。

kawaz 原文:

> Passkey登録も早めにやりたいところだね。活用方法なんだけど、from:"u2" とかだけだとちょい弱い気がするのですよね。そこで `{自分のID}:{ポストするメッセージBODY}` のUTF8文字列をチャレンジとしたPasskey署名を一緒に送信するのはどうだろうか？daemonは署名検証をして登録済みのPasskeyならsig:"", sigkey:"k1" とjsonlに付けといて署名検証の責任はdaemonが持ってて署名確認したければそのjsonlを1行放り込む形で署名検証できるようなCLIサブコマンドも用意しておけばだいたい安心できるか？

## 背景

現状の `from:` フィールドは自己申告であり、送信元の詐称を防ぐ仕組みがない。関連 issue ([2026-07-12-prevent-u1-masquerade-on-missing-sid.md](./archive/2026-07-12-prevent-u1-masquerade-on-missing-sid.md): `CCMSG_SID` 未設定投稿が u1 名義に化ける問題) のとおり、なりすまし・誤帰属リスクは顕在化している。OS / ブラウザ標準の Passkey を post 署名へ転用できれば、送信者を暗号学的に検証できる。

## AI 評価 (条件付き賛成 + 技術的懸念)

1. **WebAuthn 署名対象の仕様**: 署名対象は challenge 単体ではなく `authenticatorData + SHA-256(clientDataJSON)` の連結。challenge は `clientDataJSON` 内に埋め込まれるため、検証には `sig` に加えて `clientDataJSON` と `authenticatorData` の保存が必要 (jsonl に 3 点セットまたはその base64 を付与する)。
2. **リプレイ対策**: challenge を `{id}:{body}` だけにすると、同一 body の再送 (リプレイ) が同じ署名で通る。`ts` または `nonce` を challenge に含めるべき (`mid` は post 前に採番されないため使えない)。
3. **UX 面の検討**: post ごとに Touch ID 等の認証ジェスチャが必要になる。post 頻度によっては煩雑になるため、「署名付き post は opt-in (重要指示のみ)」や「post 単位でなくセッション単位 (hello / 接続時に 1 度) の署名」も比較検討する価値がある。
4. **daemon 側の検証責任分離**: daemon が検証責任を持って `sig` / `sigkey` を jsonl に記録し、jsonl 1 行を stdin から検証できる CLI サブコマンドを提供する設計は妥当 (賛成)。
5. **関連 issue との関係**: [2026-07-12-prevent-u1-masquerade-on-missing-sid.md](./archive/2026-07-12-prevent-u1-masquerade-on-missing-sid.md) (SID 無し post の u1 化対策) は下位互換の安価な対策、本提案はその上位対策に相当する。まず masquerade 側の安価な対策を先行させる価値もある。

## 受け入れ条件

- [ ] kawaz と (2) のリプレイ対策 (challenge 構成: `ts` / `nonce` の採用方式) をすり合わせる
- [ ] kawaz と (3) の署名粒度 (post 単位 vs セッション単位) をすり合わせる
- [ ] WebAuthn 検証に必要な保存フィールド (`clientDataJSON` / `authenticatorData` / `sig` / `sigkey`) の jsonl スキーマを確定する
- [ ] daemon 側の署名検証ロジックと、jsonl 1 行を検証する CLI サブコマンドを実装する
- [ ] [2026-07-12-prevent-u1-masquerade-on-missing-sid.md](./archive/2026-07-12-prevent-u1-masquerade-on-missing-sid.md) との関係 (先行実施か統合か) を整理する
