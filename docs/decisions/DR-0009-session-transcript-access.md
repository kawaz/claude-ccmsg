# DR-0009: Session transcript access (transcript_read op)

- **Status**: Accepted (2026-07-10、kawaz 裁定「どんどん進めてくれて構わないです」による一任)。live の行の届け方と継ぎ目 (§3 の「live tail の push」) は [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §4 / §5 が定める
- **Date**: 2026-07-10
- **Author**: AI agent (一次資料の kawaz 発言に基づく)
- **一次資料**: [docs/research/2026-07-09-kawaz-webui-vision-statement.md](../research/2026-07-09-kawaz-webui-vision-statement.md)、[docs/issue/archive/2026-07-09-webui-workspace-roadmap.md](../issue/archive/2026-07-09-webui-workspace-roadmap.md)
- **前提 DR**: [DR-0004](./DR-0004-webui-architecture.md) (webui architecture、trust model 全般)・[DR-0005](./DR-0005-webui-frontend-architecture.md) (frontend architecture)・[DR-0008](./DR-0008-workspace-file-access.md) (workspace file access、`fs_list` / `fs_read` の同型 op として設計を引き継ぐ)

## 記述規約 (attribution)

DR-0001 / DR-0008 と同じ: **[kawaz]** = 一次資料に逐語あり / **[提案]** = エージェント由来 / **[保留]** = 意図的に未決。

## Context

webui workspace UI roadmap ([docs/issue/archive/2026-07-09-webui-workspace-roadmap.md](../issue/archive/2026-07-09-webui-workspace-roadmap.md)) の次項目「jsonl リッチビューア」フェーズ [kawaz、roadmap TODO]:

> セッション選択で jsonl からリッチレンダリング

DR-0008 のファイルツリー + コードビューアはセッションの cwd 配下を対象とするため、cwd の外 (`CLAUDE_CONFIG_DIR` 配下の `~/.claude/projects/<encoded-cwd>/<sid>.jsonl`) に置かれる Claude Code transcript は閲覧対象外にある。`fs_read` の root を config dir まで広げる案は不採用とし (Alternatives 案 C)、transcript 専用の独立 op として設計する。

## Decision

```mermaid
flowchart LR
  HELLO["session hello"] --> VALID{"transcript_path 検証 (絶対パス / .jsonl / sid.jsonl)"}
  VALID -->|"合格"| ADOPT["SessionIdentity.transcript_path に採用"]
  VALID -->|"未申告 or 違反"| FALLBACK["daemon 側 resolveVirtualTranscript(sid) (§7)"]
  FALLBACK -->|"発見"| ADOPT
  FALLBACK -->|"未発見"| NONE["未採用 (fail-open / hello 自体は成功)"]
  ADOPT --> READ["transcript_read (sid のみ指定 / パス受け取りなし)"]
  READ --> TAIL["before 省略: tail 1MB"]
  READ --> OLDER["before 指定: 過去ページ 5MB"]
  READ --> AFTER["after 指定: 追記分 1MB"]
```

### 1. transcript は「session が hello で申告した単一 jsonl ファイル」のみ読める (案 A) [提案]

- `transcript_read` op は `sid` のみを受け取り、**パス引数を一切持たない**。読める対象は、その `sid` のセッションが hello 時に申告し daemon が受理した 1 ファイルに固定する
- クライアント (webui) からは「このセッションの transcript を読む」操作しか選べないため、ファイル選択余地と traversal 攻撃面そのものが構造的に存在しない
- 当初の申告経路: SessionStart hook が stdin から `transcript_path` を取得 → 提示コマンドの `CCMSG_TRANSCRIPT_PATH` env prefix 経由で CLI の `resolveIdentity` が読み取り、`hello` の `transcript_path` に載せる (§6 で state ファイル経由へ移行)

### 2. hello 時検証: 絶対パス + `.jsonl` 拡張子 + basename が `<sid>.jsonl` と一致、違反は黙って無視 [提案]

以下の 3 条件をすべて満たす場合のみ採用する:

1. 絶対パスであること (相対パスは cwd 依存で曖昧なため拒否)
2. 拡張子が `.jsonl` であること
3. basename が `"<sid>.jsonl"` と一致すること (`sid` は同じ hello リクエスト内の値)

いずれかに違反しても **hello 自体は失敗させず、`transcript_path` を不採用にするのみ** (`SessionIdentity.transcript_path` は `undefined`、`PeersResponse` にも載せない)。

- **fail-open の理由**: transcript 申告は付加機能であり、hook の不具合や将来の Claude Code 仕様変更で形式がずれても基本機能 (メッセージング) を壊さないため
- **basename 一致を要求する理由**: hello を偽装して他セッションの transcript や任意ファイルを覗く経路を契約レベルで閉じるため

### 3. transcript_read は byte-offset ページング、行境界アライン、読みの種類ごとの上限で clamp [提案]

#### ページングとサイズ上限

- **`before` (後方読み)**: `TranscriptReadRequest.before` (省略時はファイル末尾) より**前で終わる完全な行**を返す。初回呼び出し (`before` 省略) で tail から読めるため、開いた直後に直近ログを表示できる
- **完全行の保証**: 返却する `TranscriptReadResponse.lines: string[]` は常に完全な生 jsonl 行の配列とし、行途中の断片は返さない (クライアントは各行をそのまま `JSON.parse` できる)
- **上限による clamp**: 数十〜数百 MB の transcript を一括読み込みしないよう、読み方に応じた上限で clamp し (`max_bytes` 省略時は上限いっぱいまで返す)、webui は `start` を次の `before` に渡して pull 型で遡る
  - `before` 無し (tail) および `after`: `TRANSCRIPT_READ_MAX_BYTES` (1 MB) — 初回描画の重さを抑える
  - `before` 付き (older): `TRANSCRIPT_READ_OLDER_MAX_BYTES` (5 MB) — 過去ログ検索時のページめくり回数を減らす
- **`size` の返却**: 毎回の応答に現在のファイルサイズ `TranscriptReadResponse.size` を含め、実行中の transcript 伸長を検知できるようにする
- **`after` (前方追記読み)**: `TranscriptReadRequest.after` (`before` と併用不可) は、その offset **以後に始まる行**を古い順に上限まで返す。前回の `end` を渡せば追記分のみ取得でき、`end < size` ならさらに続きを取得する
  - 連続できない場合 (`after` がファイル末尾超過 = 差し替え / 切り詰め、行の途中、cap と走査予算を超える単一行で始まる場合) は行を返さず `start` をファイル末尾に置く。クライアントは `start !== after` でキャッシュ継続不可と判断し、tail を読み直す
  - 書きかけの最終行 (改行未着) は返さず `end` を行境界に留める。上限を超える単一行は `before` 側の soft cap と同様にその行を丸ごと返す

#### webui Timeline の読み込み UI とスクロール位置

- **訪問時の差分取得**: webui の Timeline は再訪問時に読み込み済みの `end` を `after` へ渡して追記分のみ読み足す (live 行抜け時の再読込は [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §4)。読み込み済み行 (older で遡った分を含む) を消さずに残す。明示的な「更新」ボタンのみ tail を読み直して置き換える
- **過去分読み込みボタン 2 種**: Timeline 最上部に左右半幅で「↑過去分を上に読み込む↑」「↓過去分を下に読み込む↓」を並べる (`max_bytes` 省略で daemon 上限 5 MB を使用)。取得ページは同一で、読み込み後のスクロール挙動のみが異なる:
  - **上に読み込む**: 押下時にボタン直下にあった先頭行 (位置を持つ行を優先) の scroller 上端からの距離を記録し、内容が伸びるたびに差分だけ `scrollTop` を加算して同じ表示位置を保つ (DR-0050 §6 のフィルタ解除時と同じ仕組み。ブラウザの scroll anchoring には任せない)。過去分は画面上側へ追加され、上に遡って読める
  - **下に読み込む**: 押下時に少しスクロールしていても `scrollTop = 0` に寄せて留める (最古行がボタン直下に来るため上から順に読み進められる。先頭到達でボタン自体が消えるため元の位置を保つ意味が薄い)
  - どちらも内容伸長時のみ位置を補正し、ユーザが手動スクロールした時点で保持を解除する
- **ボタンの表示条件**: 見た目はフィルタ末尾の「TL に戻る」([DR-0050](./DR-0050-timeline-notification-badges.md) §4) と同じ控えめなボタン (`.tl-wide-button`)。読み込み中は両方無効化し、押した方のみ「読み込み中…」と表示する。ファイル先頭到達 (`start === 0`) 後および 🔔 / 🔐 フィルタ中 (全 say / 全許可依頼をセッション一覧から並べるため過去分読み込みが無意味、[DR-0050](./DR-0050-timeline-notification-badges.md) §5) は非表示にする

### 4. hello を transcript_read の必須前提にする (IDENTITY_OPS へ追加) [提案]

- DR-0008 の `fs_list` / `fs_read` と同じく `transcript_read` を `IDENTITY_OPS` に追加する。新規 op のため CLI 既存経路との衝突がなく、コストなく hello 必須を積める
- hello 未完了の接続からの `transcript_read` は `hello_required` で拒否する

### 5. `registerSession` の transcript_path は「latest hello wins」の対象外: 申告なしの再 hello は既存値を保持 [提案]

`repo` / `ws` / `cwd` は最新 hello で上書きするが、`transcript_path` だけは非対称に扱い、**新しい hello が有効な値を申告した時のみ上書きし、省略時は採用済みの既存値を保持する**。

- **理由**: `subscribe` 再起動 (`UserPromptSubmit` hook の nag や手動再実行) では `transcript_path` 抜きの hello が発生しうる。省略でクリアすると再 subscribe のたびに webui の Timeline 表示が消えてしまう
- **安全性**: 採用済みの値は §2 の検証を通過しているため、保持しても他 sid の transcript へ到達する経路は開かない

### 6. 追補 (2026-07-11): transcript_path の申告経路を「hook → state ファイル → CLI」に変更 [kawaz]

当初の経路 (hook の提示コマンドに `CCMSG_TRANSCRIPT_PATH` env prefix を埋め、AI 経由で伝える方式) を廃止し、state ファイル経由に置き換えた:

- **hook が書く**: SessionStart hook が stdin の `transcript_path` / `cwd` (+ `bump-semver vcs` から導出した `repo` / `ws`) を `<stateDir>/sessions/<sid>.json` に保存する。UserPromptSubmit hook はファイル不在時のみ書く (旧セッション救済)。30 日超のファイルは SessionStart で best-effort 削除する
- **CLI が読む**: `resolveIdentity` が sid 決定後に同ファイルを読んで hello に載せる。env (`CCMSG_TRANSCRIPT_PATH` / `CCMSG_REPO` / `CCMSG_WS`) は override として残す。ファイル不在・破損 JSON・transcript 実体不在時は黙って未申告とする (fail-open、§2 と同じ)
- **動機 [kawaz]**: (a) 提示コマンドへの env 埋め込みは毎セッション AI のコンテキストを消費する、(b) `transcript_path` は hook stdin の公式フィールドであり AI を経由させる必要がない。副次的に、再 subscribe 時の申告欠落経路自体もほぼ消える (§5 は防御として存置)
- **repo / ws 導出**: hook 内で `bump-semver vcs get root/backend/worktree-name/current-branch` から決定する (workspace / worktree 名優先、無ければ branch / bookmark 名)。個人運用前提で `bump-semver` 依存を許容し、広く配布する段階で内製化する [kawaz]。不在環境では空文字へフォールバックし、webui は従来通り「?」と表示する

### 7. 追補: 申告が無い hello は daemon 側で `projects/<project>/<sid>.jsonl` を解決して採用する

`validateTranscriptPath` が値を返せない hello (未申告または形式違反) では、daemon が `resolveVirtualTranscript(sid)` (`config dir` 配下の `projects/<project>/<sid>.jsonl`、DR-0021 の historical 解決と同一関数) を引き、見つかればそのパスを meta に採用する (`adoptTranscriptPath`)。見つからなければ未採用のまま (fail-open、§2 と同じ)。

- **探索順**: hello が名乗った config dir を先に、検出済みの config dir (`$HOME/.claude*`) をその後に、それぞれ 1 度ずつ探索する。名乗った dir で見つかれば他は読まない (名乗った dir は検出済みリスト外でもよい)
- **並列探索**: 1 つの config dir 内では `projects/` 配下の全ディレクトリを同時に探索し、名前順で最初に見つかったものを採用する。逐次探索すると実 HOME の数百ディレクトリ分の event loop 待ちが積み上がるが、並列化すれば config dir ごとに 1 回の待ちで済む
- **再探索の抑制**: 同一 sid で採用済みパスがある間は未申告 hello で引き直さない (`registerSession` も採用済みパスを残す)。未発見の sid のみ次の hello で再探索する (transcript は初回入力で生成されるため)
- **動機**: fork / resume 起動では SessionStart hook も初回 UserPromptSubmit hook も**fork 元の sid** で発火するため、新 sid の state ファイルが書かれない。§6 の経路が届かず「SESSIONS では Busy だが Timeline は永久に disabled」になる問題があった
- **信頼境界**: クライアント入力は完全 UUID の `sid` のみ、採用対象は basename が `<sid>.jsonl` のファイルのみで、探索範囲も `projects/` 配下の実ディレクトリ (symlink 除外) に限定される。申告経路より**狭い**
- **hello 層で採用する理由**: `transcript_path` は Timeline (`transcript_read` / live tail) だけでなく `session_status_subscribe` 可否 ([DR-0020](./DR-0020-session-status-tab.md) §3.1) と webui のタブ活性判定の源でもある。`resolveTranscript` の `allowVirtual` 側で救済すると read しか通らず症状の一部しか消えないうえ、「接続中セッションを historical 解決で答えない」不変条件も崩れる

### 8. 追補: transcript をまだ名乗らない接続中セッションの Timeline (kawaz 2026-12-08)

prompt なしで起動したセッションは、hooks module が起動時に名乗るため peers に登場するが、Claude Code は transcript を最初の prompt で作るため、それまで `transcript_path` を名乗らない (§7 の探索でも見つからない)。このセッションの Timeline は次のとおり表示する (webui の `sessionTimelineSource`)。

| セッション | Timeline タブ | Timeline に表示するもの |
|---|---|---|
| peers に居て `transcript_path` あり | 選択可 | transcript (`transcript_read` と live tail) |
| peers に居て `transcript_path` 無し | 選択可 | 空の Timeline (読み込みも購読もしない) |
| peers に居ない (agents の行、栞・検索のヒットのいずれかあり) | 選択可 | transcript (sid からの解決、[DR-0021](./DR-0021-session-search.md)) |
| 上のどれにも無い sid | 無効 (`title` に理由) | 「transcript が見つかりません (ccmsg 未接続 + 実行中セッション一覧にも無し)。Session Search から開き直してください」 |

- **空の Timeline から内容の表示へ**: 最初の prompt で transcript が作られると、daemon が §7 と同じ探索で採用し (agents の行の確認の回ごとに未採用のセッションを探索する `resolvePendingTranscripts`、[DR-0034](./DR-0034-peer-socket-injection.md) §5。名乗り直しの hello でも探索する)、peers を配信する。webui はその配信で `transcript_path` を受け取り、Timeline の読み込みと live tail の購読を始める。webui 側にリロードも定期確認も要らない
- **transcript が既にある場合**: resume など transcript が起動前からあるセッションは、起動時の hello で採用されるため最初から内容を表示する
- **Status タブ**: `session_status_subscribe` を送るかは従来どおり transcript を名乗っているか (`hasSessionTranscript`) で決める。peers の行から取得できる値は購読なしで表示する
- **daemon の `transcript_read` は変えない**: 接続中で transcript 未採用のセッションには従来どおり `not_found` を返す。空の Timeline は peers の行だけで決まるため、daemon に「未作成なら空」を返させる必要がない。daemon 側で空を返すと、「まだ作られていない」と「探索範囲の外にあって見つからない」を区別できない応答を契約に加えることになる

## Alternatives considered

| 案 | 判定・理由 |
|---|---|
| 案 B: transcript の親ディレクトリ全体を browsable にする | 不採用。同一プロジェクトの他セッションや subagent transcript まで機密面積が広がる。DR-0008 由来の「能動的に作業中の対象のみ」という最小化原則を維持する |
| 案 C: `CLAUDE_CONFIG_DIR` 全体を `fs_list` / `fs_read` の root に含める | 不採用。config dir には他プロジェクトの transcript・認証情報・設定が同居し、cwd 境界が崩壊する。パス引数を持たない専用 op の方が契約を機械的に説明できる |
| 行 index の事前構築 / 全走査 | 不採用。数十〜数百 MB の jsonl に対して不要なメモリ・レイテンシがかかる。offset からの行境界切り出しで O(チャンク量) かつ stateless に完結する |
| WS ストリーム (`transcript_subscribe` のような push 型 live tail) | 延期 (Phase 2 時点)。pull 型ページング (`size` 確認) で代替可能とし、live tail は別 DR ([DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md)) で整合設計する |

## AI による transcript 閲覧は非推奨

`transcript_read` は **人間 (kawaz) が webui 経由で閲覧するための op** であり、AI 自身が transcript を一括読み込みする用途には向かない (`work-principles` の「サブエージェントの `Full transcript available at:` を読まない」禁則と同根)。transcript は全ツール入出力を含むため AI が読むとコンテキストを容易に溢れさせる。

## jsonl フォーマットの安定性

Claude Code の transcript jsonl フォーマットはバージョン間の構造安定性が保証されていない。webui ビューアは特定スキーマに強く依存せず、**未知の `type` やフィールド構成の行は安全に生 JSON 表示へフォールバック**し、画面破損より情報保全を優先する。

## Consequences

- kawaz は webui から接続中セッションの transcript を tail から遡って閲覧できる
- 閲覧範囲は hello 時に検証・採用された単一ファイルに限定され、DR-0008 の cwd 閲覧より狭い契約となる
- hook 申告や Claude Code の仕様差異が起きても、検証で弾かれるだけでメッセージング基本機能は壊れない (fail-open)

## Next steps

1. daemon: `transcript_read` ハンドラ実装 (hello 検証、`IDENTITY_OPS` 追加、byte-offset ページングと行境界アライン、上限 clamp)、テスト
2. cli: SessionStart hook で stdin の `transcript_path` を取得し `CCMSG_TRANSCRIPT_PATH` 経由で `resolveIdentity` へ渡す実装
3. `packages/webui`: jsonl リッチタイムラインビューア (未知 type のフォールバック表示含む)
