# protocol v2 設計 (規約ファーストの契約)

- Status: **Draft** (統括判断で確定して進める。§9 の判断に異論があれば kawaz が直す)
- 関係: [DR-0032](../decisions/DR-0032-repo-split-protocol-first.md) (リポ分離・規約ファースト)、[issue multi-host-cluster](../issue/2026-09-07-multi-host-cluster.md) (instance / mesh)、DR-0003 (wire v1)、DR-0016 (per-room seq)、DR-0029 追補 (request_id)
- 一次資料: [protocol 棚卸し](../findings/2026-09-07-protocol-inventory.md)、[daemon 棚卸し](../findings/2026-09-07-daemon-inventory.md)、[webui 棚卸し](../findings/2026-09-07-webui-component-inventory.md)

## 1. v2 が解く問題 (棚卸しで確定した事実)

| # | 事実 | v2 での扱い |
|---|---|---|
| 1 | op 56 のうち user-only 36 (64%)。エージェント間メッセージングと webui の API が 1 本の wire に同居 | 面 (plane) を分ける (§2) |
| 2 | 契約に検証コードが無い (型だけ)。検査は daemon の手書き、`ErrorCode` はクライアントが import しない | 契約を実行可能にする (§7) |
| 3 | op の属性 (role / hello 必須 / 能力) が daemon の分岐 (35 個の同型コピー + Set) と hello のフラグ 6 個で二重管理 | op 属性表を契約側に持つ (§3) |
| 4 | 時刻の単位が名前と一致しない (ISO 21 / ms 24、`ts` `started_at` `created_at` が型で単位違い) | 表記規約を 1 つに統一 (§5) |
| 5 | 正本が誰か (daemon / claude agents / gateway の pass-through) が型ごとに宣言されていない | 型に「正本」を宣言 (§4) |
| 6 | instance / mesh の概念が 0 件 (room id は daemon ローカル連番、転送の封筒なし、到達不能のエラーなし) | instance を第一級に導入 (§6) |
| 7 | 同じ情報を複数経路で送る (status 3 経路、room 履歴 4 経路) | 経路を「snapshot + delta」の 1 形に統一 (§3.3) |

## 2. 面 (plane) の分離

v2 では 1 本の wire 規約を **messaging / control / mesh** の 3 面に整理し、エージェント語彙・管理 API・instance 間転送の責務を分離する。

| 面 | 利用者 | 内容 | 輸送 |
|---|---|---|---|
| **messaging** | エージェント (session role)、ユーザ (webui 経由) | **1 対 1 の配送のみ** (user ↔ session、session ↔ session)、返信経路、notify、say | UDS (同一 instance) / WS |
| **control** | webui、CLI の管理コマンド (user role) | セッション観測・操作、transcript、fs、launcher、sandbox、llm-* | WS / HTTP |
| **mesh** | instance 同士 | 他 instance への op 転送、event の relay、instance の生死 | WS (instance 間) |

```mermaid
flowchart LR
    Agent["Session / Agent (session role)"]
    User["webui / CLI (user role)"]

    subgraph InstA["Instance A (daemon)"]
        MsgA["messaging 面 (1対1配送 / inbox / say / notify)"]
        CtrlA["control 面 (観測・操作 / fs / launcher / sandbox / llm-*)"]
        MeshA["mesh 転送 (封筒: to_instance / from_instance / hops)"]
    end

    subgraph InstB["Instance B (daemon)"]
        MeshB["mesh 受信・relay"]
        LocalB["担当処理 (instance-local op / 宛先 sid 配送)"]
    end

    Agent -->|"UDS / WS (messaging)"| MsgA
    User -->|"WS (messaging)"| MsgA
    User -->|"WS / HTTP (control)"| CtrlA
    MsgA -->|"他 instance 宛 sid"| MeshA
    CtrlA -->|"locality: instance-local"| MeshA
    MeshA <-->|"WSS (mesh 面・相互認証)"| MeshB
    MeshB --> LocalB
    LocalB -->|"event relay (instance 付き)"| MeshB
```

### 2.1 messaging は room を持たない (kawaz)

複数メンバーの会話 (room) は初期に数回使われた以降は使われておらず、会話の様子は webui が transcript で全て見せている。よって v2 の messaging は**会話の器を持たず、sid 宛の 1 対 1 配送に縮約する**。

- **対象 op**: `message_send {to: sid, text}` と受信側への配送 (返信経路の指示を含む)、`say`、`notify` に限定する。
- **永続ログの廃止**: 会話ログの正本は transcript (Timeline) とする。ccmsg 側の永続ログ (room jsonl)、`mid` / `seq` による履歴管理、既読カーソル (BBS モデル、DR-0001 §4〜§6)、replay 窓は持たない。
- **未配送時の inbox 保持と理由応答**: 未配送メッセージは **sid 単位の inbox** に溜め、受信可能になった時点で配送する (PV-Q8 = a、kawaz)。即時配送できない場合は送信側の応答に理由を返す — 相手が準備中 (subscribe 未起動) / Paused / Disappeared / instance に到達不能 / 受信側の一時拒否 (`throttled`) / inbox 上限 (`inbox_full`)。送信側 (エージェント) はこの理由を見て待つか諦めるかを判断する。
- **世代交代時の候補 sid 提示**: 宛先が Paused / Disappeared の場合、**同じ repo root で稼働中のセッションがあれば候補 sid を添える** (worktree が異なっても同一リポなら候補とし、ws 名を添えて区別する。宛先が新セッションへ世代交代している場合、送信側が送り直せる。kawaz)。
- **inbox の保持期限と上限**: 宛先 sid が一覧から消える (Disappeared 行を ✕ で削除 / 再接続で配送完了) まで、または最大 7 日間保持する。上限は 1 sid あたり 256 件とし (Claude Code 側の受信 queue 上限 256 との対称、[findings 2026-09-08](../findings/2026-09-08-claude-code-messaging-socket.md) §6)、超過分は古い方から破棄して送信側に `reason: inbox_full` を返す。受信側の一時拒否 (rate limit / queue full / duplicate) は inbox に残して再送し、応答は `reason: throttled` とする。
- **配送 frame 識別子**: `mid` は `<instance>/<連番>` (発行 instance 内の連番) とし、`reply_to` の参照先にのみ使う。既読カーソル・`seq`・replay 窓は持たない。
- **ネイティブソケットへの直接配送 (検討中)**: 同一 config home 内の session ↔ session は Claude Code 本体の cross-session メッセージ (`sessions/<pid>.json` の `messagingSocketPath`) に誘導できる可能性がある。daemon がその socket に直接配送できれば、subscribe の Monitor 経由注入自体が不要になる (スパイクで確認中)。

v1 の room 系 11 op (`create_room` / `next_room` / `invite` / `leave` / `kick` / `set_title` / `archive_room` / `rooms` / `room_history` / `read` / `reply`) は v2 に持たない。op 属性表の messaging 面はこの方針に合わせて構成する (旧案 13 op から縮約)。

### 2.2 control・mesh と 3 面の共通基盤

- **control**: daemon の内部状態を読む・操作する API である。webui が唯一の利用者ではなく、CLI の `ccmsg session kill` 等も同じ面を使う。
- **mesh**: control や messaging の op を封筒に包んで転送する面である。既存 op 定義を再利用し、封筒フィールド (`to_instance` / `from_instance` / `hops`) だけを追加する。mesh 固有の op は持たず、転送も relay も封筒で表す。
- **共通基盤**: 3 面は**同じ型システム・同じ封筒・同じエラー体系**を共有する (別プロトコルにしない)。面は「op 属性表の 1 列」であって、別々のスキーマではない。

## 3. op 属性表 (契約が持つメタデータ)

各 op について、契約側で以下のメタデータを宣言する。

| 属性 | 値 | 用途 |
|---|---|---|
| `plane` | messaging / control / mesh | 面の所属 |
| `roles` | session / user / instance の集合 | 認可 (daemon の 35 個の分岐を表に置換) |
| `needs_hello` | bool | hello 必須 (`IDENTITY_OPS` の Set を表に置換)。v2 では `hello` / `ping` 以外は全て必須 (v1 の例外 6 op に根拠が無いため) |
| `capability` | 能力名 (無ければ常時) | hello の能力フラグ 6 個を「op の可用性」に一本化。hello は自 instance で有効な capability の集合を返す |
| `locality` | instance-local / cluster | instance-local な op (fs / pid / sandbox / hyoui) は担当 instance へ転送される |
| `errors` | 返しうる `ErrorCode` の集合 | op ↔ error の対応表 (v1 では doc コメントに散在) |

### 3.1 認可エラーは専用コード

role 違反には専用の `forbidden` (新設) を返す。`bad_request` / `invalid_args` は引数の問題だけに限定する。

### 3.2 能力 (capability)

hello の `*_available` boolean 6 個を廃止し、`capabilities: string[]` (例: `["llm_usage", "sandbox", "fork", "terminal"]`) に統一する。op 属性表の `capability` と突き合わせることで、クライアントは実行可能な op を表から導出できる。config 有無の判定は daemon 側の 1 箇所 (capability 集合の計算) に集約され、op ハンドラ側の `<x>_not_configured` エラーは `capability_unavailable` 1 つに統合される。

### 3.3 観測系は snapshot + delta の 1 形

`peers` / `agents` / `session_errors` / `llm_requests` / `session_status` / `rooms` にあった「op で全量、push で全量」の重複経路を廃止し、**`subscribe <topic>` で snapshot を 1 回返し、以後 delta を push する** 1 形に統一する。

topic は `peers` / `agents` / `session_status:<sid>` / `transcript:<sid>` / `room:<id>` 等とする。CLI のような one-shot 取得が必要な場面は `subscribe` + 即 `unsubscribe` で表現できるため、`peers` / `agents` / `session_status` の one-shot op は置かない (裁定 PV-Q3)。snapshot の frame には `snapshot: true` を付与し、受け手が snapshot 到着を判別できるようにする (v1 の `room_history` sentinel を topic 全体に一般化)。具体的な対応は [protocol-v2-op-table.md](./protocol-v2-op-table.md) を参照。

## 4. 型に「正本」を宣言する

| 正本 | 例 | 規約 |
|---|---|---|
| **ccmsg 自身** | room / msg / member / seq / instance | 語彙・単位・命名を ccmsg が決める (snake_case、ms) |
| **Claude Code** | `AgentInfo` (`claude agents`)、`sessions/<pid>.json`、transcript の行 | pass-through は `upstream: "claude"` を型に付け、**ccmsg の型へ写す際に単位と命名を揃える** (camelCase / ISO のまま通さない) |
| **llm-gateway** | request / response event、usage / status / stats | 同上 `upstream: "llm-gateway"`。gateway は既に ms 統一済みのため変換は命名のみ |
| **ホスト** | pid / path / config_dir / hyoui handle | `locality: instance-local` を型に付け、instance の外へ出す際は instance id を伴う |

「写す」とは、daemon が upstream の JSON を受け取った時点で ccmsg の型へ変換することを指す (open set の string はそのまま通すが、単位と名前は正規化する)。契約に camelCase が混在する現状 (`AgentInfo.startedAt` 等) はこの規約で解消する。

## 5. 表記規約

- **時刻**: Unix ms の整数とし、フィールド名は `*_at` に統一する。ISO 文字列は wire に載せず、表示側で整形する。
- **期間・長さ**: 名前に単位を付ける (`*_ms` / `*_secs`)。`_ms` を時刻に使わない (`last_activity_ms` → `last_activity_at`)。
- **識別子**: `sid` (uuid、グローバル)、`instance` (endpoint URL、クラスタ内一意。表示名は config の別名)、`mid` (`<instance>/<連番>`、配送 frame の識別子で発行 instance が採番)。
- **命名**: フィールドは snake_case、op は `<名詞>_<動詞>` (`room_create` / `session_kill`) で名詞先頭に統一する (v1 の `create_room` と `session_kill` の混在を解消。裁定 PV-Q4)。
- **省略の意味**: 「不明」は省略、「無い」は空配列で固定し、型ごとの例外を doc に書かない。唯一の例外は要求と 1:1 対応する位置配列 (`file_stat_batch.results`) の `null` で、対応を保つために失敗を 1 値へ畳む (理由を出さないことで存在オラクルも防ぐ)。
- **前方互換**: 同一世代内では未知フィールドを拒否せず通す (§8 の「追加は許す」と整合)。既知フィールドは型どおり検証する。
- **計測 op の扱い**: webui の計測 (`client_trace`) は契約に置かない。必要なら新 webui 実装時に同一世代内の任意 op として追加する。
- **契約の範囲外**: wire に乗らない型は契約に置かない (HTTP multipart の `AttachmentUploadResponse` 等は HTTP API の節へ分離)。daemon の運用既定値 (`DEFAULT_*`) や paths / config-migration は daemon リポへ移す。

## 6. instance と mesh

- **instance 識別子と一覧**: `instance` の識別子は endpoint URL (`wss://…/…`。ローカル単独 instance は `ws://` も可、mesh に参加するのは `wss://` のみ = mesh-peer-auth P2) とし、表示名は config の別名とする。`hello` 応答に自 instance と、mesh 上で見えている instance 一覧 (`instances: [{id, host, reachable}]`) を含める。
- **mesh 認証の統合**: instance 間の認証には [mesh-peer-auth.md](./mesh-peer-auth.md) (Web PKI + 接続ごとの使い捨て鍵による JWS、`iss` / `aud` は endpoint URL の完全一致) を用いる。`role: instance` の `hello` に mesh-peer-auth §5.3 のフィールド (`ver` / `iss` / `aud` / `kid`) を載せ、認証を別チャネルにしない。自 instance の URL (`self`) は [mesh-self-identification.md](./mesh-self-identification.md) により起動時に確定する。
- **instance 属性の付与**: session 系オブジェクト (`PeerInfo` / `AgentInfo` / `SessionSearchHit`) は `instance` を持つ。
- **op 転送**: `locality: instance-local` の op は、接続先が担当でなければ mesh 経由で担当 instance へ転送する。到達不能なら `instance_unreachable` を返す。
- **room 持ち主への転送 (旧互換メモ)**: room を持つ場合、持ち主 instance が `mid` / `seq` を発行し、他 instance メンバの post は持ち主へ転送する。
- **event の relay**: 発生元 instance を event に付与し (`instance` フィールド)、全量置換の意味論を持つ topic (`peers` / `agents`) は **instance ごとの全量置換**とする (複数 instance の全量が衝突しない)。

## 7. 契約を実行可能にする

- **単一正本の検証**: protocol リポは **schema (JSON Schema 相当) + TS 型 + op 属性表** を持ち、daemon / webui は同じ schema で検証する (daemon の手書き `typeof` 検査を置換)。
- **TypeBox による実装**: schema を TS で記述し、型は `Static<>` で導出、検証は `TypeCompiler` を使う。正本が 1 つで JSON Schema もそのまま出力できる (PV-Q5 の「TS を正本に schema を持つ」をこの形で満たす)。
- **topic 属性表**: topic にも op と同じ属性表 (`roles` / `capability`) を持つ。`llm_requests` topic の capability は `llm_events` とする (gateway の webhook source 設定時のみ有効)。
- **`hello` / `ping` の locality**: 接続先そのものへの op であるため locality は cluster (転送されない)。
- **契約テスト**: protocol リポに「fixture (実 wire の JSON) が schema を通る」テストを置き、daemon / webui の変更が契約に違反した場合は protocol 側のテストで検出する。

## 8. 版と互換

- `PROTOCOL_VERSION` は整数 (世代) のままとする。同一世代内では任意フィールド・任意 op の追加のみ許可し、削除・意味変更は世代を上げる。
- 世代の異なる `hello` は拒否する (v1 と同じ)。mesh でも同様に、世代の異なる instance とは接続しない。
- 旧系 (v1 の daemon / webui / plugin) は凍結し、新系は別 instance として横に立てる (DR-0032 §2.2)。daemon が v1 と v2 を両受けする必要はない。

## 9. 統括判断 (kawaz「溜めずに決めて進めろ」に従い確定)

| # | 論点 | 判断 | 理由 |
|---|---|---|---|
| PV-Q1 | 面の粒度 | **3 面** (messaging / control / mesh) | room 廃止で messaging は小さくなるが、「エージェント語彙」と「管理 API」を分ける目的は残る。mesh は封筒だけなので表の 1 列で済む |
| PV-Q2 | capability | **hello が集合を返す** | UI が押せる op を事前に導出できる。op 属性表と二重にならない (表が唯一の正本) |
| PV-Q3 | 観測系 | **one-shot 全廃、snapshot に `snapshot: true`** | CLI の往復増 (1→3) は許容する。重複経路を残すコストの方が高い |
| PV-Q4 | op 命名 | **名詞先頭** (`room_*` は消えるので実質 `session_*` / `fs_*` / `message_*` / `instance_*`) | topic 名 (名詞) と揃う。新系のため改名コストが無い |
| PV-Q5 | 契約の正本 | **TS 型を正本、schema を生成** | 既存 184 interface を出発点にできる。生成器は実装時に選ぶ (未検証) |
| PV-Q7 | role で可視範囲が変わる 3 op | **属性 `scope` を追加** | op を分割すると messaging / control の両面に同じ op が必要になる。表で挙動が読める方を採る |
| PV-Q8 | 未配送 | **sid 単位 inbox + 理由 + 同 cwd の候補 sid** | kawaz 裁定 |
