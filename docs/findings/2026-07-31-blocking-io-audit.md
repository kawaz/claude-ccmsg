# daemon/webui の同期 IO・イベントループ阻害の監査 (DR-0029)

kawaz の「IO を伴うイベントやメッセージは全て非同期化を原則に。今もまだ色んなところで詰まりを感じる」を受けた全体監査の結果。調査は read-only worker（opus5-medium、2026-07-31）が実施し、high #1 の幽霊上限は統括が実機 grep で裏取り済み。

## 判明した事実

- daemon はほぼすべての op ハンドラが `dispatch()` 内で同期 fs を直接呼び出しており、1 クライアントの重い要求が全クライアントの WS 配信を止める構造になっている。`worker_threads` や `child_process` へのオフロードは daemon 全体に存在しない。
- webui は memo 化が徹底されており、Timeline の DOM 規模（別 issue `2026-07-29-timeline-virtual-scroll`）を除けば high はない。**体感の「詰まり」の主因は daemon のイベントループ独占の可能性が高い**。
- `packages/daemon/src/transcript.ts` は全経路が上限付き・ウィンドウ化されており、他モジュールが倣うべき実装例になっている。

## high (ユーザ体感の詰まりに直結)

| # | 箇所 | 何が起きるか | 頻度 |
|---|---|---|---|
| 1 | `session-status.ts:1056` `readAgentToolUseIds` | ルート + 全 subagent transcript を `readFileSync` フルリード + 全行走査 | status push のたび (transcript が 1 行伸びるたび) |
| 2 | `session-search.ts:657` `sessionSearch` | 最大 256MB を無 yield で `readSync` + `JSON.parse` | 検索 1 回ごと |
| 3 | `session-status.ts:1444` `scanTranscript` | transcript を先頭から全走査、dispatch 内で完全同期 | `session_status(_subscribe)` の初回・再接続・truncate 検知時 |
| 4 | `attachment.ts:179` `handleAttachmentUpload` | 既定最大 50MB (`DEFAULT_ATTACHMENT_MAX_BYTES`) の `writeFileSync` が WS 配信と同一イベントループで走る (`http.ts` の Bun.serve は fetch/websocket 同一ループ、確認済み) | 添付アップロードごと |

- **#1 補足（統括裏取り済み）**: doc comment は「Read is bounded by `MAX_TRANSCRIPT_SCAN_BYTES`」と主張しているが、**この識別子はコメント 1 行以外にリポジトリ内に存在しない**。上限は未実装で実際は無制限リードになっており、「対策済み」に見えるコメントが見落としの原因だった。
- **#1 のトリガ経路**: `subscribeSessionStatus` listener → `pushSnapshot` → `snapshot()` → `readAgentTree` → `readAgentToolUseIds`。subagent を多用するセッションほど悪化する。
- **#3 補足**: `session_search` が使う 2 フェーズ返信（`server.ts:1078`）を通らず `dispatch` 内で直接実行される。truncate 検知時も `fs.watch` コールバック内から同じフルスキャンが走る。

## medium

> daemon 側 3 件（`client_trace` / `trace.ts`、fs 走査系、`log.ts`）は v0.88.2 で対応済み（trace = fd 保持 + turn 内バッチ非同期 append、走査系 = `fs.promises` + yield、`log.ts` = fd 保持のみで意図的に同期維持 — exit 直前行の保全、rationale はコード内）。残りは webui Shiki の Web Worker 化と hooks の `ps` `spawnSync`。

- `server.ts:2397` `client_trace` + `trace.ts` — 1 リクエスト最大 8 点、各点で `statSync` + `appendFileSync`（fd 非保持）。webui タブが transcript 更新のたびに投げる。バッチ 1 回書きにすれば syscall は 1/16 に減る。
- `fs-access.ts:341,606` / `fs-find.ts:83` / `dir-tree.ts:66` — `readdirSync` + エントリごとの `lstatSync` による同期走査（ファイルブラウザ・cwd 選択）。`dir-tree.ts` のコメント自身が stall リスクを自認している（深さ 5 制限のみで幅無制限）。
- `storage.ts:357` `appendEvent` — `deliver()` の前に同期 write（fd 保持 + fsync 100ms debounce 済みのため 1 回あたりは軽い）。
- `log.ts:16,38` — trace と同じ open / write / close パターン（低頻度）。
- webui `highlight.ts:191` — Shiki tokenizer がメインスレッドで同期実行される（async 包装のみ）。コメントが 200KB 未満でも jank と自認しており、Web Worker へのオフロード候補。
- `hooks/user-prompt-submit.ts:201` — `Bun.spawnSync(["ps","-axww"])` を毎ターン実行（~50ms、上限 1s、同期のため `armHookDeadline` で中断不可）。ただし `deadline.ts` に「`spawnSync` の timeout は実測で有効」という意図的選択の記録があるため、非同期化するならその検証を引き継ぐこと。

## low

- webui `SessionList.tsx:286,352` の `useMemo` 外 map / Set（毎レンダー、軽量）。
- 起動・終了時のみの同期 fs（storage / config / flock / server 終端処理）。
- CLI 起動時・単発サブコマンドの同期 fs（対象ファイル小）。

## 追加調査で確定した事項 (2026-07-31 二次調査)

- `attachment.ts`: upload の `writeFileSync` は **high #4**（上表）。serve 側は `statSync` 1 回 + `Bun.file` ゼロコピーストリーミングで low（適切な実装）。
- `translate-helper.ts` の `build()`: `swiftc` は `spawn` + await で完全非同期、`buildPromise` で多重ビルド排除済み。low、対応不要。
- `fs_find`: `FS_FIND_VISIT_MAX = 50,000` は dirent 単位で実効している。ただし `.gitignore` の枝刈りが効かないツリーでは 50k dirent の `readdirSync` + `readFileSync`（`.gitignore`）を無 yield で走り切る。medium 据え置きとし、visit 5,000 ごとの yield が方向性。`FS_STAT_BATCH_MAX_PATHS = 256` は実効しており low〜medium。
- webui `translate.ts`（v0.87.6 個別 op 化後）: メインスレッド阻害なし。長い thinking では数十 op が一斉に daemon キューへ積まれるが、イベントループは塞がない（意図した設計）。
