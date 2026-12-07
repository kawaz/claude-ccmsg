# DR-0036: room を廃止し、セッション間メッセージを p2p (sid 宛の直送) にする

- Status: Accepted (2026-10-09、kawaz 裁定) — ✅ 実装済み (§1 の直送、§2 の room の書き込み・配送・room storage・webui の room 操作の削除と読み取り専用の閲覧 (`rooms` / `room_history` / `read`、user role))。§3 の say の記録と未読は [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) が定める
- Date: 2026-10-06

## Context

v1 の daemon は room を中心に設計されており、room jsonl が唯一の永続状態 ([DR-0001](./DR-0001-central-daemon-architecture.md) §3–§6、[DR-0003](./DR-0003-wire-protocol.md)) で、宛先は room member と `to` フィルタで決まる。broadcast room、archive / kick、per-room `seq`、room log から宛先を引く `ccmsg reply rNmM` も room 前提である。セッションへの配送は [DR-0034](./DR-0034-peer-socket-injection.md) の peer 注入で各 member へ封筒を書いている。

kawaz 2026-10-06: 「room は廃止する予定。1on1 同様に。複数セッションで見える部屋というアイデアは面白かったが、実際に使ったのは初期に 3、4 回程度で、エージェント間メッセージは基本 p2p で良いという結論になった。room を作った理由は、複数セッションが絡む会話を僕が個別セッションに対して行うと、セッション同士が僕との直接会話を他セッションに無駄にリレーすることが多々あったからだが、それはセッション間メッセージを行う際の注意点として ccmsg で規約を作ったことで起きなくなった」。

ユーザ (webui) からセッションへの入力は [DR-0035](./DR-0035-user-input-via-composer-fill.md) で composer への fill + Enter に移行し 1on1 room は廃止される。本 DR は残りの room (通常 room / broadcast room) とセッション間メッセージの移行を扱う。

なお v2 (`kawaz/ccmsg` / `kawaz/ccmsg-protocol`) は room を持たず `sid` 宛て直送で設計されている (宛先 `ccmsg:<sid>`、`mid` は `<instance id>/<連番>`、返信行 `Reply with: ccmsg reply <mid> --to <sid> <text>`、`from` / `from-name` は `ccmsg:<送り主>`、契約 DR-0006 / DR-0008 / DR-0033)。v1 の webui と dump はこの v2 直送封筒をすでに描画・抽出できる (`packages/protocol/src/ccmsg-direct-transcript.ts`、DR-0027 §6)。

## Decision

### 1. セッション間メッセージは `sid` 宛ての直送にする

- daemon に `sid` 宛ての送信 op を追加する。宛先は単一セッションとし、room を経由せず `PeerInjector.send` で封筒を書き込む (手順・期限値は DR-0034 §2 を踏襲)
- 封筒・宛先表記・`mid`・返信行は v2 契約の形に揃える (v1 webui / dump が既に対応しており、v2 移行時もエージェントの知識が継続する)。ただし返信行の launcher は v1 の `bin/ccmsg` 絶対パス (`resolveLauncher`) のままとする (PATH 上の `ccmsg` は v2 を指し得るため)
- 本文は宛先 (`post` の `sid`、`reply` の `mid`) 以降の語を空白 1 つで連結したものとする (エージェントがクォートなしで書きがちなため、1 語目だけ送ると TL 全文表示と食い違う)。本文位置では既知オプション名 (`--to` / `--sid` / `--as-session` / `--help`) に完全一致する語のみオプション扱いとし、それ以外の `-` / `--` 始まりは本文に含める (`--` は以降の区切りで本文に含めない)。CLI と TL / dump は共通関数 `splitSendWords` を用いてずれを防ぐ
- 返信宛先は封筒の `--to` で明示し、daemon は `mid` から送り主を引く送信 index を持たない (v2 契約 DR-0008 と同じ)
- 送信結果 (到達 / 未達理由 / 到達未確認) は呼び出し元 CLI に返す (DR-0034 のログ記録のみから変更)
- 受け手ソケットへの書き込み途中で期限超過した場合は到達可否が不明なため **`unconfirmed`** とする (残りが届いていて再送で二重化し得るため未達と分離)。CLI は専用終了コード `3` と二重送信リスクの案内を返し、TL と dump でも未確認表示とする。接続不能または 1 バイトも書けなかった場合のみ未達 (`unreachable`) とする

### 2. room と room 前提の機能を削除する

- 通常 room、broadcast room、room 系 op (`create_room` / `next_room` / `read` / `room_history` / `rooms` / `leave` / `invite` / `kick` / `archive_room` / `set_title`)、`to` 配信フィルタ、room id の `mid`、per-room `seq`、room storage を削除する (注: 既存 room の読み取り専用閲覧に要る `rooms` / `room_history` / `read` (`user` role) のみ §3 のとおり残す)
- 移行順序は「直送の送り口追加 → 利用側 (CLI・webui TL・dump・say) 移行 → room 削除」とし、稼働中セッション間の通信断を避ける
- subscribe stream から room 配送を外し、`notify` / `net_online` / `keepalive` のみにする (後に DR-0039 §9 で session role の subscribe stream 自体を廃止)

### 3. 未達時の扱い・人への経路・一斉送信・say・既存データ・横断ビュー (kawaz 2026-10-09 裁定)

- **未達メッセージの扱い**: 未達理由を送り主へ返すのみで、daemon はメッセージを預からない (再送・断念の判断は送り主エージェントに委ねる)。v2 の永続 inbox は v1 へ持ち込まない (v1 だけの永続状態を増やさない)
- **セッションから人への経路**: 新規経路は作らない。ユーザ入力は DR-0035 で composer から入り返信は TL に出る。セッションからの自発通知は PushNotification (TL に 🔔 表示、DR-0027 §6.3) で足りる (後に DR-0039 §3 / DR-0045 で `say` tool へ移行)
- **一斉送信**: broadcast の代替は持たない。必要な場合は送り主が `ccmsg peers` の結果へ順に送る
- **`say`**: room には載せず、発声・表示・既読は [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) で規定する
- **既存 room データ**: `rooms/r*.jsonl` は削除せず、webui に読み取り専用の最小閲覧機能 (一覧と本文) を残す。作成・投稿・招待・archive 等の書き込み UI・コードはすべて削除する
- **横断ビュー**: room 一覧に代わる横断ビューは作らず、セッション間のやり取りは各セッションの TL (送受信封筒の描画) で確認する

## Alternatives Considered

- **案 A: room を残し、1on1 だけ廃止する**: 不採用。使われていない仕組み (daemon / webui / CLI の room 系と 55 本のテスト) の維持費を払い続けることになる。room の動機だったリレー問題は規約で解消済み
- **案 B: v1 独自の直送形式 (op 名・mid 体系) を作る**: 不採用。v1 webui が v2 直送封筒に既に対応しており、v2 移行時にエージェントの操作形式を変えずに済むため独自形式の利点がない

## Consequences

- 変更範囲は広範: protocol の room 系型・op、daemon の `storage.ts` 全体と `server.ts` の room 系、CLI の room サブコマンド、webui の room 画面と URL (`/r/<id>`、`docs/design/webui-url-grammar.md`)、関連テスト 55 本、README
- `packages/protocol/src/ccmsg-direct-transcript.ts` の `classifyCcmsgSendResult` は v1 CLI の `{"ok":…}` 応答を room CLI 応答とみなして除外しているため、直送応答の形式または判定ロジックを調整する
- DR-0001 §3–§6、DR-0003 §2 / §4–§6 の room log 前提部分、DR-0027 §1–§4 は本 DR で置き換わる。DR-0034 は宛先が room member から単一 `sid` に変わる
- v1 plugin は当時 SKILL を持たず SessionStart hook も出力しないため、エージェントが直送を知る入口は封筒の返信行と CLI help となる (`ccmsg peers` の案内位置は実装時判断 → 後に DR-0039 で typed tool と skill へ移行)

## 関連

- [DR-0035](./DR-0035-user-input-via-composer-fill.md) — ユーザ入力の composer 化と 1on1 廃止 (本 DR の前段)
- [DR-0034](./DR-0034-peer-socket-injection.md) — peer 注入 (直送手段として継続利用)
- [DR-0027](./DR-0027-tl-ccmsg-canonical-lookup.md) §6 — 直送封筒の TL 表示と dump
- `kawaz/ccmsg-protocol` DR-0006 / DR-0007 / DR-0008 / DR-0033、`kawaz/ccmsg` DR-0008 — v2 の直送・inbox・返信行の設計
