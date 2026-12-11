---
title: tool session で必須の field が無い時に「この op には書けない field」と逆の文言で断る
status: resolved
close_reason: implemented
close_ref: kzvxqkov (fix(session-tool): 必須の field が無い時と op が受けない field の文を分け、…)
category: bug
created: 2026-12-11
---

# tool session で必須の field が無い時に「この op には書けない field」と逆の文言で断る

## 現象 (利用側のセッションからの報告、2026-12-11)

tool `session` に `{ op: "restart", sid: "<id>" }` (古い版の引数名) を渡すと、module が「session の入力が形に合わないので何もしていない: session_id: この op には書けない field」と返した。実際は `session_id` が無いのであり、「書けない」は逆の意味になる。エージェントは `session_id` を書いてはいけないと読み、正しい形に辿り着けない。

## 原因 (確認済み)

`packages/protocol/src/session-tool.ts` の op ごとの schema は `v.strictObject(entries, NOT_FOR_THIS_OP)` で、第 2 引数の文言が、余分な field の時だけでなく、必須の field が無い時の issue にも使われているように見える。`sid` は `SessionFieldsSchema` (`v.object`) が先に落とすので、op の schema に届くのは `session_id` が無い入力になる。

## 次に行うこと

- 必須の field が無い時は「<field> が要る」、op が受けない field がある時は「この op には書けない field」になるよう、文言を分ける
- `SessionFieldsSchema` が知らない field (`sid` 等) を黙って落とさず、知らない field として断るかを決める (今は落ちるため、古い引数名で呼ぶと「無い」の誤りになる)
- 試験: restart に `session_id` が無い時、stop に `prompt` がある時、`sid` を渡した時の文
