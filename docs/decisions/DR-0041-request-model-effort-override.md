# DR-0041: webui から走行中のセッションの model / effort を request 単位で上書きする

- Status: Accepted (2026-10-26、kawaz 裁定) — ✅ 実装済み (protocol の `RequestOverrideSchema`・op `request_override`・`user_prompt` の `model` / `effort`・サイドカーの `request.override` と `prompt.send` の `override`・facts の `request_override`・push `request_overrides` / `request_override`、daemon の通しの保持と名乗り直しでの再送と変更の配送、module の関心 `request-override`、§6 の select: サイドカーの `request.override` の `clear_once`、webui の FAB の effort の select・Status タブと状態行の通しの select と [適用])。実機の確認は [findings 2026-10-26-request-override-verify](../findings/2026-10-26-request-override-verify.md) と [findings 2026-10-28-dr-0041-ui-verify](../findings/2026-10-28-dr-0041-ui-verify.md)
- Date: 2026-10-26

## Context

走行中のセッションの effort や model を webui から一時的に変更したい場面がある (例: 軽い一言を高い effort で送ってしまい tool 連鎖が始まった時に、次の request から即座に `low` へ落としたい)。

Claude Code 組み込みの `/model` / `/effort` はこの用途に使えない ([findings 2026-10-26-mods-command-run-builtin](../findings/2026-10-26-mods-command-run-builtin.md)、2.1.310 実測):

- `$.command.run({ command: 'model' | 'effort', args })` は既定値として `settings.json` へ永続保存され、後続の全セッションに影響してしまう
- `config.set` を deny して保存だけを止めると切替自体が取り消される
- 一方、`turn.step` hook で `next({ ...e, model, effort })` と差し替えれば、`settings.json` や `/model` の状態に影響せずその request の `model` と `output_config.effort` のみを変更できる (ただし `$.session.model()` や `e.model` / `e.effort` は元の値のまま残る)

kawaz 2026-10-26 裁定により、次の 2 層の上書きを導入する。

- **通しの上書き (session override)**: セッション単位で保持し、リアルタイムに変更・解除可能 (`effort` / `model` とも任意)
- **単発の上書き (one-shot override)**: プロンプト送信 1 回分。送信と一緒に届き、その turn 終了まで有効。同一 field では単発が通しに勝つ

主役は `effort` (気軽に変える操作) であり、`model` 切替は prompt cache を破壊して高コストなため補助的な位置付けとする (Consequences)。

## Decision

```mermaid
sequenceDiagram
  participant UI as webui (FAB / Status タブ / 状態行)
  participant D as daemon
  participant Mod as hooks module (request-override)
  participant CC as Claude Code (main turn.step)

  alt 通しの上書き (📌 / 🏛️ リセット)
    UI->>D: request_override (session_id, model?, effort?)
    Note over D: session_id ごとに設定 field をメモリ保持
    D->>Mod: request.override (通し全体 + clear_once)
    Note over Mod: 通し更新・対象 field の単発クリア
  else 単発の上書き (⏱️、FAB 送信時)
    UI->>D: user_prompt (model?, effort?)
    D->>Mod: prompt.send (override)
    Note over Mod: prompt.submit 前に単発を有効化 (turn.complete で消滅)
  end

  CC->>Mod: turn.step (main のみ、agentId ありは素通し)
  Note over Mod: 各 field を 単発 ?? 通し ?? 元の値 で解決
  Mod->>CC: next (差し替え後 model / effort)
  Mod->>D: session_facts (request_override: session / once)
  D-->>UI: ev:request_override (全タブへ同期)
```

### 1. 差し替えは module の main thread の `turn.step` で行う

- hooks module の関心 `request-override` が、通しの上書き (ユーザ設定 field のみ) と単発の上書きを保持する
- 通し未設定の field はセッション自身の値 (`model` は `$.session.model()`、`effort` は差し替え前 `e.effort`) に従うため、端末での `/model` / `/effort` もそのまま効く。単発は空から始まる
- main thread の `turn.step` で field ごとに **`単発 ?? 通し ?? 元の値`** の順で決定し、上書きのある field のみ差し替えて `next` へ渡す (上書き無しなら無加工で通す)
- subagent / teammate の request (`e.agentId` あり) は独立に起動時指定されるため素通しする
- 組み込み `/model` / `/effort` の `$.command.run` 呼び出しは使わない

### 2. 値の語彙

- `effort`: `low` / `medium` / `high` / `xhigh` / `max`、`model`: `mythos` / `fable` / `opus` / `sonnet` / `haiku` (`LaunchEffortSchema` / `LaunchModelSchema`、[DR-0018](./DR-0018-session-launcher.md) §3 と共通の `RequestOverrideSchema`)
- `model` は family 別名のまま engine へ渡し、元 request の `e.model` が `[1m]` 終わりの時のみ `[1m]` を付与する (例: `claude-opus-5-5[1m]` を `sonnet` へ上書き → `sonnet[1m]`。具体モデル ID 解決と `context-1m-…` ヘッダ付与は engine に委ね、2.1.310 で確認済み)
- 不正値は daemon が `invalid_args` で拒否する

### 3. 通しの上書きの経路

webui (`user` role) → daemon op `request_override` → daemon 保持 → 対象セッションの全生存 run へ `request.override` → module。

- **op `request_override { session_id, model?, effort? }` (`user` role 限定)**: JSON Merge Patch と同じく、未指定は維持、`null` は解除、値指定は設定とする
- **module への適用**: daemon はユーザ設定済み field を `session_id` ごとにメモリ保持し、変更後全体を全生存 run へ同時送信する (二重適用害がないため)。module は通しを置き換え、変更された field を単発からも外して次 request から即座に反映する。応答の `delivery` は `applied` / `unconfirmed` / `no_module`
- **再送と再起動時の復元**:
  - run の名乗り (`sidecar_hello` / `module_hello`) 時に daemon が通しを持っていれば再送する (保持するのはユーザ設定 field のみ。実効値を送ると未設定 field が固定化され端末 `/model` が効かなくなるため)
  - daemon 再起動で通しを忘れても、対象セッションから最初に届いた `session_facts` の `request_override.session` と元値 (`facts.model` / `facts.effort`) を比較し、異なる field を launch 語彙へ写して通しを復元する (初回 1 回のみ、既に人の操作を受けたセッションには適用しない)
- **消去契機**: 明示解除 (両 field `null`)、daemon 再起動、およびセッション再起動 ([DR-0028](./DR-0028-session-kill.md) — 起動入力へ引き継いだ field のみ旧プロセス消滅確認時に通しから削除し、resume 後の端末 `/model` 変更を阻害しない。未引継 field は残して再送する)。セッション終了のみでは消さない。module は `/clear` / `/resume` による `session_id` 変更時に通し・単発を破棄する
- **resume / fork 時の参照元**: セッション再起動 (DR-0028 手順 3) や resume 起動 (DR-0018 §3.2) では、省略された `model` / `effort` を daemon の通しではなく facts の実効値 (無ければ transcript 末尾) から埋める。fork / resume の新 `session_id` へ通しは引き継がれない

### 4. 単発の上書きの経路と寿命

webui → daemon op `user_prompt` (`model?` / `effort?`) → `prompt.send` (`override?`) → module。常にプロンプトと一緒に届き、投入された時のみ効く。

- module は `prompt.send` の `override` を受付待ち (`awaiting`) とともに保持し、該当文の `prompt.submit` の **`next` 呼び出し前**に有効化する (`next` resolve 後では初回 request に間に合わない場合があるため)。`drop` で終わった場合は未適用なら取り消す
- 有効化された単発は直後の main `turn.start` または `turn.step` でその turn に結び付き、その turn の main `turn.complete` で消える
  - idle 送信: その文の turn の初回 request〜turn 終了まで
  - turn 実行中送信: queued prompt が入る進行中 turn の次 request〜その turn 終了まで (進行中 turn が追加 request なしで終わった場合は次 turn に結び付く)
- 同一 field は単発が通しに勝ち、別 field なら併用可。単発適用中に別の単発付き送信が受理されると新しい方へ置き換わる

### 5. 変更のイベントと表示

engine 側表示 (`/model` picker、`$.session.model()`) は変わらないため、ccmsg 側で実効値を表示・同期する。

- **facts と push**: module は `session_facts` ([DR-0035](./DR-0035-user-input-via-composer-fill.md) §3) に `request_override: { session, once }` を含めて送る (`facts.model` / `facts.effort` は元値のまま)。daemon は前回値と比較し変化があった上書きのみ `ev: "request_override" { session_id, target, model, effort }` を全 `user` role 購読者へ配信する (subscribe 時には全件を `ev: "request_overrides"` で配信、空でも送る)
- **表示箇所の統一**: TL 下の状態行 ([DR-0020](./DR-0020-session-status-tab.md) Addendum 2026-10-25)・Status タブの MODEL / EFFORT・FAB の effort は、共通の畳んだ表示テキスト (`valueInForce`、§6.1) を使う (状態行専用の色・hover 説明は付けない、kawaz 2026-11-10)。状態行は FAB との誤クリック防止のため枠全体を押せなくし、`model` / `effort` 値と展開中 select・`[適用]` のみ押せるようにする。サイドバー SESSIONS 行の `model/effort` ([DR-0053](./DR-0053-session-row-values-from-transcript.md) §4) も同じ実効値 (`requestValueInForce`) を無印・family 短名で表示する
- **元値の基準 (`engine`)**: 印や 🏛️ 判定の比較対象となるセッション自身の元値は、module の facts 値を daemon が `session_status` の `context.engine: { model?, effort? }` として載せる (transcript 行は上書き後実効値を持つため使わない)。facts 不在時は `engine` が無く 🏛️ を出さない

### 6. FAB、Status タブと状態行の選択

3 箇所とも 1 field = 1 ネイティブ `<select>` (`<optgroup>` 分類) を使う。静止時は select を隠して押せると分かる点線下線テキスト (`low` / `⏱️high` / `📌high`) を出し、クリック時のみその場で select を描画・focus・`showPicker()` する。option 選択・blur・Esc でテキストへ戻る (未送信 / 未適用変更がある間は選択中 option のテキストを表示し、Status タブ・状態行では横に `[適用]` を出す)。

#### 6.1 印と選択

| 印 | 表すもの | 選択時の意味 |
|---|---|---|
| (無印) | 現在の実効値 | 何もしない (ラベルは `単発 ?? 通し ?? 元` に適用層の印を付与) |
| `⏱️` | 単発 (`once`) の値 | 次に送る turn の間だけその値にする (§4) |
| `📌` | 通し (`session`) の値 | turn 終了後も維持する値にする (§3) |
| `🏛️` | セッション自身の値 (`engine` の値) | 当該 field の単発・通し両方をリセットして元値に戻す |

- `🏛️` は通しの群でセッション自身の値の位置に `📌` の代わりに出る (元値不明時・語彙外時はすべて `📌`)。通しが元値と同じ時は無印で表示する
- 上書き無しの `in effect` ラベル: `effort` は `engine` 値 (不在時は context 値)、`model` は transcript の応答モデル ID から `claude-` を除いた正確な値 (`fable-5-2` 等。切替直後や上書き応答後で family が異なる間のみ `engine` の別名を表示)。model 末尾には計測済み context window (`fable-5-2[1m]`、`📌sonnet[1m]`) を付与する

#### 6.2 select の中身

群の順は `in effect` (1 件) → `turn` (`⏱️`、元値も含む) → `session` (`📌` と `🏛️`)、群内は launch 語彙順 (§2)。`fable / low` で上書きなしの例:

```
-- in effect --
low
-- turn --
⏱️low ⏱️medium ⏱️high ⏱️xhigh ⏱️max
-- session --
🏛️low 📌medium 📌high 📌xhigh 📌max
```

`model` select も同構成で、`🏛️` 位置は `engine.model` から抽出した family で決定する (model 上書き応答後も `🏛️` はセッション自身の family 位置に留まる)。

#### 6.3 FAB (`SessionInputComposer`)

- `effort` select のみを送信ボタンの左隣 (同一行) に配置する (`model` は FAB に置かない)。群は `in effect` / `turn` / `session` の 3 つ
- **送信が適用を兼ねる**: 選択だけでは送らず、プロンプト送信時に `⏱️` は `user_prompt.effort` に載せ、`📌` / `🏛️` は先に `request_override` (値または `null` リセット) を送って返事を待ってから `user_prompt` を送る (`applied` 以外なら理由を出しつつ `user_prompt` は継続送信。通し変更は送信成否と独立に残る)。送信受付後は `in effect` に戻し、未達・未確認時は選択を残す

#### 6.4 Status タブと状態行

- Status タブ (計器区画の LIVE と CONTEXT の間、MODEL → EFFORT の順、[DR-0020](./DR-0020-session-status-tab.md) Addendum 2026-11-09) と状態行の `model` / `effort` で同一部品 (`SessionOverrideField`) を使う
- 群は `in effect` と `session` (`📌` / `🏛️`) の 2 つ (`turn` 群なし。単発適用中は `in effect` が `⏱️high` と表示)
- `in effect` 以外を選んだ時のみ横に `[適用]` を出し、押下で `request_override` を送信する (上書き無し時に `🏛️` を選んでも冪等に送信可)。応答後は `in effect` に戻り変更イベントで再描画、失敗時は選択を残して理由を表示 (状態行の理由は 4 秒で自動消去、Status タブは次回選択まで保持)。状態行は省略記号で切らず ` / ` 区切りで折り返す

#### 6.5 🏛️ の選択肢を選んだ時のリセットの流れ

1. webui が `request_override` で対象 field に `null` を送る (例: `{ effort: null }`)
2. daemon が通しから対象 field を消し、module へ `request.override` (`clear_once` 付き) を送る (§3)
3. module が通し・単発の双方から対象 field を外す (通しが元々無くても単発を外す)
4. 実効値変化により module が `session_facts` を送り、daemon が `ev: "request_override"` を全 webui へ配信する
5. webui は単発なし・通し = 元値として、畳んだ表示を無印 (`low`) に戻す

#### 6.6 実装への影響

- **protocol**: 新 op は増やさず `request_override` の `null` でリセットを表現。サイドカー `request.override` の args に `clear_once` (patch で名指しされた field 名配列、再送時は省略) を追加。`SessionContextUsageSchema` に `engine: { model?, effort? }` を追加
- **module (`hooks/request-override.ts`)**: `requestOverrideSet` で単発クリア対象を `clear_once` 指定 field まで広げる
- **daemon (`packages/daemon/src/request-override.ts`)**: `namedFields` を `clear_once` に載せて送信、`contextWithFacts` で `engine` を付与
- **webui**: `request-override-view.ts` (`overrideGroups` / `requestValueInForce` / `valueInForce` / `requestValueTexts`)、`RequestOverridePicker.tsx` (`OverrideSelect` / `SessionOverrideField` / `ContextLine`)、`SessionInputComposer.tsx` を実装

## 裁定 (kawaz 2026-10-26)

1. **通しの上書きを daemon が保持する**: 採用。`session_id` ごとにメモリ保持し run 名乗り時に再送する (§3)
2. **subagent には効かせない**: `agentId` 付き `turn.step` は素通しする (§1)
3. **変更 op は通しのみ、単発はプロンプト送信に乗せる**: `request_override` (§3) と `user_prompt` の `model` / `effort` (§4)、寿命は `turn.complete` まで
4. **通しの変更は単発も更新する**: 単発適用中でも通し変更を次 request から反映する (§3)
5. **変更は daemon がイベントで全タブに配信する**: 実効値変化時のみ配信し全タブ同期する (§5)
6. **実効値の表示と印**: 採用 (実効値が元値と異なる時に印を付与、§5)
7. **model 上書きと `[1m]` の付け方**: 採用 (§2)
8. **`/clear` / `/resume` で上書きを捨てる**: 採用 (§3)
9. **通しの初期値はセッション自身の値**: 未設定 field は元値に従う (§1)
10. **主役は effort**: `model` 変更も置くが `effort` を優先する (§5、Consequences)

## 裁定 (kawaz 2026-10-28)

11. **選択表示は現在適用中の層と値**: `⏱️` / `📌` / 無印、群は `in effect` / `turn` / `session` のネイティブ `<select>` (§6.1、§6.2)
12. **`🏛️` は engine 値のラベル、選択で単発・通し両方をリセット**: (§6.5)
13. **FAB は effort のみ**: 送信が適用を兼ねる (§6.3)
14. **Status タブは model と effort を同型 select で表示**: 群は `session` (`🏛️` 含む) のみ、変更時のみ `[適用]` を出す (§6.4)
15. **状態行も Status タブと同一部品にする**: 裁定 10 の「状態行で model を一段奥に置く」形を置換。単発専用行も廃止し畳んだ表示 (`⏱️high`) で示す (§5、§6.4)
16. **FAB の `📌` / `🏛️` は `request_override` → `user_prompt` の順で送る**: `user_prompt` 未達時も通し変更が残る挙動を許容 (§6.3)
17. **元値が語彙外の時は `🏛️` を出さない**: すべて `📌` とし、上書き無し時の `🏛️` 適用も冪等に許可 (§6.1、§6.4)
18. **model 候補は別名、`🏛️` 位置は `engine.model` の family**: `engine` 値は module facts から取得し、実行結果の model 表示と分離する (§5、§6.2)
19. **静止時は select を隠す**: 点線下線テキストで表示し、クリック中のみ select 化する (§6)

## 裁定 (kawaz 2026-10-30)

20. **状態行の値はその位置で select 化する**: 別行・別パネル・閉じるボタンは出さない (§5、§6.4)
21. **FAB の effort は送信ボタンの左隣に置く**: 単独行を使わない (§6.3)

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| `$.command.run('model' / 'effort')` で組み込み切替を呼ぶ | `settings.json` へ既定値として保存され全セッションに波及する |
| `config.set` を deny して保存だけ止める | 切替自体が取り消され、`/effort` は `config.set` を起こさない |
| engine の表示 (`/model` picker 等) に合わせる | mods から session 限定で engine 状態を変える口がない |
| module がモデル別名→具体 ID 変換表を持つ | 新版ごとに陳腐化し `ANTHROPIC_DEFAULT_*_MODEL` 環境変数とも乖離する |
| 通しの上書きを module のみで保持する | module 再読込時に意図が消える。daemon 保持なら名乗り直しで復元できる |
| 単発を別 op (`request_override` の `target: "once"`) にする | 送信前に投げて送らないと意図しない次 turn に効く。プロンプト同伴なら確実 |
| `session_status` snapshot に状態を持たせる | 当該セッション未表示タブに同期されない。イベント配信なら全タブ・全端末で一致 |
| subagent にも上書きを効かせる | subagent は明示指定で起動するため main 上書きの波及は誤動作になる |

## Consequences

- 上書きは engine 状態を変えないため端末 `/model` や Claude Code status line からは見えない。端末 `/model` は元値を変え、未上書き field にのみ反映される
- 旧版 module では `request.override` が `unconfirmed` となり印も出ない (再起動で解消)
- Claude Code 2.1.312 の制約: セッションで最初に tool を使う turn 内の `tool_result` 送信 request には `turn.step` の effort 変更が効かず前 request 値が維持される (2 回目以降の turn では正常、[findings 2026-10-28-dr-0041-ui-verify](../findings/2026-10-28-dr-0041-ui-verify.md))。ccmsg 側では対処不可
- FAB で単発選択した文が turn を開始しない場合 (`/compact` 等)、単発は次に始まる turn へ結び付く
- `model` の `[1m]` 付与は元 request に従う (`haiku[1m]` 等、1M 非対応モデルでの実 API 挙動は未確認)
- `model` 上書きの付け外しは prompt cache を無効化してコストが跳ねるため UI 上 `effort` を主役に置く (`effort` 変更は cache を切らない)

## 関連

- [findings 2026-10-26-mods-command-run-builtin](../findings/2026-10-26-mods-command-run-builtin.md) — 差し替え根拠の実測
- [DR-0035](./DR-0035-user-input-via-composer-fill.md) — webui → daemon → サイドカー → module 経路、facts
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) — module の関心分割と `bus`
- [DR-0040](./DR-0040-permit-request-tool.md) — 購読時全件 + 変化時個別 push の流儀
- [DR-0020](./DR-0020-session-status-tab.md) — Status タブと TL 下の状態行
- [DR-0018](./DR-0018-session-launcher.md) — model / effort の語彙
