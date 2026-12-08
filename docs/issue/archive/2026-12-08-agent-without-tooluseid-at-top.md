---
title: "toolUseId が無く parentAgentId がある agent を、エージェントツリーの最上段に置いている"
status: resolved
category: task
created: 2026-12-08
close_reason: implemented
---

# toolUseId が無く parentAgentId がある agent を、エージェントツリーの最上段に置いている

## 現象

meta.json に `toolUseId` が無く `parentAgentId` がある agent は、DR-0025 §2 (toolUseId で親を決め、見つからないノードは最上段) により、エージェントツリーの最上段に置かれる。親の下に置くべきかは未確認。

## 確認できている事実

- fork の親の判定の修正 ([issue](2026-12-08-fork-parent-is-itself.md)) の調査で判明した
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

## 修正

`readAgentTree` (`packages/daemon/src/session-status.ts`) の `findParent` を、`toolUseId` の無い subagent にも適用した。`parentAgentId` がある場合は、`toolUseId` を持つ agent と同じ規則で親を決める (木のノード (teammate を含む、自分以外) を指す場合はそのノードの子、それ以外は最上段)。`parentAgentId` も `toolUseId` も無い subagent と teammate は最上段のままである。[DR-0025](../../decisions/DR-0025-workflow-drilldown.md) §2 の「`toolUseId` の無いノード」の項を書き換えた。

- A・B・C は `parentAgentId` のノードの子になる
- D は teammate のため最上段のまま
- E は `parentAgentId` が workflow の member (`subagents/` 直下に無い) を指すため、木に無いノードを指すものとして最上段のまま
- 深さの上限 (5) と state の判定 (深さ 1 以上の規則) は変えていない
- 循環と、木に無いノードを指す場合は、[fork の親の修正](2026-12-08-fork-parent-is-itself.md) と同じく最上段に置く

テストは `packages/daemon/test/session-status.test.ts` の「agent の親 (fork と toolUseId の無い agent)」に、A・B・C の各形、D、E、`parentAgentId` も `toolUseId` も無いもの、木に無い agent を指すもの、`parentAgentId` 同士の循環を含む 1 件を追加した。修正前は A・B・C が最上段に置かれて失敗した。

修正の前後で、実データ (`subagents/` を持つ 2 つの設定ディレクトリの 1,145 セッション) の `readAgentTree` を読み取りのみで実行し、agent と run の 11,035 件の親を比較した。親が変わったのは A 507 件、B 57 件、C 17 件の計 581 件で、いずれも最上段から `parentAgentId` のノードの下に移った。それ以外の親は変わらず、D の 7 件と E の 5 件は最上段のまま、木に現れない agent (深さの上限によるもの) は前後とも 9 件だった。
