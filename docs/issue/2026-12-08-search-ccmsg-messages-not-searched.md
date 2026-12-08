---
title: "セッション内の検索が、ccmsg 経由で届いたメッセージを対象にしていない (DR-0021 の検索対象の記述と実装の不一致)"
status: open
category: bug
created: 2026-12-08
---

# セッション内の検索が、ccmsg 経由で届いたメッセージを対象にしていない (DR-0021 の検索対象の記述と実装の不一致)

## 現象

[DR-0021](../decisions/DR-0021-session-search.md) の検索対象のトグルは「ユーザメッセージ / エージェントメッセージ (それぞれ ccmsg 経由を含む)」と定めている。実装 (`packages/daemon/src/session-search.ts`) では次の行が検索の対象にならない。

- `type:"user"` の行に届いた ccmsg の封筒 (`isMeta:true` のため除外される)
- peer から届いた `queued_command` の attachment の行 (`origin.kind` が `human` の行のみを対象にしたため)

ツールの実行中にユーザが入力したプロンプトを検索の対象にする修正 (`2026-12-08-queued-human-prompt-not-in-search-or-last-input.md`) の作業中に判明した。その修正では、peer の行を「検索しない」と固定するテストを追加していない。

## 未確認

- DR-0021 の「ccmsg 経由」が、上の 2 つの形の行を指しているか (DR の起草時点の transcript の形)
- ccmsg 経由のメッセージを検索した場合、一致をユーザとエージェントのどちらに分類するか

## 次に行うこと

- DR-0021 の意図を確認し、実装を DR に合わせるか、DR の記述を実装に合わせるかを決める
