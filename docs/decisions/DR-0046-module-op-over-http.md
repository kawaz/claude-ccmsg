# DR-0046: hooks module から daemon への要求を Unix socket 上の HTTP 単一エンドポイント (`POST /op`) に統合し、呼び出し元をソケット相手の PID で判定する

- Status: Accepted (2026-10-28、kawaz 裁定) — ✅ 実装済み (daemon の `http.sock` の `POST /op` (`op-http.ts`、`http1.ts`、`peer-pid.ts`)、protocol の `module-op.ts` (socket の名前・`stateDirOf`・body の型)・`protocol-version.ts`・ErrorCode `unknown_peer`、module の `daemon-op.ts` と `send` / `peers` / 事実 / 案内 / サイドカーの依頼への返事の差し替え、CLI の `sidecar send-message` / `peer-list` / `facts` / `reply` の削除)。実機の確認は [findings 2026-10-28-mod-http-op](../findings/2026-10-28-mod-http-op.md)。今の版の module はこの口を使わない: module と daemon のやりとりは [DR-0071](./DR-0071-module-pipe-connection.md) の中継プロセスの接続を通る。この口を使うのは前の版の module で、daemon がこの口を開けておく期間と消す基準は DR-0071 §5 が定める
- Date: 2026-10-28

## Context

従来、hooks module が daemon へ要求を送る際は、呼び出しごとに `$.process.run([<plugin root>/bin/ccmsg, ...])` で CLI プロセスを起動していた。`send` / `peers` は `ccmsg sidecar send-message` / `peer-list`、セッション事実は `ccmsg sidecar facts`、サイドカー依頼への応答は `ccmsg sidecar reply`、初回 turn 前の案内 URL は `ccmsg status` を使用していた。Bun の起動を含めて 1 回 0.1〜0.3 秒かかり ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) Consequences、findings の表)、事実送信は turn や計測のたびに発生するためプロセス起動コストが大きかった。

DR-0039 では `$.http.fetch` の `socketPath` で daemon と直接通信する案 (Alternatives B10) を見送った。理由は、daemon 側の HTTP エンドポイントと session role の識別設計が必要だったことと、`socketPath` が任意の Unix socket に接続できるか未確認だったことである。

kawaz 2026-10-28 の裁定:

- module → daemon 通信を、呼び出しごとの CLI 起動から Unix socket 上の HTTP 単一エンドポイントへ切り替える。低コストであれば高頻度に通信してよい
- 同一ユーザの別プロセスが他セッションの sid を騙れる経路になるため、自己申告 (`hello`) を identity の正本にしない。daemon がソケット相手の PID を取得し、PID ↔ session id の対応から呼び出し元を判定し、未知の相手は拒否する

### 実測 (Claude Code 2.1.312、Bun 1.4.2、[findings 2026-10-28-mod-http-op](../findings/2026-10-28-mod-http-op.md))

- `$.http.fetch(url, { socketPath })` は任意の Unix socket に接続できた。型定義の「near 100 B at most」「one per session, in a private directory」は制限として機能しておらず、一時ディレクトリ下の 93〜189 byte パス (189 は Bun が listen 可能な最長) のすべてで 200 を返した
- 無応答サーバに対しては host が 30 秒で `aborted: no complete answer within 30000ms` により reject した (1 回)。`init` に timeout 指定は無い
- `$.http.fetch` は `Content-Length` 付きの HTTP/1.1 で `Connection: keep-alive` を送信する (`User-Agent: Bun/1.4.4`)
- ソケット相手の PID は Claude Code プロセス (`claude …`) の PID と一致した (`getsockopt` の `LOCAL_PEERPID`・`ps`・`$.process.run` 子プロセスの親 PID で確認、2 回)。hooks worker は別プロセスではない
- `claude -p` プロセスも `session.start` 時点で `<config dir>/sessions/<pid>.json` を生成しており、`/clear` 後は同一ファイルの `sessionId` が新 id に更新された (1 回)
- `Bun.serve` のハンドラからは接続ソケットへアクセスできないが、`Bun.listen` のソケットは `fd` (型定義外) を持ち、`bun:ffi` 経由の `getsockopt` で相手 PID を取得できた (macOS: `LOCAL_PEERPID`、Linux (`oven/bun:1.4.2`): `SO_PEERCRED`)

## Decision

以下は本エンドポイントを使用する版の module と daemon の仕様である。現行版 module の通信経路は [DR-0071](./DR-0071-module-pipe-connection.md) が定める。

```mermaid
sequenceDiagram
  participant M as "hooks module ($.http.fetch)"
  participant S as "daemon (http.sock / Bun.listen)"
  participant K as "OS Kernel (getsockopt)"
  participant F as "sessions/<pid>.json"
  participant D as "daemon dispatch"
  M->>S: "POST /op { hello: { sid, ... }, op, ... }"
  S->>K: "LOCAL_PEERPID / SO_PEERCRED"
  K-->>S: "peer PID"
  S->>F: "served config dirs 内で検索"
  F-->>S: "sessionId + config_dir"
  S->>S: "hello.sid と照合 (不一致なら unknown_peer)"
  S->>D: "内部 hello(role=session) → op dispatch"
  D-->>S: "wire JSON response"
  S-->>M: "HTTP 200 (Connection: close) + JSON"
```

### 1. エンドポイント: state dir の `http.sock` (`POST /op`)

- daemon は既存の `daemon.sock` (1 行 1 JSON wire) とは別に、同じ state dir に `http.sock` を bind して HTTP/1.1 を話す。エンドポイントは `POST /op` の 1 つのみとし、op 名は body の `op` フィールドで指定する
- ソケットを分離するのは、`daemon.sock` の行指向 wire 読み手に HTTP 判別ロジックを混ぜないためである
- `Bun.listen` で受けて最小限の HTTP/1.1 パーサを自前実装する (`http1.ts`)。`Bun.serve` では接続ソケットを取得できず相手 PID (§3) を読めない。対応形式は `$.http.fetch` (および curl・Bun fetch) が送る要求行・ヘッダ・`Content-Length` 付き body のみ。chunked body (501)、16 KiB 超のヘッダ (431)、8 MiB 超の body (413) は拒否する。1 接続 1 リクエストとし、応答に `Connection: close` を付けて閉じる
- `http.sock` は `daemon.sock` より短いため、`daemon.sock` を bind できる state dir なら必ず bind できる。`sun_path` 長対策で別ディレクトリへ逃がさない ([DR-0035](./DR-0035-user-input-via-composer-fill.md) §3 と同方針)
- ファイルモードは `0600` (bind 直後に chmod)。起動時はロック取得後に残留 `http.sock` を unlink し、shutdown 時はロック解放前に停止する
- 接続は idle で切断せず、応答タイミングは各 op (`send_message` の配送待ち等) に委ねる

### 2. リクエストとレスポンス

- リクエスト body は wire リクエスト JSON (`{ op, ... }`) に `hello` フィールド (`{ sid, ccmsg_version?, protocol? }`、§3) を加えた単一オブジェクト。`request_id` は省略する (指定しても daemon が上書きする)
- daemon は 1 リクエストを 1 接続として処理する。§3 で決定したセッションの `hello` を生成し、残りを op リクエストとして `daemon.sock` と同じパイプライン (`readRequest`、プロトコル世代検査、名乗り検査、dispatch) へ順に通し、終了時に接続を閉じる
- レスポンスは wire 応答 JSON (`{ ok: true, ... }` または `{ ok: false, error: { code, msg } }`、`request_id` 付き) をそのまま HTTP 200 本文として返す。`hello` が拒否された場合はそのエラー応答を返し op は実行しない
- body が JSON オブジェクトでない、または `hello` 形式不正なら HTTP 400 (`bad_request`)。`/op` 以外の path は 404、`POST` 以外のメソッドは 405 (`Allow: POST`)、HTTP 構文エラー等は 400 / 413 / 431 / 501 (短い理由文) を返す
- クライアントは 200 と 400 の本文を wire 応答として解釈し、それ以外のステータスは ccmsg 以外の応答として扱う

### 3. 呼び出し元の判定: ソケット相手のプロセス

- daemon は接続受諾時にカーネルから相手プロセスの PID を取得する (`peer-pid.ts`、`bun:ffi` 経由の `getsockopt`、macOS: `SOL_LOCAL` / `LOCAL_PEERPID`、Linux: `SOL_SOCKET` / `SO_PEERCRED`)。ただし macOS の `LOCAL_PEERPID` は connect 時の記録ではなく「相手端を最後に送受信したプロセスの PID」であり、プロセス終了後も再利用された別プロセスを指しうる (procline findings `2026-11-15-socketpair-peer-after-fork-exec` で 48 秒の PID 再利用を再現済み)。また fork や `SCM_RIGHTS` で fd を渡せばそのプロセス PID になる
- 取得した PID に対応する `<config dir>/sessions/<pid>.json` (Claude Code のプロセス別 state file) を daemon の到達可能 config dir 内で探索する。対象は daemon が serve する dir (`CCMSG_CLAUDE_CONFIG_DIRS`、既定 state dir なら `$HOME/.claude*`) とサイドカー `hello` で登録された dir (`sessionScope`)。ファイルの `pid` が一致し `sessionId` が到達範囲にあれば、そのセッションと config dir を呼び出し元として確定する
- 記録がそのプロセス自身のものであることを開始時刻で確かめる: プロセスの開始時刻 (`process-info.ts`、macOS は `proc_pidinfo` の `pbi_start_tvsec`、Linux は `/proc/<pid>/stat` の starttime) が記録の `startedAt` 以前でなければ、同じ PID を持っていた終了済みプロセスの記録とみなして使わない。`startedAt` が無い記録や開始時刻を読めないプロセスも使わない (`process-session.ts`、裁定は issue `2026-11-27-http-op-peer-pid-reuse`)
- 見つからない場合や PID 取得失敗時は ErrorCode `unknown_peer` で拒否し op を実行しない (`process <pid> is not a Claude Code session in a config dir this daemon reaches`)
- body の `hello` には PID から導出できない情報のみを含める:
  - `sid`: module が意図するセッション (`$.session.id()`)。PID から確定した `sessionId` と不一致なら `unknown_peer` で拒否し (`process <pid> runs session <a>, not <b> (its id may have just changed: /clear, /resume)`)、`/clear` 直後の id ずれによる誤送信を防ぐ
  - 例外: サイドカー依頼への応答 (`sidecar_reply`) のみ、同一プロセスが過去に使用していた id であれば許可する (kawaz 2026-10-28)。`/clear`・`/resume` 前に届いた依頼への応答は旧 id で返るため、daemon は PID ごとに観測済み `sessionId` を生存中メモリに保持する (`PeerSessions`、daemon 再起動で消去)
  - `ccmsg_version`: plugin root の `package.json` の `version` (`ccmsg version` と同値)。bundle への焼き込みを避けるため実行時に `$.fs.read` で読む (読めなければ省略し debug log に記録)
  - `protocol`: `PROTOCOL_VERSION`。`version.ts` と分離した `protocol-version.ts` に置き、bundle はプロトコル版のみ持つ。major 不一致は `hello` 検査で拒否する ([DR-0002](./DR-0002-daemon-supervision.md) §4)
- daemon が内部生成する `hello` は `role: "session"`、`sid`、`config_dir`、`ccmsg_version`、`protocol` を持ち、所在 (`cwd` / `repo_root` / `branch`) と `transcript_path` は含めない:
  - 所在を省略した `hello` は既存の登録所在を維持するため、サイドカー `hello` で設定された所在が壊れない
  - `transcript_path` を省略した `hello` は既採用パスを維持し再探索しない (全 config dir の `projects/` 走査は実ホームで約 30 ms かかるため)。未採用時 (初回 transcript 生成前) のみ従来どおり探索する
- 本エンドポイントに user role は存在しない。user role 専用 op は dispatch の role 検査で拒否される

### 4. 本エンドポイントで拒否する op

1 リクエスト 1 応答で接続を閉じるため、接続の持続を前提とする op は `bad_request` で拒否する:

| op | 扱い | 理由 |
|---|---|---|
| `hello` | 拒否 | 名乗りは `hello` フィールドと相手 PID で代替する |
| `sidecar_hello` | 拒否 | 接続維持期間を run 生存期間とする op (DR-0035 §3) のため即閉鎖と矛盾する |
| `subscribe`、`transcript_subscribe`、`transcript_unsubscribe`、`session_status_subscribe`、`session_status_unsubscribe` | 拒否 | push 購読は応答後の接続維持を前提とする |
| 上記以外の全 op | 許可 | 単発リクエスト・レスポンスで完結する (role 制限は dispatch のまま) |

`session_launch` も許可されるが、最大待機が約 51.5 秒 (`launch_timeout_seconds` 上限 50 秒 + 猶予 1.5 秒) あり host の 30 秒打ち切り (§6) を超えうる。そのため `launch` tool には待機を 15 秒で区切る専用 op `launch_tool` を使う ([DR-0018](./DR-0018-session-launcher.md) §3.7)。

### 5. セキュリティと権限境界

- `http.sock` のパーミッションは `0600` で同一 UID プロセスのみ接続でき、さらに daemon 到達範囲の state file が指す Claude Code セッションプロセスのみ実行できる
- ブラウザの fetch / WebSocket は Unix socket に接続できないため、Origin・送信元 IP・`Host` ヘッダの検証は行わない (module は `http://ccmsg/op` を指定する)
- 防げる脅威と限界: 同一 UID の別プロセス (Bash 内スクリプト等) が body で他セッションの sid を騙る誤送信や単純な成りすましを防げる。一方、同一 UID プロセスは `sessions/<自PID>.json` を自作できるため悪意ある同 UID プロセスまでは防げない。終了済みセッションの記録が残ったまま PID が再利用された場合の偶発的な取り違えは、§3 の開始時刻の確認で防ぐ。`daemon.sock` も同 UID に開いており、同一の信頼境界にある

### 6. module 側クライアント

- `hooks/daemon-op.ts` に単一関数 `daemonOp($, request, { timeoutMs? })` を置く。state dir は daemon と共通の `stateDirOf` (`CCMSG_STATE_DIR` / `XDG_STATE_HOME` / `HOME`) で解決し、`$.http.fetch("http://ccmsg/op", { method: "POST", body, socketPath })` で送信する
- 戻り値は 4 区分:
  - `answered`: wire 応答本文テキスト (呼び出し元が各 op スキーマまたは `ErrorResponse` でパース)
  - `no_daemon`: `http.sock` も `daemon.sock` も存在しない (未送信)
  - `outdated`: `daemon.sock` はあるが `http.sock` が無い旧 daemon (未送信)
  - `unanswered`: fetch が reject (接続失敗・host 30 秒打ち切り) または 200 / 400 以外のステータス (到達不明。待ち中の Esc 挙動は未確認)
  - ソケット存在確認 (`$.fs.exists`) は fetch が reject した時のみ行い、成功経路に I/O を増やさない
- 原則としてクライアント側タイムアウトは設けず、daemon 側期限と host の 30 秒上限に委ねる。例外としてユーザ入力をブロックする初回案内の `ping` のみ `$.clock.after` との race で 3 秒上限とする (`tool.call` でタイマー待機が hook 10 秒予算に算入されるか未確認のため十分短くする)
- CLI 経由で残る `permit` (§7) を除き、tool は daemon を自動起動しない。daemon 起動契機はセッション開始・`/clear`・`/resume` (`ccmsg sidecar begin`)、`permit` (`ccmsg sidecar permit`)、ユーザ CLI のみとし、`send` / `peers` による `ensureDaemon` 起動・自動更新は廃止する
- tool が model へ返すメッセージ:

| 結果 | `send` | `peers` |
|---|---|---|
| `no_daemon` | ccmsg の daemon が居ないので、送っていない。daemon を起こす (`ccmsg daemon start`) | 一覧を返せなかった: ccmsg の daemon が居ない。daemon を起こす (`ccmsg daemon start`) |
| `outdated` | ccmsg の daemon がこの plugin より古いので、送っていない。daemon を更新する (`ccmsg daemon restart`) | 一覧を返せなかった: ccmsg の daemon がこの plugin より古い。daemon を更新する (`ccmsg daemon restart`) |
| `unanswered` | ccmsg の daemon から返事が無く、届いたか確かめられなかった: <理由>。(送り直しの注意) | 一覧を返せなかった: <理由> |
| 拒否 (`ok: false`、`unknown_peer` 含む) | `internal` 以外は「daemon が送信を断ったので、送っていない: <msg>」、`internal` とパース不能は「確かめられなかった」 | 一覧を返せなかった: <msg> |

事実送信と案内はユーザに見えないため、`no_daemon` は黙殺し (次回起動した daemon が `session.facts` で問い合わせる)、それ以外は debug log に 1 行記録する。

### 7. 移行対象と対象外

移行対象 (module 呼び出しを差し替え、CLI 内部コマンドを削除):

| 呼び出し | op | 削除する CLI 内部コマンド |
|---|---|---|
| tool `send` | `send_message` | `ccmsg sidecar send-message` |
| tool `peers` | `peer_list` | `ccmsg sidecar peer-list` |
| セッション事実 | `session_facts` | `ccmsg sidecar facts` |
| サイドカー依頼への応答 (DR-0035 §3) | `sidecar_reply` | `ccmsg sidecar reply` |
| 案内の URL (DR-0039 §5) | `ping` (`webui_url`) | なし (`ccmsg status` はユーザ向けとして維持) |
| tool `launch` (kawaz 2026-10-29) | `launch_tool` (15 秒上限、超過は notify 返却、[DR-0018](./DR-0018-session-launcher.md) §3.7) | `ccmsg sidecar launch` |

本 DR で移行しないもの:

- `ccmsg sidecar begin`: state file 書き込みと daemon 起動・旧版置換を担うため daemon 不在でも動く CLI が必須
- `ccmsg sidecar permit`・request override・turn abort: DR-0040 / DR-0041 / DR-0044 完了後に順次移行する。`say` は CLI を使わず daemon が push 行から発声する ([DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §6)
- daemon → module 方向: サイドカーによる依頼配送と `describe` 版取得 (`ccmsg version`) は DR-0035 §3 のまま維持し、依頼への応答のみ本エンドポイントへ移す

### 8. 互換性

- 旧版 plugin の module は自 plugin root の CLI を呼ぶため、新版 CLI から内部コマンドを削除しても影響しない
- 新版 module が `http.sock` 非対応の旧 daemon に当たった場合は `outdated` を返す (通常は開始時の `sidecar begin` が daemon を更新するため、開始後に手動で旧 daemon へ戻された場合に限られる)
- `daemon.sock` の wire とプロトコル世代は変更しない。旧 CLI 互換および `daemon.sock` 側の自己申告 `hello` はそのまま維持する

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| 呼び出し元を body の `hello` (自己申告 sid) で決める | 同一ユーザの別プロセスが他セッションの sid を騙れる (kawaz 2026-10-28) |
| `Bun.serve({ unix })` で受ける | ハンドラから接続ソケットへ到達できず相手 PID が取れない |
| 相手 PID を `lsof` 等の外部コマンドで調べる | リクエストごとのプロセス起動コストが daemon 側へ移るだけ |
| `daemon.sock` で先頭バイトから HTTP と wire を判別する | wire パーサに HTTP 判別が混入する。ソケット分離の方が単純 |
| op ごとにエンドポイントを切る (`POST /send_message` 等) | op 増加のたびにパス体系が増え、既存の op 名 dispatch と二重になる |
| 初回名乗りで token 発行し以降 token 認証する | 往復と再起動で消える状態が増える。相手 PID による毎回判定で足りる |
| keep-alive で接続を再利用する | 1 要求往復は約 0.5 ms (Consequences) と十分速く、再利用すると要求区切りと相手 PID 引き継ぎ管理が増える。必要になった段階で拡張する |
| module 側に自前タイムアウト (`$.clock.after`) を標準装備する | `tool.call` hook でタイマー待機が 10 秒予算に算入されるか未検証であり、host 30 秒と daemon 期限で足りる |
| module から所在 (`$.session.cwd()`) を名乗る | 所在は 1 組であり `branch` / `repo_root` を欠いた上書きで `fs-access` 範囲が壊れる |

## Consequences

- `send` / `peers`・事実送信・案内・サイドカー応答で CLI プロセス起動が無くなり、往復時間は旧 CLI の約 0.1 秒 (中央値 97〜117 ms、初回 578 ms) から 1〜4 ms へ短縮された (findings の表)
- 1 要求 1 接続の負荷実測 (同一プロセス内 daemon、`session_facts`、採用済み transcript パス): 直列 1000 回が 450 ms (1 回 0.45 ms、daemon 処理 0.23 ms)、同時 200 本が 28 ms、同時 500 本は listen backlog 超過で失敗、1 MiB body が 73 ms。1 セッション直列送信であれば同時本数はセッション数程度に収まり、行ごと push (DR-0045) の負荷も許容範囲内
- 初回 transcript 生成前のセッションは `hello` ごとに全 config dir の `projects/` を探索するため 1 要求約 30 ms かかる
- daemon 停止中に `send` / `peers` が daemon を復活させなくなり、daemon 起動・旧版置換の契機が `sidecar begin` / `sidecar permit` / ユーザ CLI に統一された
- daemon が serve しない config dir のセッション (テスト用 daemon 等) では、サイドカー `hello` 登録前の初期要求が `unknown_peer` になる (事実は次変化か `session.facts` 問い合わせで補完)
- `/clear` 直後の sid ずれ期間は `unknown_peer` で拒否される (観測 1 回では state file が先に更新され新 id が通った)
- daemon 再起動直後にサイドカー名乗り直し前で旧 id 応答が来た場合は未記録のため `unknown_peer` になりうる (通常は名乗り直し時の `session.facts` で先に記録される)。また再起動直後に module 要求が先行すると所在なし登録が一時的に作られ、サイドカー名乗り直しまで repo / workspace 欄が空になる
- `ping` の `clients` にはリクエスト処理中の一時接続も含まれる
- `peer-pid.ts` は macOS と Linux (glibc `libc.so.6`) のみ対応。他 OS ではすべて `unknown_peer` になる
- `bun-types` (1.3.14、1.4.4) の `Socket` 型に `fd` が無いためスキーマ経由で読む
- 本 DR により置き換わる過去判断: DR-0039 Alternatives B10 (採用へ変更)、DR-0039 §4 の module transport、DR-0035 §3 の返事・事実送信、DR-0039 §5 の URL 取得 (`ccmsg status`)

## 関連

- [findings 2026-10-28-mod-http-op](../findings/2026-10-28-mod-http-op.md) — `$.http.fetch` の `socketPath` と相手 PID の実測、往復時間・負荷計測
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) — tool と daemon の関係、§5 の案内、B10
- [DR-0035](./DR-0035-user-input-via-composer-fill.md) §3 — サイドカーとセッションの事実
- [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) — say と `permit` の音声、行の push
- [DR-0034](./DR-0034-peer-socket-injection.md) §5 — `sessions/<pid>.json`
- [DR-0018](./DR-0018-session-launcher.md) §3.7 — `launch` の待ち
- [DR-0002](./DR-0002-daemon-supervision.md) — state dir と socket の置き場
