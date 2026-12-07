# DR-0029: IO を伴うイベント / メッセージ処理は全て非同期化する (原則)

- Status: Accepted
- Date: 2026-07-31
- 発端: kawaz (thinking 翻訳の microbatch 集約への指摘から一般化)

## 決定

daemon / webui (UI) を問わず、**IO を伴うイベントやメッセージの処理は async / await による非同期処理を原則とする**。

- 1 イベント = 1 単位で個別に処理し、個別に結果を返す。呼び出し側がまとめて待たされる形 (時間窓での集約、複数ジョブの運命共同体化) を無断で導入しない
- 所要時間がばらつくジョブを束ねると、短いジョブが長いジョブに巻き込まれる head-of-line blocking が起きる。総時間が多少増えても**小出しに返す方が UX として正しい** (kawaz: 「文章を読むのは 9 翻訳を同時に脳にぶち込んで同時に読むわけではない」)
- 同期 IO (同期 fs API やイベントループを塞ぐ重い同期処理) をイベントハンドラ / メッセージハンドラに置かない

## まとめ処理 (batching / 窓集約) を入れたい場合

kawaz の承認を得てから導入する (無断導入は禁止。翻訳 microbatch は未承認のまとめ処理の再導入であり既裁定とも矛盾していた)。

承認を求める際は「何が束ねられ、最悪ケースで何が何に巻き込まれるか」を明示する。参考として、2026-07-31 時点の実査で問題がないと判断された既存集約は `fs_stat_batch` (均質・軽量なメタデータ確認の microtask 束ね) と storage の fsync debounce (書き込み自体は即時、耐久性同期のみ集約) の 2 件のみ。

## 追補 (2026-09-03): 相関 id 付き RPC を土台にし、接続ごとの FIFO を撤去

- 発端: kawaz (2026-09-03) 「最初から 2 パターンどちらでも同じ感じでメッセージング処理できるような両端のインターフェースを作っておいて、rpc したら Promise で結果が返ってくるみたいな土台を 1 回作れば済む話では」

本 DR の「1 イベント = 1 単位で個別に処理し、個別に結果を返す」は、wire protocol に **相関 id が無い**ことで頭打ちになっていた。応答が到着順でリクエストとペアリングされていた (client 側が `pending.shift()`) ため、`await` を含む op が後続応答を追い越せず、daemon 側は接続ごとの FIFO で直列化するしかなかった (同一接続内の head-of-line blocking。実測は `docs/findings/2026-09-02-session-status-same-connection-latency.md`: 218MB transcript の cold scan 中、同一接続の `ping` が 1.15 秒待機)。

### 決定

- **全 Request に `request_id` を必須化**する (client 生成、接続内で一意)。全 Response は同じ `request_id` を返す。protocol の `RequestEnvelope` / `RequestInput` を正本とする
- daemon は同一接続内の要求を**並行実行**する (FIFO 撤去)。応答への `request_id` 付与は `send()` 1 箇所 (request-scoped な `AsyncLocalStorage`) で行い、dispatch の各 case は関与しない
- client は `Map<request_id, resolver>` でペアリングする。呼び出し側から見た API は従来どおり「RPC を呼ぶと Promise で結果が返る」形を保つ

### 遅い op も 1 応答の RPC

遅い op も他と同じく **1 つの相関応答**で返す。`session_launch` / `session_kill` / `session_rename` / `session_env` / `session_search` / `fork_origin` / `session_dump_file` / `translate` / `llm_usage` / `llm_stats` / `llm_status` は `await` して結果を `send` するだけとする。遅い op が他を待たせない性質は並行 dispatch が担保するため、応答を 2-phase 分割する理由がない。

### 相関できない失敗

parse 不能な JSON と、`request_id` (非空文字列) または `op` (文字列) が読めない行だけは、応答に `request_id` を載せられない (どの要求への応答か特定できない)。これらは `bad_request` を返すが、client はどの Promise も settle できずログ出力のみ行う。正常な client は必ず `request_id` を送る。

`request_id` と `op` が読めた要求のうち、未知の op やフィールド型不一致は `request_id` を付けて `invalid_args` で返す ([DR-0038](./DR-0038-json-is-parsed-by-schema.md) §6)。

### `request_id` を送らない client との互換は持たない

`request_id` 必須化は、[DR-0002](./DR-0002-daemon-supervision.md) §4 の「互換を切る場合は意図的な判断として DR に理由を書く」に該当する変更である。`request_id` を送らない旧 client の行は前述のとおり `bad_request` で拒否され、その client を載せたセッションは再起動が必要になる。`request_id` 欠落を旧 client として許容する互換経路は**設けない** (kawaz 裁定、今後も戻さない)。封筒形式の変更に伴う protocol バージョン更新箇所は DR-0002 §4 の表に従う。

## 追補 (2026-11-20): 長い走査は時間で譲る

- 発端: issue `2026-11-12-catch-up-refold-holds-event-loop` (daemon 再起動直後、live セッションの transcript 再読込でイベントループが 100ms 以上ブロックされる問題) に対する kawaz 裁定 (2026-11-20): yield 刻みをバイト単位から時間単位へ変え、同時走査本数も制限する
- 計測: `docs/findings/2026-11-20-catch-up-yield-by-time.md`

### 決定

1. **ファイル全体やディレクトリ木を歩く走査は、イベントループを `TURN_SLICE_MS` (8ms) 占有したら `setImmediate` で 1 周譲る。** 経過時間は行・エントリを 1 件処理するごとに確認する (`packages/daemon/src/event-loop.ts` の `turnSlice`)。対象は transcript の再読込と一回読み (`scanTranscriptLines`: relay のキャッチアップ、`session_status`、transcript の facts)、Session Search の行走査、`fork_origin` の uuid 走査、`fs_find` のディレクトリ走査
2. **live セッションの fold キャッチアップ (再読込) は同時実行を `CATCH_UP_LIMIT` (2) 本までに制限する。** 待機中の再読込は読み取りバイト数の少ない順 (同値なら依頼順) に実行する。同時に依頼された複数セッション (一括 live 化) は、いずれも走り出す前に全体で並べ替える
3. 置き換えられた再読込 (後から別の再読込が依頼された、またはセッションが非 live になった) は、次の読み取り・次の行の前で中断して枠を空ける

### 理由

- **刻みをバイトや件数にしない**: 1 行あたりの処理コストが桁違いに異なる。同じ 68MB でも短い行の合成データは約 1.1 秒、実 transcript は約 0.56 秒かかった。バイト刻み (4MB) では占有時間が行構造に依存し上限にならないが、時間刻みなら行構造によらず上限を担保できる
- **yield した走査は連続実行される**: `setImmediate` で譲った走査は次周の check phase に並んで続けて走るため、N 本並行だと他 op (webui 配信、`hello`、`POST /op`) が `N × 刻み` だけ待たされる。時間刻みだけで本数を絞らない場合、9 本の再読込で `ping` 往復が最大 88〜96ms (8ms 刻み) に達した。本数上限は時間刻みと対で効く
- **刻み 8ms・上限 2**: 他 op の名目待ち時間は `2 × 8 = 16ms` となり 60Hz の 1 フレーム (16.7ms) に収まる。実測では `ping` 往復の中央値 10〜16ms、最大 25〜34ms (修正前は最大 235〜541ms)。2ms / 4ms に縮めても総時間はばらつきの範囲で変わらず待ちはさらに減ったが、既に 1 フレーム内であり細かくする実益がない
- **上限を 1 にしない**: 1 本だと巨大な transcript (218MB の実例、`docs/findings/2026-09-02-session-status-same-connection-latency.md`) の再読込が終わるまで後続の小セッションがすべて待たされる。2 本目の枠でこれを回避する。なお再読込はシングルスレッドの CPU 処理のため、上限を 1 / 2 / 9 に増やしても全体所要時間はばらつきの範囲で変わらない
- **小さい順の優先**: 短い再読込を先に終えることで head-of-line blocking を避ける。セッション単位の完了待ち (`transcript_push` への反応 = `say` 発声や `!` 終了通知、Status) に効く一方、全セッション完了待ちの `peers` / `session_errors` には影響しない。再読込の契機は live 化・transcript 置換・hello による分類ルート変更に限定されるため、大きいセッションが飢餓状態になることはない
- **総時間のトレードオフ**: 隔離 daemon での再読込総時間は修正前比で 8〜15% 増加した。行ごとの経過確認だけ (yield・本数制限なし) では変化しなかったため、増加要因は yield 周りだが詳細原因は未特定

## 影響

- thinking 翻訳の microbatch 集約は撤去し、1 op = 1 段落の個別処理に戻す (本 DR と同時に実施)
- kawaz は現在も UI / daemon 各所で「詰まり」を体感している。同期 IO やイベントループ阻害の洗い出しは issue `2026-07-31-audit-blocking-io-paths` で追跡する
