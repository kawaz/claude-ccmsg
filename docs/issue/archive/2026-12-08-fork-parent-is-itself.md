---
title: "subagent が起動した fork の親を、fork 自身の transcript と判定し、エージェントツリーに表示しない"
status: resolved
category: bug
created: 2026-12-08
close_reason: implemented
---

# subagent が起動した fork の親を、fork 自身の transcript と判定し、エージェントツリーに表示しない

## 現象

daemon の `readAgentTree` (`packages/daemon/src/session-status.ts`) の `findParent` は、meta.json の `toolUseId` の `Agent` の tool_use を含む transcript を親とする。fork の transcript は親の会話の複製を持ち、自分を起動した `Agent` の tool_use も含むため、fork 自身を親と判定する場合がある。その fork は根から到達できず、エージェントツリーに表示されない。

## 確認できている事実

- 深さ 1 以上の subagent の終了の判定の調査 ([issue](../2026-12-08-nested-subagent-stopped-by-mtime.md)) で判明した
- 実データで、subagent が起動した fork (plugin の btw を除く) 30 件 (8 セッション) のすべてで、自分の transcript に起動の tool_use があった。うち 4 件は 3 つ以上の transcript にあった
- この 8 セッションを `readAgentTree` で読み取りのみで読ませると、30 件のうち 18 件が木に現れなかった

## 親の決め方の根拠の調査 (2026-12-08)

Claude Code の transcript の実データ (`subagents/` を持つ 2 つの設定ディレクトリの、`subagents/` 直下の meta.json 10,847 件、うち fork 65 件) を読み取りのみで調査した。

### 複製の行に印は無い

- fork の transcript の複製の行 (自分を起動した `Agent` の tool_use を含む assistant の行) は、元の行と同じキーの集合と同じ `timestamp` を持つ。`agentId` は複製先の fork の id に書き換えられ、`uuid` は元の行と異なる。行の側に、複製であることを示す欄は無い
- 同じ起動の tool_use を持つ transcript が複数ある場合も、セッション自身と fork でない agent の transcript のうち該当するものは常に 1 つのみだった。複製を持つのは fork の transcript のみ

### meta.json の `parentAgentId`

- `parentAgentId` は fork に固有の欄ではなく、subagent が起動した agent の meta.json に Claude Code が記録する。`toolUseId` を持つ agent のうち、Claude Code 2.1.202 以降に subagent が起動した 505 件 (fork 30 件、fork でない agent 475 件) のすべてにある。セッション自身が起動した agent (2,035 件、うち fork 4 件) と、2.1.201 以前に subagent が起動した 136 件には無い
- 505 件のすべてで、`parentAgentId` が指す agent は同じディレクトリにあり、その transcript に起動の tool_use があり、自分以外で fork でない候補の唯一のものと一致した
- fork が起動した agent (fork の fork) は観測していない (`parentAgentId` が fork を指す meta.json は 0 件)

### fork の内訳

| 種類 | 件数 | 起動の tool_use がある transcript (自分以外) |
|---|---|---|
| subagent が起動した fork (`parentAgentId` あり) | 30 | 親のみ: 26 件<br>親と別の fork (2 件から 5 件): 4 件 |
| セッション自身が起動した fork | 4 | セッション自身のみ |
| btw の fork (DR-0060) | 13 | なし (自分の transcript のみ) |
| plugin が起動した btw 以外の fork (試験用) | 17 | なし (自分の transcript のみ): 16 件<br>どこにも無い: 1 件 |
| `toolUseId` の無い fork | 1 | 対象外 |

plugin が起動した btw 以外の fork のうち 16 件は、起動の tool_use が自分の transcript にのみあるため、修正前は自分を親として木に現れなかった (親が見つからないノードとして最上段に置くべきもの)。

## 修正

`readAgentTree` の親の決め方を次の順にした ([DR-0025](../../decisions/DR-0025-workflow-drilldown.md) §2 に追記)。

1. meta.json に `parentAgentId` がある場合は、それが木の agent (自分以外) を指せばその agent、それ以外 (自分、存在しない agent、btw の fork を指す場合) は最上段。本当の親が木に無いため、突き合わせで残る候補は fork の複製のみになる
2. `parentAgentId` が無い場合は、`toolUseId` の `Agent` の tool_use を持つ transcript のうち、自分の transcript を除き、セッション自身、fork でない agent、fork の順に優先する。fork が複数ある場合は agent id の順で最初の fork とする (`subagents/` を agent id の順に読み、readdir の順に依存させない)
3. 見つからない場合は最上段
4. 親をたどると循環する agent は、循環の上の agent を最上段に置く。`parentAgentId` の無い記録で、親が木に無い fork が fork を起動すると、互いを親と判定するため

run の親 (`parent_agent_id`) も同じ原因で fork の transcript の `Workflow` の結果の複製を親としうるため、fork でない agent を fork より優先する (実データでは未発現)。`toolUseId` の無い agent は、`parentAgentId` があっても最上段に置く扱いのままとした ([issue](../2026-12-08-agent-without-tooluseid-at-top.md))。

`parentAgentId` を読むため、`AgentMetaSchema` (`packages/protocol/src/agent-meta.ts`) に欄を追加した。hooks の bundle は変わらないため、`PROTOCOL_VERSION` は変更していない (DR-0002 §4)。

テストは `packages/daemon/test/session-status.test.ts` の「fork の親」に次の 5 件を追加した。

- `parentAgentId` のある経路 (深さ 0 と 1 以上の fork、fork の fork、btw の fork、plugin が起動した fork)
- `parentAgentId` の無い経路 (fork でない agent と fork の複製の両方に tool_use がある agent、fork の fork)
- `parentAgentId` が自分・存在しない agent・btw の fork を指す場合、セッション自身の transcript に tool_use があっても `parentAgentId` を優先する場合、btw の fork の transcript にのみ tool_use がある場合
- 親の循環 (`parentAgentId` の無い fork 同士、`parentAgentId` 同士)
- run の親と fork の transcript の `Workflow` の結果の複製

修正後の `readAgentTree` を実データで読み取りのみで実行し、subagent が起動した fork 30 件 (8 セッション) のすべてが木に現れることを確認した。btw の fork 以外の agent の meta.json を `subagents/` 直下に持つ 1,145 セッションでは、その 10,837 件のうち 10,828 件 (fork は 52 件のすべて) が木に現れる。現れない 9 件は、深さが 6 以上で、深さの上限 (DR-0025 §2) により落とすものである。循環の処理と run の親の修正の前後で、agent と run (196 件) の親は 1 件も変わらなかった。
