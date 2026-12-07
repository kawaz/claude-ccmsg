# DR-0057: webui ユーザスクリプト (daemon で TS/JS を検査・トランスパイル保存し、有効化したブラウザで起動時ロードする)

- Status: Accepted (2026-11-19、kawaz の依頼と指示を元に統括が決定) — ✅ 実装済み (protocol の `userscript.ts` と ErrorCode `userscript_invalid`、`Paths.userscript` / `Paths.userscriptBuilt`、daemon の `userscript.ts` の `checkUserscript` / `createUserscriptStore` と `server.ts` の 4 つの op、webui の `userscript.ts` の `startUserscript` / `runUserscript` / `importUserscript` / `createUserscriptUtil` / `setDeviceEnabled`、`components/UserscriptGlobals.tsx` の GLOBALS の行・編集の dialog・失敗の知らせ)
- Date: 2026-11-19

## Context

kawaz の依頼 (2026-11-19) の要点:

> TS でユーザスクリプトを足せる機能が欲しい。自分用の webui に、完全にユーザ責任で書くスクリプトを webui 上で保存し、全端末 (PC・スマホ) で同じ動きにしたい (Tampermonkey だと端末ごとに揃えにくい)。daemon が永続化するユーザ設定として持つ。

> GLOBALS に 1 行足す: `userscript: none | enabled (緑) | disabled (赤) [edit]`。edit で開く画面は大きな textarea と保存ボタン。既定の中身は `export async function userscript(util) {}`。

> util は「sid からセッションの情報を JSON で取る」くらいがあればよい。何を書いてもユーザ責任。

> 保存時に daemon でチェックし、エラーなら出力を表示して保存しない。OK なら保存。適用はユーザが自分でリロードする。チェックの目的は最低限「import しただけでエラーが出ない」こと (SyntaxError 等で webui が動かなくなるのを防ぐ)。

続く指示 (同日):

> やらかしたときの救済策として、ccmsg の URL を userscript=off|false で開いたら userscript を disabled (on/off は localStorage) にする経路を置いておく

> サーバ側で enable/disable は不要。デフォルト disable で enable は端末ごとに行うで。

> ユーザは ts/js で書けるが、ブラウザに実行用として import するのは bun で js に build した js。それとは別に edit 開いたときは元コード

## 目的

ユーザ自身が書いたスクリプトで webui の挙動をカスタマイズできるようにする。ソースは daemon の 1 か所で一元管理し全端末から編集可能にしつつ、実行の有効・無効はブラウザ単位で制御する。壊れたスクリプトを書いても webui 本体が生存し、停止・修正できる救済経路を保証する。

増やしたくないもの:

- スクリプト向け API の肥大化 (`util` は依頼範囲のセッション情報取得のみ)
- daemon 側でのスクリプト実行 (daemon は静的検査とトランスパイルのみ行い実行しない)
- スクリプト障害による webui 全体の停止 (ロード・実行失敗は完全に捕捉する)
- 有効/無効状態の二重管理 (ブラウザの `localStorage` のみとし daemon に持たない)

## Decision

```mermaid
sequenceDiagram
  participant U as "ユーザ (GLOBALS [edit] dialog)"
  participant W as "webui (ブラウザ / localStorage)"
  participant D as "daemon (Bun.Transpiler)"
  participant FS as "configDir / stateDir"
  Note over U,FS: "保存・build フロー"
  U->>D: "op: userscript_write { source }"
  D->>D: "scan() で構文・export userscript・import URL 検査"
  D->>D: "transformSync() で TS→JS 変換"
  D->>FS: "userscript.ts → userscript.js の順で原子書込"
  D-->>U: "{ ok: true } (再読込で反映)"
  Note over W,FS: "起動時ロードフロー"
  W->>W: "?userscript=on|off を最優先で localStorage へ反映"
  W->>D: "初回 hello 後に op: userscript_load (有効時のみ)"
  D->>FS: "userscript.js 読込 (欠損・古い時は再build)"
  D-->>W: "built JS"
  W->>W: "Blob URL → dynamic import() → userscript(util) (失敗捕捉)"
```

### 1. 保存時の検査と build (daemon)

`userscript_write` を受けた daemon は、ソースを実行せず `Bun.Transpiler` (`loader: "ts"`, `target: "browser"`) の `scan()` で静的検証する。1 件でも違反があれば保存せず詳細を返す (`loader: "ts"` は JS もそのまま扱える)。

| 拒否条件 | エラー出力 |
|---|---|
| 構文エラー | `userscript.ts:<行>:<列>: <パーサ文>`、該当行、列下の `^` (複数あれば全件、1 始まり) |
| `userscript` の export 欠如 | `export async function userscript(util) { … }` の書式を案内 (`export default` のみ・型 export のみは不可) |
| ブラウザで解決不能な import | `https://` / `http://` 以外の静的 import・文字列動的 import・`export … from` を列挙 (`blob:` URL モジュールでは bare / 相対 / ルートパスが解決不可のため) |

検査通過後、`transformSync()` で JS へ変換する (失敗時も保存しない)。

- daemon で import・実行は行わない (トップレベルで `document` / `window` に触る正常スクリプトを弾かないため、また daemon プロセス保護のため)
- 型検査および実行時エラー検証は行わず、実行時例外は §4 のブラウザ側で捕捉する
- ソース長上限は 512 KiB (`USERSCRIPT_MAX_LENGTH`、`FS_READ_MAX_BYTES` と同値)

`Bun.build` ではなく `Bun.Transpiler` を採る理由: フル URL 以外の import を禁止しているためバンドル対象が無く、`Bun.Transpiler` なら一時ファイルも出力先頭パスコメントも作らずメモリ上で変換完結できる (`Bun.build` は一時ファイルとパスコメント露出が生じる、Bun 1.4.4 実測)。

### 2. 保存先と配信

保存時に元ソースと build 済み JS の両方を保存する。編集ダイアログは元ソース (`userscript_read`) を開き、実行ロードは build 済み JS (`userscript_load`) を配信する。

| ファイル | 内容 |
|---|---|
| `<configDir>/userscript.ts` | ユーザ記述の元ソース (JS 記述でも同一ファイル名) |
| `<stateDir>/userscript.js` | トランスパイル済み JavaScript |

- 元ソースはユーザ自身が編集する設定コード (`config.ts` と同質) のため `configDir` (`${CCMSG_CONFIG_DIR:-${XDG_CONFIG_HOME:-~/.config}/ccmsg}`) に置く。手動編集も許容する
- build 成果物は再生成可能なため `stateDir` に置く。欠損またはソースより古い場合 (手動編集・state 削除後) は `userscript_load` 時に §1 の検査と再 build を実行する (失敗時は `userscript_invalid` を返しページ側で §4 のエラー表示とする)
- 書き込みは隣接一時ファイルへ fsync + rename する原子書込とし、元ソースが symlink (dotfiles 管理等) の場合は `realpath` 先の実体を置き換えて symlink と既存パーミッション (新規は `0644`) を維持する ([DR-0063](./DR-0063-project-auto-mode.md) §2 と同方式)。ソース → build の順に直列書き込みし、途中クラッシュ時は次回ロードで自動再 build される
- 削除 (`userscript_delete`) はソース → build の順に消す。ソース不在なら未保存扱いとし、`userscript_load` は残留 build を返さない (未保存時の削除は `not_found`)

### 3. ブラウザごとの有効化 (`localStorage`) と GLOBALS 行

有効/無効はブラウザの `localStorage` (`ccmsg.userscript`、有効時は `"on"`) のみに持ち、既定は無効とする。

| GLOBALS 表示 | 状態 |
|---|---|
| `userscript: none [edit]` | daemon にスクリプト未保存 |
| `userscript: [enabled ▾] [edit]` (緑) | 保存あり、このブラウザで有効 |
| `userscript: [disabled ▾] [edit]` (赤) | 保存あり、このブラウザで無効 |

- 行内 select でブラウザ単位の有効/無効を切り替える (daemon 通信なし、次回リロードから反映)
- **URL 救済クエリ**: `?userscript=on` / `true` で有効化、`?userscript=off` / `false` で無効化 (大文字小文字不問)。ページ起動時、navigation の URL 正規化やロード判定より前に `localStorage` へ書き込むため、`off` はそのページから即停止し、`on` はそのページから即実行され、以後はクエリ無しでも継続する
- `localStorage` は origin 単位のため、別 endpoint (origin) では独立管理となる
- `[edit]` で `ModalDialog` (狭幅は全画面) を開き、説明文・元ソースの textarea (未保存時は既定テンプレート `export async function userscript(util) {\n}\n`)・保存ボタン・削除ボタン (保存時のみ、`window.confirm` 確認付き)・結果表示・`util` 型リファレンス (`<details>`) を表示する
- 保存失敗時は検査出力を整形表示し、成功時は「保存した。ページを読み込み直すと効く」を表示する (現在ページへの即時適用や有効化切替は行わない)
- 保存有無は接続ごとに `userscript_read` で再取得するため、他端末での保存は再接続・リロードで反映される

### 4. ブラウザでのロードと障害隔離 (webui)

- ページ起動時に有効かつ初回接続 `hello` で保存ありと判明した場合に 1 回だけ、`userscript_load` で JS を取得し `URL.createObjectURL(new Blob([js], { type: "text/javascript" }))` を動的 `import()` して `await userscript(util)` を実行する (再接続では再実行しない)
- 取得・import・トップレベル例外・`userscript` 非関数・実行時 reject のすべてを捕捉し webui 本体を継続動作させる。失敗時は `console.error` (`ccmsg userscript: <名前>: <文>`) と、画面上部の固定バナー (`position: fixed`、エラー内容 + `?userscript=off` の停止案内 + 閉じるボタン) で通知する
- 読み込みは初期描画をブロックせず接続後に非同期実行する
- webui ページに CSP は未設定のため `blob:` module import が通る (将来 CSP を導入する際は `script-src` に `blob:` を含める)

### 5. `util` API

`userscript(util)` に渡す `util` は単一メソッドのみ提供する:

```ts
interface Util {
  /** The session's rows as the webui holds them: its peer row (connected
   * sessions; PeerInfo) and its process row (AgentInfo), each null when the
   * webui has none. null when it has neither. Waits for the first lists. */
  session(sid: string): Promise<{ sid: string; peer: PeerInfo | null; agent: AgentInfo | null } | null>;
}
export async function userscript(util: Util): Promise<void>
```

- webui が保持する `peers` (`PeerInfoSchema`) と `agents` (`AgentInfoSchema`) を、初回一覧到着まで待ったうえで `structuredClone` した複製として返す (スクリプトによる書き換えからページ state を保護)
- その他は提供しない (同一 origin で動作するため DOM・`fetch`・`/ws` はスクリプト自身が直接利用可能)

### 6. 権限

4 op (`userscript_read` / `userscript_write` / `userscript_load` / `userscript_delete`) はすべて user role 限定とし、session role および `hello` 前接続は拒否する。

- user role は既にセッション操作・ファイル書込等の全権を持つため権限拡大にならない
- session role を拒否することでエージェント経由の webui コード注入を防ぐ (ホストファイルへ直接アクセスできるシェルは `config.ts` 等と同等の既存信頼境界にあり、さらに実行にはブラウザ側での明示有効化が必要)

### 7. 保存時のブラウザ側ドライランは入れない

保存前のブラウザ試行 import は導入せず、保存時は静的構文検査、実行時エラーは §4 の障害隔離で受け止める。

### 8. protocol バージョン

追加した 4 op と ErrorCode `userscript_invalid` は webui 専用であり hooks bundle (`hooks/register.bundle.js`) は不変のため、`PROTOCOL_VERSION` は変更しない。

## 未決

- 他端末での保存に対するリアルタイム push 通知 (現状は再接続・リロードで同期)
- 複数端末での同時編集時の衝突検知 (現状は後勝ち)
- `util.session` 返却オブジェクトの安定スキーマ化 (現状は protocol wire 型直結)
- 初期描画前の実行フック (現状は初回接続後のみ)

## Alternatives Considered

| 案 | 採らない理由 |
|---|---|
| 保存時に daemon (Bun) でソースを import 試行する | トップレベルで DOM 参照する正常コードを弾き、無限ループで daemon が停止する |
| 有効/無効を daemon で全端末共通管理する | 壊れたスクリプトが全端末で同時発火し修正端末まで巻き込む (kawaz 2026-11-19「サーバ側で enable/disable は不要」) |
| daemon 側フラグ + ブラウザ側抑止の 2 層管理 | 動作しない原因が 2 箇所に分かれ UX が煩雑になる |
| 配信ごとに都度トランスパイルする | 保存時に build すれば失敗をその場で通知でき、ロード時はファイル読込のみで済む |
| `Bun.build` を使う | 外部バンドル不要で一時ファイルとパスコメントが増えるだけ (§1) |
| Tampermonkey 等のブラウザ拡張に委ねる | 端末間同期の手間が本機能の動機であり、iOS Safari PWA では利用不可 |
| iframe / Worker サンドボックスで実行する | ページ自身の DOM・UI をカスタマイズする目的に反する |
| `config.json` 文字列項目へ埋め込む | 複数行コードの手編集ができず、宣言的設定ファイルの方針にも反する |
| `util` に一覧・入力・購読 API を網羅する | 依頼範囲を超え、同一 origin なので必要ならスクリプトから直接呼べる |

## Consequences

- 有効化したブラウザ上でユーザコードがページと同一権限で動作する。例外は捕捉するが、例外を投げない無限ループ等は `?userscript=off` で手動停止する必要がある
- 新端末・新 origin では既定無効のため、手動で有効化するまで動作しない
- v1 daemon の永続ファイルが増える ([DR-0036](./DR-0036-retire-rooms-for-p2p.md) §3 に対するユーザ明示要求の例外)
- Bun 1.4.4 実測: `scan()` は構文エラー時に `BuildMessage` または `AggregateError` (1 始まり `line` / `column` / `lineText`) を投げ、`export type` は `exports` に出ず、`require()` は `imports` に出ない。JS ソースは `transformSync()` でそのまま通過する
- webui の `Bun.build` (`minify`, `splitting`) は動的 `import(url)` をそのまま保持することを確認済み
- 隔離 daemon + headless Chromium (1255) / WebKit (2391) の 1280px・390px で保存拒否・リロード実行・`?userscript=off`/`on`・例外時生存・`blob:` import を検証済み (実機 iOS/macOS Safari は未検証)

## 関連

- [DR-0043](./DR-0043-sidebar-folds-and-globals.md) §5 — GLOBALS に置くもの (本 DR が 1 行足す)
- [DR-0052](./DR-0052-secret-handoff-to-session.md) — webui からの user role だけの op の前例
- [DR-0002](./DR-0002-daemon-supervision.md) §1 — state / config / data の置き場
