# DR-0019: fs_write (webui Files からの新規ファイル作成、docs/inbox 先行)

Status: Withdrawn (2026-11-22、kawaz 指示) — ❌ 撤退 (Files の「+ メモ」は要らない。fs_write の op も他に使い手が無いので、protocol・daemon・webui から消した)
Date: 2026-07-16
Sponsor: kawaz + 続く transcript 議論

## 1. 背景

kawaz が「AI に拾ってほしい雑なメモ・指示」を working copy にファイルとして置く **inbox 運用** を開始した (置き場 = `docs/inbox/`、kawaz 裁定 2026-07-16、ccmsg リポで先行運用)。AI は `jj status` 等で新規ファイルに気づいて拾い上げ (即対応または正式 issue 化)、処理後に削除する。

現状ではファイルを置くためにターミナルやエディタが必要である。webui の Files ビューから新規ファイルを作成できれば、スマホの webui だけで「雑メモを対象リポの `docs/inbox/` に落とす → セッションが拾う」流れが完結し、ccmsg が非同期指示のフル経路になる (kawaz: 「ccmsg だけで運用が回せる」)。

## 2. スコープ

### 2.1 やること (Phase W1: protocol + daemon)

- protocol に `fs_write` op を追加する:
  ```ts
  export interface FsWriteRequest {
    op: "fs_write";
    sid: string;
    /** file path relative to the session root */
    path: string;
    /** UTF-8 text content */
    content: string;
  }
  ```
- daemon 側 (`fs_list` / `fs_read` と同じ containment 検査に加えて):
  - **書き込み可能パスの制限**: 初期実装は `docs/inbox/` 配下のみ許可し (path prefix 検査)、それ以外は `path_not_writable` エラーとする
  - **既存ファイルの上書き禁止**: 既存パスへの書き込みは `file_exists` エラーとする (inbox の意味論は「新規メモを置く」であり編集ではない)
  - 親ディレクトリ (`docs/inbox/`) が無ければ作成する (`mkdir -p` 相当。inbox 未導入リポへも webui から置ける)
- **認可**: webui (`u1`) からのみ許可する (CLI 側は既存の Write ツールがあるため不要)

### 2.2 やること (Phase W2: webui UI)

- Files ビューの `docs/inbox/` ディレクトリ行 (または Files ヘッダ) に「+ メモ」ボタンを配置する
- クリックでファイル名 (省略時は `YYYYMMDD-HHmm.md` を自動生成) と複数行本文を入力して作成する
- 作成成功時にファイルツリーを更新する

### 2.3 やらないこと

- 任意パスへの書き込み・既存ファイルの編集 (安全境界の設計が異なるため別 DR で扱う)
- バイナリ / 添付ファイル ([DR-0015](./DR-0015-composer-attachments.md) の領域)
- inbox 以外のディレクトリ選択 UI

## 3. 設計判断

### 3.1 なぜ docs/inbox/ 限定から始めるか

`fs_write` は `fs_read` と安全境界が異なり、誤爆や上書き事故が不可逆になる。`docs/inbox/` 限定から始める理由は次の通り:

- 意味論が「新規メモ追加のみ」で上書き不要なため、`file_exists` 拒否で上書き事故を防げる
- path prefix が固定文字列 1 つで検査が単純になる
- 将来任意パスへの書き込みへ広げる場合も、この op に許可 prefix リストを載せる形で拡張できる

### 3.2 DR-0018 (session launcher) との関係

いずれも「webui からの能動操作」の拡張であり、認可 (`u1` のみ) とパス検証の考え方を揃える。ただし実装 Phase は互いに独立とする。

## 4. Phase 分割

- **Phase W0**: 本 DR + `docs/inbox/` ディレクトリ + README (このコミット)
- **Phase W1**: protocol + daemon `fs_write` + テスト
- **Phase W2**: webui Files UI

W1 以降は kawaz の DR 承認後に workflow で実装する。

## 5. 関連

- [DR-0008](./DR-0008-workspace-file-access.md) (files view) — `fs_list` / `fs_read` の containment 検査の正本
- [DR-0018](./DR-0018-session-launcher.md) (session launcher) — 同系統の webui 能動操作
- [DR-0051](./DR-0051-file-editor-syntax-highlight.md) — Files の既存ファイル編集モード (着色を保つ編集領域)。新規メモ編集は textarea のまま
- `docs/inbox/README.md` — inbox 運用の意味論
