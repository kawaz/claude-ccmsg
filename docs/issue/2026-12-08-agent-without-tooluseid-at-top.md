---
title: "toolUseId が無く parentAgentId がある agent を、エージェントツリーの最上段に置いている"
status: open
category: task
created: 2026-12-08
---

# toolUseId が無く parentAgentId がある agent を、エージェントツリーの最上段に置いている

## 現象

meta.json に `toolUseId` が無く `parentAgentId` がある agent は、DR-0025 §2 (toolUseId で親を決め、見つからないノードは最上段) により、エージェントツリーの最上段に置かれる。親の下に置くべきかは未確認。

## 確認できている事実

- fork の親の判定の修正 ([issue](archive/2026-12-08-fork-parent-is-itself.md)) の調査で判明した
- 実データで 593 件 (91 セッション)。agentType は主に general-purpose で、teammate 4 件を含む

## 未確認

- これらの agent がどの経路で起動されたか (Agent ツールの呼び出しの記録が無い理由)
- workflow の member や teammate のように、別の規則で木に置かれるものが含まれるか

## 次に行うこと

- 起動の経路を実データで確認し、`parentAgentId` で親の下に置くのが正しいかを判断する。正しい場合は DR-0025 §2 に追記して実装する
