---
title: "subagent が起動した fork の親を、fork 自身の transcript と判定し、エージェントツリーに表示しない"
status: open
category: bug
created: 2026-12-08
---

# subagent が起動した fork の親を、fork 自身の transcript と判定し、エージェントツリーに表示しない

## 現象

daemon の `readAgentTree` (`packages/daemon/src/session-status.ts`) の `findParent` は、meta.json の `toolUseId` の `Agent` の tool_use を含む transcript を親とする。fork の transcript は親の会話の複製を持ち、自分を起動した `Agent` の tool_use も含むため、fork 自身を親と判定する場合がある。その fork は根から到達できず、エージェントツリーに表示されない。

## 確認できている事実

- 深さ 1 以上の subagent の終了の判定の調査 ([issue](2026-12-08-nested-subagent-stopped-by-mtime.md)) で判明した
- 実データで、subagent が起動した fork (plugin の btw を除く) 30 件 (8 セッション) のすべてで、自分の transcript に起動の tool_use があった。うち 4 件は 3 つ以上の transcript にあった
- この 8 セッションを `readAgentTree` で読み取りのみで読ませると、30 件のうち 18 件が木に現れなかった

## 次に行うこと

- 親の候補から fork 自身の transcript を除き、複数の transcript に同じ tool_use がある場合の親の決め方 (fork の複製の中の tool_use を除く) を決めて修正する。修正前に失敗するテストを追加する
