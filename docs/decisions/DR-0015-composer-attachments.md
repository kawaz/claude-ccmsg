# DR-0015: Composer 添付ファイル機能

- **Status**: Proposed
- **Date**: 2026-07-14
- **前提**: [DR-0001](./DR-0001-central-daemon-architecture.md) の room model、[DR-0003](./DR-0003-wire-protocol.md) の post、[DR-0004](./DR-0004-webui-architecture.md) の HTTP transport (webui backend)、[DR-0010](./DR-0010-timeline-markdown-rendering.md) の Markdown rendering
- **記述規約**: DR-0001 と同じ ([kawaz] / [提案] / [保留])

## 1. Context / 動機

kawaz が新機能を発案 (verbatim §6):

> ROOM の入力フォーム左側に画像アップロードボタン (iOS の写真ライブラリ) とファイルアップロードボタン (ダウンロードとか iCloud ファイルなどの選択のやつ) を置きたい。

現状の Composer はテキスト入力のみで、webui から room を見ながら画像やファイルを共有する手段がない。iOS PWA からの共有導線を含めた UX 補完として導入する。

## 2. Decision

```mermaid
sequenceDiagram
  participant UI as webui Composer
  participant D as daemon HTTP
  participant FS as TMPDIR / stateDir
  participant AG as Claude Agent (同 UID)

  UI->>D: POST /attachment (multipart/form-data)
  D->>FS: UUID.ext を保存
  D-->>UI: {ok:true, uuid, ext, size, mime, path, name}
  Note over UI: 本文に [FILE1] 挿入 / 添付一覧に FILE1: name 表示
  UI->>D: post (送信前に [FILE1] → [FILE1:name](path) へ置換)
  Note over UI: 受信表示: 画像は GET /attachment/UUID.ext でインライン表示
  AG->>FS: path を直接 Read / Bash で参照
```

### 2.1 添付保存先とライフサイクル [kawaz]

- **保存場所**: `TMPDIR/claude-ccmsg-<uid>/attachment/<UUID>.<ext>` (`<uid>` は daemon プロセスの effective uid、`TMPDIR` は `os.tmpdir()` 相当。CLI が spawn する daemon の `TMPDIR` は OS の利用者ごとの一時ディレクトリ、[DR-0002](./DR-0002-daemon-supervision.md) §2)
- **ファイル名**: **UUID + 拡張子** とし、元のファイル名はメタデータおよび Markdown リンクのラベルで保持する
- **cleanup**: **OS の `TMPDIR` 削除ポリシーに任せる** [kawaz]。daemon は削除も再起動時スキャンも行わない
- **可視性**: 同一 UID の全プロセスから読み取り可能 (同一 UID trust、DR-0001 §5)

### 2.2 Upload 経路 [提案]

- daemon の HTTP transport (DR-0004) に **`POST /attachment`** エンドポイントを追加する
- **Body**: `multipart/form-data`、`file` フィールドでバイナリ送信する
- **Response**: `{ok: true, uuid, ext, size, mime, path}`
  - `uuid`: 生成した UUID (拡張子なし)
  - `ext`: 元ファイル名から抽出した拡張子 (`.` 込みで正規化、未知なら空文字)
  - `size`: バイト数
  - `mime`: 判定した MIME (`Content-Type` または拡張子ベース)
  - `path`: 保存先のフルパス (エージェントが Read / Bash で開く用途。同一 UID trust の下で公開可)
- **WS 経由アップロードは不採用**: base64 エンコードで 33% のオーバーヘッドが生じ、WS フレーム上限 (通常 16MB) にもすぐ達する。HTTP multipart ならバイナリのままストリーム処理も可能である
- **サイズ上限**: [保留] daemon config で調整可能にする (既定案: 50MB)。超過時は `413` を返す

### 2.3 添付 metadata の protocol 追加 [提案]

- `AttachmentUploadResponse`: `{ok: true, uuid, ext, size, mime, path, name}` (`name` = 元ファイル名の basename)
- **msg jsonl に専用フィールドは追加しない**: 添付は本文の **Markdown 記法** として表現し (§2.4)、DR-0010 のレンダリング経路へそのまま乗せる。既存の `read` / `subscribe` / store を無変更で対応できる

### 2.4 本文への markdown 記法埋め込み [kawaz]

- upload 成功時、Composer は本文の**カーソル位置または末尾**に `[FILE<N>]` プレースホルダを挿入する (`N` は Composer 内 1 始まりの連番)。カーソルが行頭なら `[FILE<N>]\n` を 1 行として挿入してカーソルを次の行頭へ進め (連続挿入すると `[FILE1]\n[FILE2]\n`)、行の途中なら改行を足さない (`aiu[FILE1]`) (kawaz 2026-12-03)
- 送信時、Composer が本文の `[FILE<N>]` を `[FILE<N>:<filename>](<path>)` に**置換してから post** する [kawaz]。置換は webui クライアント側の責務とし、daemon は関与しない
- 保存される msg jsonl には最終形の Markdown リンクが記録される
  - Composer 入力例: `これ見て [FILE1] と [FILE2] を確認`
  - 送信本文例: ``これ見て [FILE1:diagram.png](/tmp/claude-ccmsg-501/attachment/abc-...png) と [FILE2:notes.pdf](/tmp/claude-ccmsg-501/attachment/def-...pdf) を確認``

### 2.5 Composer UI [kawaz]

- **アップロードボタン** (入力フォーム**左側**):
  - 画像アップロードボタン (`<input type="file" accept="image/*" capture="library">` — iOS で写真ライブラリを開く)
  - ファイルアップロードボタン (`<input type="file">` — iOS でファイル App / iCloud を開く)
- **選択即アップロード**: ファイル選択時点で即座に非同期アップロードを開始し、メッセージ自体は送信しない [kawaz]
- **進捗表示と送信制御** [kawaz]: XHR の `upload.onprogress` または `fetch` + `ReadableStream` で進捗を監視する
  - 添付一覧の各エントリに状態 (`uploading` / `done` / `error`) を持たせ、アップロード中は「アップロード中… 42%」等を表示する
  - [提案] アップロード開始時点で `[FILE<N>]` を挿入し、完了時にファイル名を確定、失敗時は削除ボタンを目立たせる (中断・削除で本文から `[FILE<N>]` も除去)
  - 未完了のアップロードが残っている間は送信ボタンを無効化 (または送信時に全 upload の完了を待機) する
- **添付一覧表示**: 入力欄の下に `FILE<N>: <filename>` (アップロード中は進捗併記) を小さめフォントで並べ、送信または × ボタンで除去する
- **クリップボード貼り付け**: `paste` イベントで `ClipboardEvent.clipboardData.items` に `image/*` があればファイルとして抽出し、同じ upload 経路へ流す [kawaz]。ファイルを含まない貼り付けの `text/html` は Markdown に変換して挿入する ([DR-0065](./DR-0065-paste-html-as-markdown.md))
- **ディレクトリの paste / drop**: Finder のディレクトリも `kind: "file"` として届くが、`webkitGetAsEntry()` がディレクトリを返す item は添付せず、basename のみをテキストとしてキャレット位置へ挿入する (ブラウザからはフルパスを取得できない。フルパスが必要な場合は Finder の「パス名をコピー」(⌘⌥C) を使う)

### 2.6 添付表示 (受信側の rendering)

- 既存の Markdown rendering (DR-0010) を利用する:
  - `[FILE<N>:<name>](<path>)` を Markdown リンクとして解釈する
  - 画像 MIME の場合、webui は `path` を daemon の HTTP エンドポイント `GET /attachment/<uuid>.<ext>` に置換してインライン表示する (`file://` はブラウザのサンドボックス上読めないため daemon 経由が必須)
  - daemon が state dir 配下へ移した添付 (FAB キューの下書きとコメント添付、[DR-0062](./DR-0062-comments.md) P29) も同様に扱う: パス末尾が `/sessions/<sid>.att-<uuid><ext>` (ファイル名全体がその形式) であれば `/attachment/<sid>.att-<uuid><ext>` へ置換する。state dir の場所は環境依存のためパス先頭は見ず、ファイル名形式の判定 (`isKeptAttachmentName`) を protocol で daemon・webui 共通にする
  - エージェント (Claude Code プロセス) は同一 UID trust の下で `path` を直接 Read / Bash で開く

### 2.7 daemon の HTTP endpoint `GET /attachment/<uuid>.<ext>` [提案]

- アップロード済み添付をブラウザから取得するための読み取り専用エンドポイント
- **認可**: 同一 UID trust の下で追加認可は置かない。GET にはブラウザが `Origin` を付与しないため DR-0004 §3 の `Origin` 検証では絞られず他サイトからも到達しうるが、読み取り専用かつ UUID v4 のファイル名を知る必要がある
- **`GET /attachment/<sid>.att-<uuid>.<ext>`**: state dir 配下 (`<stateDir>/sessions/`) へ退避した添付 (DR-0062 P29) も同じ規則 (認可・Content-Type・inline・下記セキュリティヘッダ) で配信する。配信対象はファイル名全体が `<sid>.att-<uuid><ext>` 形式 (`sid` はセッション id 形式、`uuid` は UUID v4、`ext` は `.` + 英小文字・数字 1〜16 文字または空) のファイルに限定し、`sessions/` 内の他ファイル (`<sid>.json`・`<sid>.comments.jsonl`・`<sid>.queue.jsonl` 等) や形式不一致・`/` や `..` (エンコード済み含む) を含む名前は 404 とする
- **応答ヘッダ**:
  - `Content-Type`: アップロード時に判定した `mime`
  - `Content-Disposition`: `inline` (強制ダウンロードしない)
  - `Content-Security-Policy: sandbox` と `X-Content-Type-Options: nosniff`: ユーザやエージェントが書いたファイルを webui と同一 origin から配信するため、HTML / SVG をタブや iframe で開いても opaque origin としてスクリプト実行を遮断する (`<img>` 描画や PDF・テキスト閲覧には影響しない)。例外として `audio/*` と `video/*` は `nosniff` のみ付与する (スクリプト実行可能な文書型ではなく、`sandbox` 下では Chromium がタブ上の音声・動画を読み込まないため。全体方針は DR-0004 §3)

## 3. Alternatives considered

| 案 | 判定・理由 |
|---|---|
| WS で base64 アップロード | 不採用。33% のオーバーヘッドと WS フレーム上限の問題がある (§2.2) |
| 添付をストレージ (`~/.local/share/ccmsg/attachments`) に恒久保存 | 不採用 [kawaz「tmp なので OS 任せで放置で ok」]。ディスク圧迫とプライバシー残留を避けるため一時領域が適切 |
| msg jsonl に添付専用の構造化フィールドを追加 | 不採用。既存の Markdown rendering 経路に乗せる方が単純で表示 UI の追加コストが小さい |
| daemon 側で `[FILE<N>]` → Markdown リンクへ置換 | 不採用。クライアント側で送信前に最終形へ確定させ、post リクエスト = 保存本文とする方が責務が明快 |
| 元ファイル名で保存 | 不採用。同名衝突とパストラバーサル懸念がある。UUID 保存とし元ファイル名は Markdown リンクのラベルで保持する |

## 4. 実装スコープ

### 4.1 protocol (`packages/protocol/src/index.ts`)

- `AttachmentUploadResponse` 型 (HTTP エンドポイント用、WS 応答型とは別ファミリー)
- `ErrorCode` は既存の `bad_request` 等で賄う (専用コード追加は保留)

### 4.2 daemon (`packages/daemon/src/server.ts`) と HTTP layer

- **`POST /attachment`**: bun 標準の multipart parser で受信し、`TMPDIR/claude-ccmsg-<uid>/attachment/` を `mkdir -p`、UUID v4 + 拡張子で保存して応答する。サイズ上限チェック (既定 50MB、超過は 413) を含む
- **`GET /attachment/<uuid>.<ext>`**: パストラバーサル対策 (UUID 形式 + 英数字拡張子検証)、ファイル存在確認 (OS 削除済みなら 404)、`Content-Type` + `Content-Disposition: inline` + セキュリティヘッダで配信する

### 4.3 webui (`packages/webui/src/client`)

- `Composer` 拡張: 添付一覧 state (`{n, name, uuid, ext, size, mime, path}[]`)、左側の添付ボタン 2 種 (画像 / ファイル)、`<input type="file">` の `onChange` および `paste` イベントからの `POST /attachment` 送信、本文への `[FILE<N>]` 挿入、送信時の置換
- 添付一覧表示は別コンポーネント (`ComposerAttachments.tsx` 等) に分離する [提案]

### 4.4 SKILL (`skills/ccmsg/SKILL.md`)

- **添付ファイル**節を新設し、Markdown リンク形式 (`[FILE<N>:<name>](<path>)`)、同一 UID trust 下での直接 Read / Bash、および `TMPDIR` 由来の一時ファイルである旨 (長期保存非保証) を明記する

## 5. Open questions

- **サイズ上限**: 既定 50MB とするか config で調整可能にするか — 実装時判断 [保留]
- **画像 MIME 判定**: magic bytes による sniff を daemon で行うか拡張子ベースで足りるか — [提案] 拡張子ベースで開始し、誤判定が出たら sniff を追加
- **同一 UUID 衝突**: 実質発生しないが既存ファイルがあった場合に上書きするかエラーにするか — [提案] 存在チェックして既存なら 500 エラー
- **webui 側の画像インライン表示**: MIME を見て `<img>` にするかリンクのままにするか — [提案] `image/*` は `<img>` に置換し、その他はリンクのまま表示
- **エージェントへのパス通知**: 本文の Markdown リンク (`[FILE<N>:name](path)` の `path` 部分) を読むだけで足りるため追加 hint フィールドは不要 [提案]

## 6. verbatim (kawaz 2026-07-14)

> ROOMの入力フォーム左側に画像アップロードボタン（iOSの写真ライブラリ）とファイルアップロードボタン（ダウンロードとかiCloudファイルなどの選択のやつ）を置きたい。ファイルや画像選択したら即送らず入力欄の下に添付ファイルがあるかのように表示しておくだけでメッセージ送信と共にファイルも送りつける。クリップボードにmimeがimageが入ってればペーストで添付したい。ファイル自体はwsに乗せるとデカくて気になるなら別postでも良いやり易い形でok。添付した時点で即uploadで送る。送る際「UUID.拡張子」で送りフォーム下に「FILE1:ファイル名」みたいなのを小さめフォントで並んで存在アピールしてれば良い。添付ファイルはTMPDIR/claude-ccms-{uid}/attachment/UUID.ext とか適当な場所に置く。アップロードしたらメッセージ本文にのカーソル位置または末尾に [FILE1] とテキスト挿入。送信時には [FILE1] の部分を `[FILE1:ファイル名](フルパス/uuid.ext)` に書き換えてjsonlに記録して通知を送る。アップロード一時ファイルの削除はtmpなのでOS任せで放置でok。

(kawaz 原文の `claude-ccms-` は typo、実装では `claude-ccmsg-` を採用)

## 7. Next steps

1. 本 DR を kawaz 確認のうえ Accepted へ
2. 実装: daemon HTTP endpoint (`POST` / `GET`) → protocol 型追加 → webui Composer 拡張 → SKILL 追記の順で 1 バッチ
3. 1on1 実装バッチ完了後、または並行して実施
4. v0.28.0 想定 (additive feature、minor bump)
