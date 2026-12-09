# DR-0021: Session Search (ccmsg 未起動の過去セッションのブラウズ)

Status: Accepted (SS-Q1=a / SS-Q2=a、kawaz 2026-07-16。検索クエリの AND/OR 割当は DR-0022 §2.1 と共通で kawaz 指定が正本。§2.1 の since / until / timeout と大文字小文字の既定、§2.2 の読む範囲、§2.3 の探した範囲の文、§2.3 の結果の並びと行の時刻、§3.1 の検索を止める決まりは kawaz 2026-11-24)
Date: 2026-07-16
Sponsor: kawaz

## 1. 背景

現状の webui は ccmsg 接続中セッションと `claude agents --json` 検出分しか表示できず、過去セッション (ccmsg 未起動・終了済み) の transcript を検索して閲覧する手段がない。daemon は `~/.claude*/projects/**/*.jsonl` へ到達できるため、daemon 仲介で検索と閲覧を実現する (kawaz)。

## 2. スコープ (kawaz の要件を転記)

### 2.1 検索フォーム (SESSIONS に search 導線)

| 項目 | 仕様 |
|---|---|
| 検索クエリ | 通常検索は行内の空白区切りワードを AND、改行区切りを OR。AND はセッション全体で判定 (別メッセージが別ワードを満たしてよい)。ダブルクオート句は 1 ワード化し、句内空白は `\s+` にマッチ。regex 検索は 1 行 1 パターン、改行区切り OR |
| 大文字小文字 | 既定は区別する。区別しない側へのトグルを持つ |
| 検索対象トグル | ユーザメッセージ / エージェントメッセージ (それぞれ ccmsg 経由を含む) |
| セッション cwd | スペース区切り複数ワードの部分一致 AND |
| SESSION ID | uuid 部分一致可 |
| 対象 `claude_config_dir` | 複数設定がある場合のみトグル表示 |
| `since` | 遡る範囲。`<数>[mhd]`、既定 `5d` (wire の `mtime_within`) |
| `until` | 遡り始める基準。`since` と同書式、既定 `0` (現在)。`0` と空は現在 (wire の `mtime_until`、省略時は現在) |
| `timeout` | 走査時間 (ms)。既定 `3000`、`1000〜15000` にクランプ。範囲外や非数値はエラーにせず収めた値 (非数値は既定) で検索し、入力欄の値も補正表示する (wire の `timeout_ms`、daemon 側でも同様にクランプ) |

### 2.2 検索ロジック (kawaz 指定の 3 段)

```mermaid
flowchart LR
  FILES["~/.claude*/projects/**/*.jsonl"] --> S1["1. メタデータ段 (sid / cwd / since-until mtime 降順)"]
  S1 --> S2["2. プリフィルタ段 (クエリワードで行を grep 絞り込み)"]
  S2 --> S3["3. strict 段 (対象フィールドを厳密 JSONL parse)"]
  S3 --> STOP{"終了判定 (all / timeout / hit_limit 50件)"}
  STOP -->|"継続"| S2
  STOP -->|"終了"| RES["最新ヒット時刻降順で最大 50 件 + 探索範囲メタ返却"]
```

1. **メタデータ段**: `sid` / `cwd` / `mtime` で jsonl ファイル候補を絞る
2. **プリフィルタ段**: jsonl をクエリワードで grep 相当の行フィルタにかける
3. **strict 段**: 対象フィールドを厳密に parse して最終フィルタリングする

([DR-0020](./DR-0020-session-status-tab.md) の `session_status` と同じ `grep → parse → strict` パターン)

#### ツールの実行中に入力したプロンプト (2026-12-08)

ツールの実行中にユーザが入力したプロンプトは、transcript に `type:"user"` の行を持たず、`queued_command` の attachment の行 (`attachment.origin.kind` が `human`) としてのみ記録される ([DR-0035](./DR-0035-user-input-via-composer-fill.md) §5)。strict 段はこの行を、Timeline がユーザの吹き出しとして表示する判定 (protocol の `queuedPersonPrompt`) と同じ判定でユーザメッセージとして検索し、行の `timestamp` をメッセージの時刻とする。画像のみ (text のブロックが無い) または本文が空のプロンプトは検索しない。同じ本文の `queue-operation` の enqueue の行は検索しない

#### ccmsg 経由で届いたメッセージ (2026-12-09)

§2.1 の検索対象トグルの「ccmsg 経由」は、ccmsg の封筒 (`<cross-session-message … ccmsg-mid="…" ccmsg-from="…">`) が届いた次の 2 つの形の行を指す。

- 待機中のセッションに届いた行: `type:"user"` で `isMeta:true` の行。`isMeta:true` の行のうち検索するのはこの封筒だけで、他の harness の挿入 (skill の本文等) は検索しない
- 作業中のセッションに届いた行: `queued_command` の attachment の行 (protocol の `queuedCommandPrompt` が読む行、`origin.kind` が `peer`)

strict 段は封筒を protocol の `parseDirectDeliveries` で読み、封筒の本文だけを照合する。タグ名・属性 (mid・送り手・宛名)・harness が封筒の前後に足す文には一致させない。分類は Timeline の吹き出しと同じく、送り手が人 (`ccmsg-from="user"`) ならユーザメッセージ、それ以外の送り手 (別セッション、daemon の通知) ならエージェントメッセージとし、それぞれのトグルに従う。時刻は行の `timestamp` とする。本文が空の封筒と、同じ封筒の `queue-operation` の enqueue の行は検索しない

#### 読む範囲 (kawaz 2026-11-24)

メタデータ段では `until` より新しいファイルも開く前に更新時刻で除外する。残った候補を更新時刻の新しい順に走査し、次のいずれかで終了する:

- **全件走査完了 (`all`)**: 候補ファイルをすべて読み終えた
- **時間超過 (`timeout`)**: `timeout` を経過した。読みかけのファイルは最後まで読み切り、次のファイルを開かずに停止する (停止はファイル単位)
- **件数上限到達 (`hit_limit`)**: ヒットが `SESSION_SEARCH_RESULT_MAX` (50) 件に達し、かつ次に読むファイルの更新時刻が「上位 50 件中で最も古い最新ヒット時刻」(§2.3) 以下になった。ファイル内の発言時刻はそのファイルの更新時刻を超えないため、残りのファイルから上位 50 件に入るセッションは出ない (`。` のような高頻度語対策として上限を維持する)

- **ファイル末尾までの走査**: クエリ非空時、ヒットしたファイルは最後まで読み切る (最新ヒットが最終行にある可能性があるため)
- **総読み込みバイト上限を持たない**: バイト量で打ち切ると期間を広げても古い方へ届かず探索範囲も説明できない。範囲は `since` / `until`、所要時間は `timeout` でユーザが制御する
- **探索範囲の返却**: 応答にはヒット一覧に加え、候補ファイル数 (`files_total`)・走査完了数 (`files_searched`)・走査済み最古ファイルの更新時刻 (`oldest_searched_mtime`)・停止理由 (`ended_by`: `all` / `timeout` / `hit_limit`) を含める。`until` が `since` より古いか同じ (空範囲) 要求は読まずに `invalid_args` で拒否する
- **続き取得なし**: カーソル継続機構は持たない。さらに先を探す場合はユーザが `until` をずらすか `timeout` を伸ばして再検索する

### 2.3 検索結果リスト

各行はブロック形式で「リポ / wt・ws / SID / 最新のヒット時刻 (現在との差) / ファイルサイズ / マッチテキストのサマリ (ユーザ・エージェントの区別付き)」を表示する。

**並び順と時刻** (kawaz 2026-11-24。必要なのは最新発言の順であり、セッション開始日ではない):

- 最新のヒット時刻 (wire の `latest_match_at`): クエリ語を含む発言のうち最新のものの時刻 (クエリ空時はファイル更新時刻)
- 並び順: `latest_match_at` の新しい順に daemon が並べ替え、webui は受信順に表示する
- 上限切り詰め: 50 件超ヒットした場合は `latest_match_at` が新しい上位 50 件を返す
- サマリ: ヒット発言のうち新しい方から 3 件を新しい順に並べる

結果の下部に探索範囲を 1 行で表示する (「N 日前」は `oldest_searched_mtime` 基準で、1 日未満は時間、1 時間未満は分で表記):

| 止まった理由 | 表示文 |
|---|---|
| 全部読んだ (`all`) | `182 ファイルを全部探した` |
| 時間切れ (`timeout`) | `候補 182 ファイルのうち 84 ファイル、13 日前まで探した結果` |
| 50 件上限 (`hit_limit`: 50 件超ヒット、または残りファイルが上位 50 件に入り得ない) | `新しい順に 50 件。候補 182 ファイルのうち 84 ファイル、13 日前まで探した結果` |

### 2.4 選択 → セッションのブックマーク

> 用語: 本節の「ブックマーク」はセッション単位のもの (SESSIONS の Bookmarks、セッションヘッダおよび検索結果の ☆⭐)。Timeline 項目のブックマーク ([DR-0058](./DR-0058-timeline-bookmarks.md)) とは別物であり、用語の区別は [DR-0043](./DR-0043-sidebar-folds-and-globals.md) §11 を参照。

- 検索結果クリックでセッションを選択し、**SESSIONS の Bookmarks** に保存・マーキングする
- **identity は `cwd`** (kawaz 2026-10-02): 同一ディレクトリで動くセッションは基本的に 1 つであり、世代交代して新 `sid` に切り替わっても付け直さずに済むよう作業ディレクトリ単位で管理する (`repo_root` 単位には束ねない — 同一リポでも worktree / workspace ごとに役割が異なるため)
- **キーの一致**: 接続中 peer の `PeerInfo.cwd` と検索結果の `SessionSearchHit.cwd` をそのままキーとする (`cwd` が null で復元不能な検索結果はブックマーク不可とし ☆ を出さない)。Files ツリーのお気に入りも同じ `cwd` キーを使う
- **表示規則**: ブックマーク先ディレクトリに接続中 peer が 1 つ以上あれば全員を配下に列挙する (世代交代中の新旧セッションをどちらも落とさない)。0 件ならブックマーク時に凍結した検索ヒットを表示する
- SESSIONS サイドバーから Files (パス現存時) や Timeline を閲覧できる。ccmsg 未接続でも daemon 仲介のみで動作する (§3.1)

## 3. 設計判断 (SS-Q1=a / SS-Q2=a 裁定済み)

### 3.1 daemon 側: 新 op 群

- **`session_search`**: §2.1 のパラメータを受け、§2.2 の 3 段検索を実行して §2.3 の行データを返す。クエリパーサは protocol パッケージの直列化可能な AND/OR 正規表現構造を webui と共有する
- **過去セッションの閲覧 (`SS-Q1=a`)**: daemon が jsonl から `cwd` を復元し、「仮想セッション」として既存 `transcript_read` / `fs_list` / `fs_read` をパスベースで拡張する。認可は `user` role (webui 経由) のみに限定する
- **走査範囲**: daemon が agents poll で検出済みの `config_dir` 群の `projects/` 配下に限定する
- **後発検索によるキャンセル** (kawaz 2026-11-24): 同一接続から次の `session_search` が届いたら、その接続で実行中の検索を中断して `search_superseded` を返す (接続切断時も中断する)。ただし単一 `sid` 完全一致 (UUID) での検索 (終了済みセッションを開いた際の `SessionView` 補完で 1 ファイル一瞬) は中断・被中断の対象外とし、同接続のパネル検索を邪魔しない。異なる接続間の検索は互いに干渉しない

### 3.2 セッションのブックマークの保存先 (`SS-Q2=a`)

webui の `localStorage` に保存し、daemon 側での永続化は行わない。

- **スキーマ分離**: キーは `ccmsg.sessionBookmarks`、値は `{ v: 1, bookmarks: [...] }`。ブックマーク時に凍結した記録は webui 独自スキーマ (`SessionBookmarkSchema`: `sid` / `cwd` / `repo` / `ws` / `title` / transcript file / `updated_at` / `model` / `effort`) で保持し、protocol の `SessionSearchHit` から切り離す (protocol のフィールド追加で保存済みデータが壊れない、[DR-0038](./DR-0038-json-is-parsed-by-schema.md) §3)
- **読み込みとマイグレーション**: 現行の `{ v: 1, bookmarks }` と、`SessionSearchHit` 配列 (必要フィールドのみ抽出し `cwd === null` を除外) の union として読み込む。どちらでも読めない値は丸ごと無視し (ブックマークなし)、理由を console へ出力する。読み込み後は `cwd` で索引化し、同一 `cwd` が複数ある場合は `updated_at` が最新のものを採用する
- **live 補修**: 凍結記録の `repo` / `ws`・`title` は、該当 `sid` が接続中・稼働中の間は live 側の値で補修する

## 4. Phase 分割

| Phase | スコープ |
|---|---|
| Phase 0 | 本 DR + 裁定 |
| Phase 1 | daemon: `session_search` op (3 段検索) + 過去セッション transcript 読み出しの拡張 |
| Phase 2 | webui: 検索フォーム + 結果リスト |
| Phase 3 | webui: セッションのブックマーク (サイドバー統合、Files / TL 閲覧) |

## 5. 関連

- kawaz (要件全文)
- [DR-0009](./DR-0009-session-transcript-access.md) (transcript access) — 読み出し経路の拡張元
- [DR-0020](./DR-0020-session-status-tab.md) (session status) — `grep → parse → strict` の前例
