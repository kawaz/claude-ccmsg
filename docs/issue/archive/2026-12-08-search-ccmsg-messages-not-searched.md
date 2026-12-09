---
title: "セッション内の検索が、ccmsg 経由で届いたメッセージを対象にしていない (DR-0021 の検索対象の記述と実装の不一致)"
status: resolved
category: bug
created: 2026-12-08
close_reason: implemented
---

# セッション内の検索が、ccmsg 経由で届いたメッセージを対象にしていない (DR-0021 の検索対象の記述と実装の不一致)

## 現象

[DR-0021](../../decisions/DR-0021-session-search.md) の検索対象のトグルは「ユーザメッセージ / エージェントメッセージ (それぞれ ccmsg 経由を含む)」と定めている。実装 (`packages/daemon/src/session-search.ts`) では次の行が検索の対象にならない。

- `type:"user"` の行に届いた ccmsg の封筒 (`isMeta:true` のため除外される)
- peer から届いた `queued_command` の attachment の行 (`origin.kind` が `human` の行のみを対象にしたため)

ツールの実行中にユーザが入力したプロンプトを検索の対象にする修正 (`2026-12-08-queued-human-prompt-not-in-search-or-last-input.md`) の作業中に判明した。その修正では、peer の行を「検索しない」と固定するテストを追加していない。

## 確認できている事実 (2026-12-08 のレビュー)

- ユーザから直接送信した封筒 (`ccmsg-from="user"`) は、待機中に配送した行 (`type:"user"`、`isMeta:true`) と作業中に配送した行 (`queued_command`、`origin.kind:"peer"`) のどちらも、`strictMatch` で一致しない。一方、サイドバーの並び順 (`classifyUserInputRow`) は両方を数える
- [DR-0027](../../decisions/DR-0027-tl-ccmsg-canonical-lookup.md) と [DR-0076](../../decisions/DR-0076-remove-room-code.md) は、この行を Timeline の右寄せのユーザの吹き出しとして表示すると定めている (Timeline のコードでの確認は未実施)
- 実データでの該当は 21 行 (`type:"user"` が 16 行、attachment が 5 行)。上の修正による退行ではなく、既存の欠落である
- 対象にする場合は、封筒のタグを除いた本文を検索するかを決める必要がある

## 未確認

- DR-0021 の「ccmsg 経由」が、上の 2 つの形の行を指しているか (DR の起草時点の transcript の形)
- ccmsg 経由のメッセージを検索した場合、一致をユーザとエージェントのどちらに分類するか

## 次に行うこと

- DR-0021 の意図を確認し、実装を DR に合わせるか、DR の記述を実装に合わせるかを決める

## 対応 (2026-12-09)

DR-0021 の検索対象トグルの記述 (「それぞれ ccmsg 経由を含む」) を意図とし、実装を DR に合わせた。

- 上の 2 つの形の行の封筒を protocol の `parseDirectDeliveries` で読み、封筒の本文だけを照合する (タグ・属性・harness が封筒の前後に足す文には一致しない)
- 分類は Timeline の吹き出し (`isFromPerson`) と同じ: 送り手が人 (`ccmsg-from="user"`) ならユーザメッセージ、それ以外 (別セッション、daemon の通知) ならエージェントメッセージ
- Timeline のコードで確認した結果、`type:"user"` の行の封筒は `isMeta` に関わらず ccmsg の吹き出しとして表示され、attachment の行は `queuedCommandPrompt` で読む行が peer-message として表示される
- DR-0021 §2.2 に「ccmsg 経由で届いたメッセージ」の節を追記した
