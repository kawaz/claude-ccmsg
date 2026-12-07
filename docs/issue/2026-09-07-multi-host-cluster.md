---
title: 複数ホストの ccmsg daemon を mesh で束ねる (クラスタ化)
status: open
category: design
created: 2026-09-07T16:08:43+09:00
---

# 複数ホストの ccmsg daemon を mesh で束ねる (クラスタ化)

## 概要

クラスタの単位を「ホスト」ではなく **instance** (= 1 config home につき 1 ccmsg daemon) として定義し、複数 instance を WebSocket mesh で束ねる。personal / emrd のように config home ごとに instance を起動でき、同一 PC 上の複数 instance でもクラスタの dogfooding が可能になる。ユーザはどの instance の endpoint に接続していても、クラスタ全体のセッションを把握・操作できる。

```mermaid
flowchart LR
  WebUI["webui (1 FQDN / 1 WS)"] <--> D1["instance A (daemon)"]
  D1 <-->|"WS mesh (event / op relay)"| D2["instance B (daemon)"]
  D1 <-->|"WS mesh"| D3["instance C (daemon)"]
  D2 <-->|"WS mesh"| D3
  D1 --- S1["sessions (config home A)"]
  D2 --- S2["sessions (config home B)"]
  D3 --- S3["sessions (config home C)"]
```

## 背景・合意した骨子 (2026-09-07)

kawaz と 2026-09-07 に合意した骨子 (後続の instance 単位への訂正を反映済み)。以下、歴史的に「ホスト」と呼んでいた単位は **instance** (ID 例: `personal@<hostname>`、host は instance の属性の 1 つ) として扱う。

1. **mesh 接続**: 設定にクラスタの endpoint リストを持ち、起動後に自身以外の daemon へ WS で接続する (webui とほぼ同じプロトコル)。
2. **イベントの relay**: 表示系イベントはメンバー間で relay する。
3. **op の透過 relay**: op は「いま繋いでいる daemon に投げる」だけで、担当 sid でなければ担当 daemon へそのまま relay する (webui から見た Transport は 1 本のまま)。
4. **クラスタ横断の room**: 別 instance のセッション同士が同じ room で会話できる。各 room に持ち主 daemon (作成側 instance) を 1 つ定め、`mid` / `seq` は持ち主のみが採番する。他 instance からの post は自 daemon → 持ち主へ relay し、イベントは持ち主 → 各 daemon → 配下メンバーへ配信する。`seq` の発行主体が room ごとに 1 つのため `since_seq` は `Record<roomId, seq>` のまま維持できる。持ち主が落ちている間はその room を読み書き不可 (`host_unreachable`) とし、所在の移動は当面実装しない。room ID は最初から instance を含意する形式にする。
5. **instance 単位の hyoui 解決**: `sid` → 担当 instance → その daemon の hyoui endpoint の順に辿る。
6. **instance 属性の付与**: セッション系オブジェクトに instance 属性を持たせる (紐付けは最低 1 回で足り、全オブジェクトに毎回付ける必要はない)。
7. **断絶時の扱い**: 別 instance との接続が切れた場合、その instance のセッションは Disappeared 系として扱い、復帰時に元へ戻す。
8. **daemon 間認証**: 当面なし (tailnet 前提。llm-gateway との共有キー管理と合わせて後日検討)。

### 実装時の細部・規約

- 担当 instance が落ちているときの op 失敗コードは `instance_unreachable` の 1 種類に統一する。
- webui コンポーネント整理 ([2026-09-07-webui-component-inventory.md](../findings/2026-09-07-webui-component-inventory.md) 起点) に持ち込む規約: instance 属性や per-instance の接続状態・能力フラグを全体の値と混ぜないこと、room ID が instance を含意する前提で設計すること。
- llm-gateway の通知は、複数 instance の ccmsg から利用される前提で gateway 側がブロードキャスト対応する予定。

### 裁定: instance 単位への読み替え (2026-09-07)

- **(a)** `~/.claude*` の自動検出を廃止し、各 instance は自身の config home のみを参照する (`claude agents` の poll や `sessions/<pid>.json` の読み取りも自 config home のみ)。
- **(b)** 「host 属性」を「instance 属性」に置き換える (ID 例: `personal@<hostname>`、host は instance の属性の 1 つ)。
- **(c)** instance ごとに UDS socket / HTTP port / state dir を分ける。セッション内の CLI は `CLAUDE_CONFIG_DIR` から自身の instance を特定する。
- **(d)** instance は認証境界 (gateway の token、hyoui の名前空間) と一致する。
- **(e)** webui は mesh の性質により 1 FQDN のまま維持する。
- **(f)** instance の起動はオンデマンド (その config home のセッションが最初に ccmsg を呼んだとき) でよい。config home の列挙は ccmsg の設定ファイルに明記し、自動検出はしない。

## 受け入れ条件

- [ ] クラスタ設定 (config home の列挙、endpoint リスト) を持ち、必要時に他 instance へ WS 接続できる (自動検出はしない)
- [ ] room がクラスタ横断で動作し、持ち主 daemon が `mid` / `seq` を発行し、他 instance からの post が持ち主へ relay される
- [ ] 持ち主 instance 断絶時に `instance_unreachable` を返し、復帰後に読み書きが再開する
- [ ] hyoui が instance 単位 (認証境界と一致する名前空間) の endpoint 解決で動作する
- [ ] セッション系オブジェクトに instance 属性が付与され、断絶時に Disappeared 系として扱われる
- [ ] instance は自分の config home のみを見る (`~/.claude*` の自動検出や他 config home の poll / `sessions/<pid>.json` 読み取りをしない)
