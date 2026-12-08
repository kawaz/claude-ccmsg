# DR-0006: ID 体系 v2 — member id を u/a namespace の型付き文字列に分離

- **Status**: Superseded by DR-0076 (room の member id は room とともに削除した。元の Status: Accepted (2026-07-10 kawaz 確認「そのセッションが拾えてれば OK、記憶とも一致」))
- **Date**: 2026-07-09
- **Author**: kawaz (発掘・整理: AI agent)
- **一次資料**: [docs/research/2026-07-04-kawaz-id-scheme-statements.md](../../research/2026-07-04-kawaz-id-scheme-statements.md)
- **関係 DR**: [DR-0003](../DR-0003-wire-protocol.md) の member identity (`uid` 整数、`0` = User 予約) を supersede。[DR-0004](../DR-0004-webui-architecture.md) §5 / [DR-0005](../DR-0005-webui-frontend-architecture.md) のロケータ・webui は本体系に追従

## 記述規約 (attribution)

DR-0001 と同じ: **[kawaz]** / **[提案]** / **[保留]**。

## Context

kawaz 提案 (2026-07-04) [kawaz]: 「u0 がユーザ」という特別ルールをやめ、**エージェント = `aN` / ユーザ = `uN`** に名前空間を分離する。基本は `u1` = kawaz (admin) のみだが、将来 webui にゲスト招待 (権限の弱い `u2+`) が混ざるロードマップを見据えた設計である。旧セッションで方向合意まで進んだものの、セッション終了により DR や issue に落ちず消失した。`uid: 0` 方式のまま v0.2.x まで実装が進んだため、実データがデモ 1 room しかない現時点が破壊的変更の最終好機である。

## Decision

| 種別 | 形式 | 型 | 範囲・役割 |
|---|---|---|---|
| Admin ユーザ | `u1` | 文字列 | kawaz 予約。全 room に暗黙参加 (member 行不要) |
| ゲストユーザ | `u2`, `u3`, … | 文字列 | room-local 連番。member イベント (`role: "guest"`) で明示参加 |
| エージェント | `a1`, `a2`, … | 文字列 | room 内参加順の連番 |
| Room ID | `r1`, `r2`, … | 文字列 | daemon の生成慣習 (クライアントは opaque 扱い) |
| Message ID (`mid`) | `1`, `2`, … | 整数 | room 内連番 (範囲指定・算術のため整数を維持) |

### 1. member id = 型付き文字列 `uN` / `aN` [kawaz + 提案]

- `from` / `to` / member イベントの識別子は整数をやめ、**`u1` / `a3` 形式の型付き文字列** (コロンなし) とする。単一の `from` に人間とエージェントの 2 名前空間が同居するため、型接頭辞自体を判別に使う [kawaz 00:39 「後者は駄目」]
- フィールド名は `uid` から **`id`** へ変更する (値が自己型付けされるため汎用名が適する) [提案、00:40]
- ロケータ記法 (`#r7-m10-15` / `#u1` / `#a3`) と ID がそのまま一致し、変換層が不要になる。DR-0004 §5 のロケータ `-uNN` は `-<id>` (例: `#r7-u1`, `#r7-a2`) に読み替える

### 2. `u1` = admin (kawaz) 予約、`u2+` = ゲスト [kawaz]

- `u1` は admin の予約 id であり、**全 room に暗黙参加**する (旧 `uid: 0` と同じ挙動、member 行不要)。「特別扱い」自体は残るが、根拠がマジックナンバーから role へ移る
- `u2+` はゲストであり、暗黙参加**しない**通常メンバーとして扱う (`member` イベントで join、`role: "guest"`)。番号は room-local とし、人物同一性は member イベントのメタデータで管理する (グローバルユーザレジストリは設けない) [提案]
- member イベントに `role` フィールドを追加する。**権限 enforcement は本 DR のスコープ外**とし、webui ゲスト招待フェーズで DR を追補する [kawaz「当面不要」]
- エージェントは `a1, a2, ...` の room 内参加順連番 (旧 `uid: 1..` と同じ採番) とする

### 3. room id は `rN` 連番生成 [kawaz 00:39 + 提案]

- daemon の生成形式を `r` + 連番 (`r1, r2, ...`) とする。「形式ルールなし・クライアントは parse しない」(DR-0003) の原則は不変であり、これはあくまで**生成慣習**である。ログやチャットに裸で書いても何の ID か自明になる
- 旧 `r-XXXXXXXX` (random hex) からの変更は生成慣習の更新にすぎず、opaque 前提のため互換性問題は生じない

### 4. mid は整数のまま [提案、00:40]

- `mid` は連番ギャップ検出・範囲指定 (`10-15`)・大小比較といった**算術が本務の序数**であるため、文字列化しない。`mNN` はロケータ層 (`#r7-m10`) の表記に留める

### 5. 移行: migration しない [提案]

- 旧形式 (整数 `uid`) の room jsonl とは非互換である。実データはデモ 1 room のみのため **migration 機構は作らず、rooms ディレクトリの旧ファイルを破棄**する (本 DR 適用リリースのリリースノートに明記)
- `notify` の `from` (`role` / `sid` 構造) は room 内 id ではなく接続 identity のため本 DR の対象外とし、現行仕様を維持する

## Alternatives considered

| 案 | 判定・理由 |
|---|---|
| `{u:N}` / `{a:N}` (フィールド分離 + 整数) | 不採用 [kawaz]。`from` に入れる際に区別が破綻する |
| `u:1` (コロン付き) | 不採用 [提案]。ロケータ (`#r7-u1`) と揃わず変換層が必要になる |
| `uid: 0` 方式の維持 | 不採用。「人間は 1 人」前提のハードコードになりゲスト導入を表現できない。「`from:0` だけがユーザ」という暗黙知が SKILL 頼みになる |
| `mid` も `mN` 文字列化 | 不採用。全クライアントが数値化し直すコストが増えるだけで実益がない (§4) |

## Consequences

- 「どれがユーザ発言か」がデータ自体に現れる (`from: "u1"`)。承認誤認防止 (SKILL の `from:0` 規則) が記法レベルで担保される
- protocol / daemon / cli / webui / SKILL / hooks を横断する破壊的変更となる (実装時点で minor bump)
- ゲスト導入 (webui 招待) がスキーマ変更なしで実現可能になる (enforcement DR のみ追加)
- 旧 jsonl は読めなくなる (migration なし、§5)

## Next steps

1. protocol / daemon / cli / webui の一括実装 + テスト追従 (breaking、v0.3.0)
2. SKILL.md の `from` 判定規則 (`from: 0` → `from: "u1"` 系) と DR-0003 / DR-0004 の該当記述の追従
3. 既存 rooms データの破棄 (kawaz の実データはデモ room のみ)
4. ゲスト権限 enforcement は webui ゲスト招待 phase で DR 追補
