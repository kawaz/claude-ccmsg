---
title: ccmsg room/メッセージ参照を引用形式に置き換える
status: idea
category: idea
created: 2026-09-19T12:22:11+09:00
origin: sandbox-jev
---

# ccmsg room/メッセージ参照を引用形式に置き換える

## 概要

sandbox-jev の docs-lint PoC (機械検査 `chat-ref`、精度 289/289) で、DR や research 内の裁定出典が ccmsg の room / メッセージ番号 (`mid=NN` 等) で記述された箇所が 168 件見つかった (DR の `Status` 行や本文の裁定 attribution が中心)。room log は版管理外であり、ccmsg v1 廃止時に一括削除される予定 (kawaz、2026-09-19) のため、これらの参照は近くリンク切れになる。

kawaz の方針は「必要な出典はポインタではなく引用形式で残す」こと (memory の `no-chat-refs-in-docs` ルールでは「日付と要点だけ」と規定)。

## 背景

room log が現存するうちに、`mid=` 参照を `ccmsg read` で機械的に解決し、該当行の直後に 1〜2 行の引用と日付を補って room 参照を削除するスクリプトを作成・一括適用する提案。

`docs/issue/` 内の参照は一時的なものとして対象外とし、採否と実施時期は本リポの判断に委ねる (フラグ止まり)。

検出結果のファイル単位の記録は sandbox-jev の `experiments/09-docs-lint-round2/out/claude-ccmsg/files/` に残っている。

## 受け入れ条件

- [ ] 採否 (実施する / しない) を判断する
- [ ] 実施する場合: `mid=` 参照を引用形式へ置換するスクリプトを実装し、一括適用する
