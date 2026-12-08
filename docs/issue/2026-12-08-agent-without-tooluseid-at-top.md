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

## 調査の結果 (2026-12-08、実データの読み取りのみ)

| 種類 | 件数 | 起動の記録 | 判断 |
|---|---|---|---|
| A: teammate が Skill ツールの forked execution で起動した subagent | 507 | 親の transcript の Skill の結果行の `toolUseResult.agentId` が一致 | `parentAgentId` の下に置く |
| B: Agent で起動された subagent が Skill で起動した subagent | 57 | 同上 54 件、結果行に `agentId` が無く時刻で照合 3 件 | 同上 |
| C: `toolUseId` の無い subagent が Skill で起動した subagent | 17 | 時刻で照合 | 同上 |
| D: subagent が Agent ツールで起動した teammate | 7 | 親の subagent の transcript の Agent の tool_use (`input.name` が一致) | 今のまま最上段 (DR-0025 §2 の「teammate は最上段」の変更になる。state の決め方も未確認) |
| E: workflow の member が Skill で起動した subagent | 5 | 時刻で照合 | 今のまま最上段 (member のノードが子を持たないため。Claude Code 2.1.203〜2.1.211 のみ) |

- Skill の forked execution で起動された agent は Agent の tool_use を持たないため、meta.json に `toolUseId` が無い。Claude Code 2.1.202 以降、agent から Skill で起動された agent は全件が `parentAgentId` を持ち、その値は Skill の結果を持つ transcript の agent と全件で一致した
- main の Skill で起動された agent は `toolUseId` も `parentAgentId` も持たず、最上段のままで正しい
- 2.1.201 以前に agent から Skill で起動された 24 件は `parentAgentId` を持たず、最上段に残る

## 次に行うこと

- A・B・C (`toolUseId` が無く、`parentAgentId` が teammate を含む `subagents/` 直下のノードを指す subagent) を、`parentAgentId` のノードの子に置く。DR-0025 §2 に追記する
