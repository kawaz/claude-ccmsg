# DR-0047: セッション名変更は module の `$.command.run` で `/rename` を実行する

- Status: Accepted (2026-11-02、kawaz 指示) — ✅ 実装済み (サイドカーの依頼 `session.rename`、daemon の `renameSession`、module の関心 `session-rename`、ErrorCode `rename_failed`、webui の Status タブの NAME の input)。実機の確認は [findings 2026-11-02-rename-via-mod](../findings/2026-11-02-rename-via-mod.md)
- Date: 2026-11-02

## Context

webui の Status タブの NAME 入力欄は、op `session_rename { session_id, title }` でセッション名を変更する。Claude Code のセッション名 (state file および `agents` 行の `name`) を更新できるのは組み込みコマンド `/rename` のみであり、外部 API は存在しない。

mods の `$.command.run({ command, args })` はユーザが `/command args` と入力したのと同じ経路で slash command を実行し、セッションが idle になったタイミングで処理される (reference の `claude-mods/dollar-api`、組み込み `/model` `/effort` の動作確認は [findings 2026-10-26-mods-command-run-builtin](../findings/2026-10-26-mods-command-run-builtin.md))。daemon → module 依頼はサイドカー経路 ([DR-0035](./DR-0035-user-input-via-composer-fill.md) §3) を用い、[DR-0044](./DR-0044-turn-abort.md) の `turn.abort` と同形式である。module は engine イベント処理に限定され、module 非搭載セッションには本機能を提供しない ([DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §1、[DR-0039](./DR-0039-all-mods-and-typed-tools.md) §7)。

## Decision

### 1. 経路

```mermaid
sequenceDiagram
  participant W as "webui (Status NAME input)"
  participant D as "daemon"
  participant M as "hooks module (全生存 run)"
  participant E as "Claude Code Engine"
  W->>D: "op: session_rename { session_id, title }"
  D->>D: "名前検証 (前後空白除去 / 空・200字超・制御文字を拒否)"
  D->>M: "sidecar依頼: session.rename { name }"
  alt "main turn 実行中 or 2秒で未完了"
    M->>E: "$.command.run({ command: 'rename', args: name })"
    M-->>D: "outcome: queued"
    E-->>E: "turn 終了後に /rename 実行"
  else "idle (2秒以内に完了)"
    M->>E: "$.command.run({ command: 'rename', args: name })"
    E-->>M: "resolve"
    M-->>D: "outcome: renamed"
  end
  D-->>W: "{ ok: true, title, outcome }"
```

webui (user role) → daemon の op `session_rename { session_id, title }` → 生存中の全 run の module へサイドカー依頼 `session.rename { name }` → module が `$.command.run({ command: "rename", args: name })` を実行する。

- 名前は daemon 側で事前検証する。前後空白を除去し、空・200 文字超・制御文字 (C0 および DEL) を含む場合は `invalid_args` を返して module へ送らない。Sessions 一覧の 1 行表示を壊さないため改行等を黙って削らず明示的に拒否する
- 生存中の全 run へ同時送信する (`turn.abort` と同様)
- module 非搭載セッション向けに端末打鍵や CLI 等の代替経路は作らない

### 2. module への依頼 `session.rename`

- args: `{ name }` (空でない文字列)
- result は 3 種:
  - `renamed`: `$.command.run` が resolve した
  - `queued`: main loop が turn 実行中 (main の `turn.start`〜`turn.complete`、DR-0044 の関心 `turn-abort` が追跡する turn)。`$.command.run` を呼び出したうえで完了を待たずに応答し、engine が turn 終了後の idle 時に `/rename` を実行する。また turn を認識していなくても `RENAME_WAIT_MS` (2 秒) 以内に resolve しなければ `queued` を返す (module 読込前から走る turn やダイアログ表示中などの待機に対応)
  - `refused`: `$.command.run` が reject した (`message` に engine 文言)。`queued` 応答後の reject は debug log へ記録するのみとする
- subagent・teammate の turn はセッションを busy にしない (`/rename` は main turn のみを待つ)

### 3. op `session_rename` (user role)

- request: `{ op: "session_rename", session_id, title }` (既存の形式を維持)
- response: `{ ok: true, title, outcome: "renamed" | "queued" }` (`title` は空白除去後の名前。いずれかの run が `renamed` なら `renamed`、そうでなくいずれかが `queued` なら `queued`)
- error:
  - `bad_request`: user role でない (session role エージェントによる他セッション改名を防ぐ、DR-0028 `session_kill` と同方針)
  - `invalid_args`: §1 の名前検証に不合格
  - `session_not_found`: 生存 run が無く稼働中セッションにも含まれない、または `/clear`・`/resume` で別 sid へ移行済み
  - `no_module`: セッションは稼働中だが生存 run (サイドカー) が無い
  - `rename_failed`: `renamed` / `queued` が無く、いずれかの module が `refused` を返した (msg に engine 文言)、または期限内に応答が無い・op 形式で読めなかった (名前が変わるか不明と msg に記載)。旧 plugin の module は `session.rename` 未対応のため後者になる
- 期限は `SESSION_RENAME_DEADLINE_MS` = 5 秒 (書き込み + module の 2 秒待機 + `POST /op` 応答 ([DR-0046](./DR-0046-module-op-over-http.md)))。遅い op のため 1 応答の相関 RPC で返し、同一接続の他リクエストを待たせない ([DR-0029](./DR-0029-async-io-principle.md) 追補)
- `daemon.log` に 1 行記録する: `session_rename: session_id=<sid> result=<renamed|queued|error code> tries=[<id> <socket> <run の結果>, ...]`

### 4. webui

- 変更箇所は Status タブの NAME 行 (セッション情報表の先頭行、[DR-0020](./DR-0020-session-status-tab.md) Addendum 2026-11-09)。初期状態から `<input>` とし (下線で入力可能を示し focus で枠表示)、Enter で前後空白除去後の値を `session_rename` へ送信、Escape で表示中の名前へ戻す。空値および現在名と同値は送信しない
- 送信結果はテキストを出さず input のスタイルのみで示す。応答待ち中は明るさを脈動させ (`prefers-reduced-motion` では静止)、`renamed` / `queued` で通常表示へ戻す。エラー時は入力値を残したまま危険色にし (msg は `title` 属性に設定)、ユーザが値を編集すると解除する
- module 情報が届いていない (`agents` 行に `turn` が無い) セッションでも入力欄は編集可能とし、送信時の `no_module` エラーを上記失敗スタイルで伝える
- input 表示値は `agents` 行の `name` (state file 更新に追従) を使う。編集中 (入力開始〜Enter / Escape) は追従で上書きしない。送信後は送信値を維持し、`agents` 行の `name` が更新された時点 (`renamed` なら即時、`queued` なら turn 後) で追従を再開する。Sessions 一覧等の他箇所を webui が楽観的に先書き換えすることはしない

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| 端末へ `/rename <title>` を打鍵する (hyoui の `input`) | hyoui 外起動セッションには端末が無い。応答中・ダイアログ中は誤入力になり結果検証も不能。module 非搭載用の別経路も増える (DR-0039 §7) |
| 応答中でも module が `$.command.run` の resolve まで待つ | turn 終了まで resolve せず daemon 期限を超過して `rename_failed` になり、実際には成功するのに失敗と誤表示される |
| daemon が facts の `turn` を見て応答中なら module へ聞かずに `queued` を返す | `/rename` 実行には結局 module 送信が必要であり、facts は伝播遅延分だけ古い |
| state file の `name` 変化を確認してから応答する | `queued` 時は turn 終了まで待つことになる。変更後の名前は `agents` 行で自然に追従するため待つ必要が無い |

## Consequences

- protocol にサイドカー依頼 op `session.rename` と ErrorCode `rename_failed` が増え、`terminal_unavailable` が削除される。`session_rename` 応答は `{ ok, title, outcome }` となり、module の `describe` の `ops` に `session.rename` が加わる
- 本 DR 以前の旧 plugin で起動したセッションは、NAME で Enter 押下後 5 秒待って `rename_failed` (無応答) になる。plugin 更新・再起動後から有効になる
- `/rename` は手動入力と同様に transcript と TUI へ `/rename <name>` および「Session renamed to: …」を残す
- 退行防止のテスト観点:
  - user role 以外の `session_rename` は `bad_request` で module へ何も送らない
  - 制御文字・空文字の名前は `invalid_args` で module へ何も送らない
  - 生存 run 無し時は稼働セッションに `no_module`、非稼働セッションに `session_not_found` を返し別経路を試さない
  - main turn 実行中の module は `$.command.run` を待たず `queued` を返し、subagent turn では待つ
  - `$.command.run` が `RENAME_WAIT_MS` 以内に resolve しなければ `queued` を返す
  - module 無応答時は `rename_failed` を返す
  - NAME input の送信中・失敗状態は class で表現され、失敗は値の変更で解除される

## 関連

- [DR-0044](./DR-0044-turn-abort.md) — daemon から module への依頼の前例 (`turn.abort`)、main の turn を覚える関心
- [DR-0035](./DR-0035-user-input-via-composer-fill.md) §3 — サイドカーの依頼と facts の `turn`
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) §7 — module の無いセッションは no_module の 1 状態
- [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §1 — module は engine のイベント処理だけ
- [DR-0029](./DR-0029-async-io-principle.md) 追補 — 遅い op も 1 応答の相関 RPC
