# DR-0002: Daemon supervision & lifecycle

- **Status**: Accepted (2026-07-03)
- **Date**: 2026-07-03
- **前提**: [DR-0001](./DR-0001-central-daemon-architecture.md) §9 が本 DR に委譲した必須項目を確定する
- **記述規約**: DR-0001 と同じ ([kawaz] / [提案] / [保留])

## Context

daemon には「ユーザが存在を意識せず使える」lazy 常駐が求められる [kawaz]。launchd / systemd のような外部 supervisor に頼らず、クライアント側の「軽量静寂チェック + 自動起動」で成立させる。本 DR はそのための機構 (単一インスタンス保証 / version mismatch / crash 回復 / JSONL 耐久性 / observability) を確定する。

```mermaid
flowchart TD
  CLI["CLI 呼び出し (ensureDaemon)"] --> CONN{"daemon.sock へ接続"}
  CONN -->|"成功"| VER["version 比較 (hello 失敗時は ping)"]
  VER -->|"client が厳密に新しい"| UP["shutdown (reason: upgrade) 送信"]
  VER -->|"同じ or daemon が新しい"| USE["既存 daemon をそのまま利用"]
  UP --> WAIT["旧 daemon 終了待ち (UDS 切断。終了の処理中の hello の拒否はプロセスの終了まで待機)"]
  WAIT --> SPAWN["daemon を detached spawn"]
  CONN -->|"失敗"| SPAWN
  SPAWN --> LOCK{"daemon.lock 排他ロック"}
  LOCK -->|"獲得 (勝者)"| BIND["stale socket 削除 → bind → 起動完了"]
  LOCK -->|"敗北"| EXIT["即 exit"]
  BIND --> RETRY["CLI が backoff 付きリトライで接続"]
  EXIT --> RETRY
  RETRY -->|"成功"| USE
  RETRY -->|"12 回失敗 (約 10s)"| ERR["throw (daemon.log 末尾を添える)"]
```

## Decision

### 1. Filesystem layout [提案]

- **runtime**: `${XDG_STATE_HOME:-~/.local/state}/ccmsg/` — `daemon.sock` / `daemon.lock` / `daemon.pid` / `daemon.log`
- **data**: `${XDG_DATA_HOME:-~/.local/share}/ccmsg/dumps/` (dump の出力)。同じ dir の `rooms/` は daemon が読み書きしない ([DR-0076](./DR-0076-remove-room-code.md))
- runtime と data を分離するのは、「消えて困るのは data だけ」を構造で示すためである。UDS のパス長制限 (macOS 104 bytes) にも収まる

### 2. 起動経路: daemon を起こすのは CLI の ensure-daemon だけ [kawaz]

- **ensure-daemon の基本フロー**: daemon と通信する CLI コマンドは接続前に `ensureDaemon` (`packages/cli/src/client.ts`) を通る。connect に成功すればそのまま使い、失敗すれば spawn 手順へ進む。正常時のコストは connect 試行 1 回で済む [kawaz「軽量静寂にチェック+自動起動」]。稼働中の daemon にだけ用があるコマンド (`status`、`daemon stop`、`secret`) は自動起動しない
- **起動トリガ**: CLI を呼ぶのはユーザ (端末や justfile の `ccmsg notify` 等) と hooks module である。hooks module が daemon を起動しうる CLI を呼ぶのは、セッション開始時および `/clear`・`/resume` 時の `ccmsg sidecar begin` のみ (state file を書き込み、daemon を起動し、古ければ置き換える。[DR-0039](./DR-0039-all-mods-and-typed-tools.md) §2)
- **セッション常駐経路は daemon を起動しない**: module と daemon のやりとり (`send` / `peers` / `launch` / `permit` / `comment_reply` の各 tool、セッション事実、会話行、案内、daemon からの依頼と返答) は、module が常駐させる中継プロセス (`ccmsg sidecar pipe`) 経由で行う ([DR-0071](./DR-0071-module-pipe-connection.md))。daemon 不在時、中継プロセスは接続できずに終了し、module は daemon を起動せず再接続を繰り返す。その間の tool は何もせず不在エラーを返す ([DR-0046](./DR-0046-module-op-over-http.md) §6 の文)。ユーザが手動停止した daemon を、セッション存続中の常駐経路が蘇らせないためである
- **外部 supervisor 不使用**: launchd / systemd に daemon を常駐させて監視させること (`KeepAlive` 等) は行わない。macOS では、ログイン時に daemon を 1 回起動するジョブを opt-in で登録できる (`ccmsg service register`、[DR-0074](./DR-0074-macos-login-identity.md) §10)。ジョブは daemon を常駐させず、停止した daemon の起動と版の入れ替えは本節と §4 のクライアントが行う
- **spawn する daemon の環境変数** (実装: `packages/daemon/src/env-patterns.ts`、`packages/daemon/src/user-temp-dir.ts`):
  - CLI は自身の環境から `CLAUDE*`・`ANTHROPIC_*`・`AI_AGENT` に一致するキー (`CLAUDE_CONFIG_DIR` を除く) を除外し、`TMPDIR` を OS の利用者ごとの一時ディレクトリに置き換えて daemon へ渡す。除外パターンは起動コマンドの `clean_env` / `keep_env` の既定 ([DR-0018](./DR-0018-session-launcher.md) §3.1) と同一である
  - **Claude / Anthropic 系を除外する理由**: セッション内で CLI が呼ばれた場合、環境にはそのセッション固有の変数 (session id、messaging socket / token、`CLAUDE_CODE_CHILD_SESSION` 等) や config dir の settings の `env` が含まれる。daemon は生存中ずっとそれを保持して起動コマンド・say コマンド・`claude update` へ継承させるため、起動先が起動元セッションを名乗ったり、対話の claude が transcript とセッション記録を書かなくなる問題が生じる ([findings 2026-11-25-daemon-inherited-env](../findings/2026-11-25-daemon-inherited-env.md))。daemon 自身はこれらを参照しない
  - **パターン一致にする理由**: Claude Code が付与する変数名はバージョンや起動経路 (Bash / hook / module の `$.process.spawn`) ごとに異なり、観測されたものはすべて `CLAUDE` 始まりか `AI_AGENT` だった。パターンで除外すれば将来の変数追加にも対応できる。なお、shell から渡した `ANTHROPIC_*`・`CLAUDE_CODE_*` に依存する自前起動コマンドや `claude update` には届かなくなる
  - **`CLAUDE_CONFIG_DIR` を残す理由**: 起動コマンドが `.envrc` の無い cwd へ launch する際の既定の面になるため (daemon に無い値は `keep_env` で復元できない)
  - **`TMPDIR` を置き換える理由**: macOS では `getconf DARWIN_USER_TEMP_DIR` が返すパス (launchd がログインプロセスに渡す値と同じ。所有者のみ読み書き可能で OS が掃除する) に置き換え、該当ディレクトリが無い OS では `TMPDIR` を外して `/tmp` に落とす。セッション内から CLI が呼ばれると、そのセッション専用の一時ディレクトリ (`<project>/tmp.local/<sid>/`) が `TMPDIR` に入っている。daemon はそのセッションより長く生き、添付ファイルの保存 ([DR-0015](./DR-0015-composer-attachments.md) §2.1) や起動コマンド ([DR-0018](./DR-0018-session-launcher.md) §3.5)・say コマンドの環境継承に `TMPDIR` を使うため、たまたま起動元となったセッションの置き場を引き継ぐと期限切れ削除やサンドボックス権限の破綻が起きる ([findings 2026-11-20-launch-inherits-daemon-tmpdir](../findings/2026-11-20-launch-inherits-daemon-tmpdir.md))。単に unset せず置き換えるのは、macOS で `TMPDIR` 未設定プロセスが全員共有の `/tmp` を使ってしまうのを避けるためである
  - **手動起動の例外**: `ccmsg daemon run` を手動実行した場合は、実行者が選んだ環境をそのまま使う (置き換えるのは CLI が代理で spawn する時だけ)

### 3. 単一インスタンス保証 [提案]

- `daemon.lock` の排他ロック獲得をもって daemon の存在権とする。socket bind はロック獲得後に行う
- **同時 spawn race**: 複数クライアントが同時に spawn を試みても、ロック勝者だけが daemon 化し、敗者は即 exit する。クライアントは backoff 付き接続リトライで勝者へ接続する
- **stale socket**: ロックを獲得できたのに `daemon.sock` が残っている場合は、ロック保持者を正として既存 socket を unlink し、bind し直す
- ロック手段の実機確認は bun 検証 (`docs/findings/`) に従う

### 4. Version mismatch [提案]

- daemon は `hello` / `pong` 応答に自身の `version` を含める
- **newer-wins アップグレード**: クライアントは自身の version と daemon の version を `@ccmsg/protocol` の `compareVersions` で比較し、**クライアントの方が厳密に新しい場合のみ** `{op:"shutdown", reason:"upgrade"}` を送って graceful stop させ、ensure 手順で新 version を spawn する。daemon が同じか新しければ何もしない。newer-wins にするのは、gradual rollout で新旧クライアントが同時接触した際に降格し合うフラッピングを防ぐためである
- **ログインの入れ替え**: 版の比較の後に、クライアントは daemon の macOS のログイン (`hello` 応答の `login`) と自身のログインを比較し、異なり、かつ自身が現在のログインに属する場合に `{op:"shutdown", reason:"login"}` で入れ替える ([DR-0074](./DR-0074-macos-login-identity.md) §10 の経路 A)
- **major 変更時の version 取得**: daemon の version は通常 `hello` 応答から読むが、`hello` が拒否された場合 (protocol の major が異なる旧 daemon) は `hello` 不要の `ping` 応答から読む。protocol major を上げた plugin へ更新した直後は旧 daemon が新クライアントの `hello` をすべて拒否するため、`ping` で読まないと入れ替えられない
- **graceful stop の手順**: 新規受付停止 → 接続中クライアントへ `{ev:"restarting"}` 送信 → 後継 daemon と競合する全資源 (listen port、pid file、lock 等) の解放 → UDS listener 停止 → exit。UDS 接続不能が旧 daemon 停止完了の唯一の境界であるため、UDS close は競合資源の解放の最後に行う。socket pathname の削除はロックを獲得した後継 daemon の起動時 cleanup に委ねる。module は中継プロセスを開き直し、後継 daemon へ名乗り直す ([DR-0071](./DR-0071-module-pipe-connection.md) §3)
- **終了の処理中の `hello` の拒否と待機** [提案]: 終了の処理を開始した daemon は、開いたままの接続 (`daemon.sock`、webui の WebSocket) の `hello` を `daemon_shutting_down` で拒否し、`daemon.log` に記録する。protocol の major が異なる `hello` も、major の判定より先に同じく拒否する。`ping`、終了の処理の開始の前に `hello` を済ませた接続、`POST /op` ([DR-0046](./DR-0046-module-op-over-http.md)) が要求ごとに内部で通す `hello` には応答を続ける (`POST /op` は 1 要求 1 接続で、待機も後継の起動も行わないため)
  - **クライアント (`ensureDaemon`)**: 拒否を「まだ退去していない」として扱い、拒否された接続を保持して daemon のプロセスの終了 (接続の切断) を待機し、その後に接続 (応答が無ければ起動) をやり直す。後継の起動の境界は従来どおり UDS への接続の失敗である。最初の拒否の時点で、呼び出し側が指定する出力先に待機の開始 (終了の処理中であること、待機の上限、`daemon.log` の場所) を 1 行で通知する。CLI のコマンドは標準エラー出力に書く (標準出力の JSON を変えない)
  - **module の `sidecar begin` の timeout**: module は `sidecar begin` を `$.process.run` の `timeoutMs` の上限 (600000、10 分) で実行する (`BEGIN_TIMEOUT_MS`、`hooks/session-lifecycle.ts`)。timeout を超えると、Claude Code は begin とその配下のプロセスをすべて終了させ (begin が `detached` で起動した daemon も含む)、`$.process.run` を reject する (Claude Code 2.1.339 で実測、[issue 2026-12-09-sidecar-begin-timeout-during-handover](../issue/archive/2026-12-09-sidecar-begin-timeout-during-handover.md))。待機の途中で終了させられた begin は後継を起動せず、中継プロセスも起動しない (§2) ため、timeout は begin 自身の待機 (VCS の参照、退去待ち、終了の処理中の待機、起動の後の接続の再試行。合計で約 7 分 12 秒以内) を打ち切らない値とし、応答の無い daemon で begin が止まった場合の上限としてのみ使う。begin は待たれずに実行されるため、待機の間もセッションは止まらない
  - **`ccmsg daemon stop`**: `shutdown` を送った後、退去待ち (`waitDaemonGone`) を打ち切った場合は `{ role: "user" }` の `hello` を送り、`daemon_shutting_down` の拒否を受けたら `ensureDaemon` と同じく接続を保持して daemon の終了を待機する (待機の開始の通知と上限も同じ。後継は起動しない)。`stopped: true` を出力するのは、UDS への接続の失敗か、`hello` が終了の処理中として拒否されないこと (停止した daemon は終了の処理の開始以降の `hello` をすべて拒否するため、応答したのは終了の後に起動された別の daemon である) を確認した場合に限る。上限を超えた場合は `ok: false`・`stopped: false` と `error` (`code` は `daemon_shutting_down`。`msg` は終了の処理中であること・待機の上限・`daemon.log` の場所・`daemon stop` の再実行で待機を継続できること・終了しない場合に `ccmsg status` で pid を確認できること) を標準エラー出力に書き、終了コード 1 で終わる
  - **`ccmsg daemon start`**: 稼働中の daemon を `ping` (終了の処理中も応答する) ではなく `{ role: "user" }` の `hello` で判定する。`hello` が `daemon_shutting_down` で拒否された場合 (応答の前に接続が切断された場合も同じ) は、`ensureDaemon` で終了を待機して後継に接続し (応答が無ければ起動する)、`started: true` を出力する。`started` は、報告する daemon が開始時に接続した daemon と別であることを示す。理由: `daemon start` は §2 の ensure-daemon を通るコマンドであり、要求は「daemon が稼働している状態にする」ことである。終了の処理中であることを返して終わると、ユーザは終了を待ってから再実行する必要があり、`ensureDaemon` を通る他のコマンドとも挙動が揃わない
  - **webui**: 拒否を受けた接続では接続の状態を `restarting` にし、以降の要求を送らずに daemon の終了による切断を待ち、既存の再接続で後継に接続する (版の照合も後継との `hello` で行う)。待機中に発行された要求は送信せず、接続していない場合と同じく失敗させる (再接続の後に送り直す仕組みは無い)。idle の keepalive も止め、`ping` を送らない。拒否の時点で送信済みの要求 (接続中に積まれ、`hello` の直後に送られたもの等) は、その応答か、切断時の `connection_closed` で決着する
  - **理由**: クライアントの退去待ち (`waitDaemonGone`、約 6 秒の接続の試行) は、終了の処理 (launch の待機、受付済みの agy の `run` と `abort` の待機。[DR-0066](./DR-0066-agy-conversation-tool.md) §10) より短い。拒否が無い場合、退去待ちを打ち切ったクライアントは終了の処理中の旧 daemon と `hello` を交わし、その接続の request は旧 daemon の終了で失敗し、新しい daemon も次の接続まで起動しない ([issue 2026-12-08-daemon-handover-longer-than-client-wait](../issue/archive/2026-12-08-daemon-handover-longer-than-client-wait.md))
  - **待機の上限**: 最初の拒否から 120 秒 (`DAEMON_SHUTDOWN_WAIT_MS`)。根拠は次に列挙する、上限を持つ要素の合計が 100 秒未満であることに限る: launch の待機 51.5 秒 (`LAUNCH_TIMEOUT_SECONDS_MAX` と kill の猶予 2 回と出力の待機)、agy の会話ごとの `run` 1 件 35 秒 (モデルの一覧の読み込みと `init` の待機と `ps`。`abort` 1 件は 10 秒)、配送 5 秒、`ps` 5 秒。上限を持たない要素 (同じ会話の順番待ちの件数、`agy` が読まない依頼の書き込み、tool の待機を超えた request の結果の通知) と、`shutdownDaemon` のその他の待機 (btw の停止、コメント・許可の要求の状態・trace の書き込みの完了、進行中の transcript の読み取り、HTTP の listener の停止) は算定に含めていない。待機が上限を超えた場合、クライアントは終了の処理中であること・`daemon.log` の場所・終了後の再実行・終了しない場合に `ccmsg status` で pid を確認できることを示すエラーで終わる
  - **版の組み合わせ**: 拒否するのは本決定を実装した daemon である。それより前の daemon からの入れ替わりでは、クライアントは従来どおり終了の処理中の旧 daemon と `hello` を交わしうる。それより前のクライアントは拒否を `hello` の失敗として扱い、拒否の文言 (終了後の再実行の案内) を含むエラーで終わる (終了の処理中の daemon を使わない)。protocol の major を上げる入れ替えでは、新しいクライアントは旧 daemon の `hello` の拒否 (major の違い) の後に `ping` で版を読んで `shutdown` を送り、以降の `hello` は終了の処理中の拒否として待機する (旧 daemon が本決定を実装している場合)
  - **`hello` を送る者と protocol の版**: `hello` を送るのは、CLI (`ensureDaemon`、`ccmsg secret take`、`ccmsg service run` の稼働中の daemon の確認、`ccmsg daemon start` の稼働中の daemon の判定、`ccmsg daemon stop` の終了の待機。plugin と同時に入れ替わる)、webui (daemon が配信する)、`POST /op` の要求ごとの内部の `hello` (daemon 自身が組み立てる。拒否の対象外) である。module の中継プロセスの名乗りは `module_hello` であり、終了の処理中も受け付け、daemon の終了による切断の後に後継へ名乗り直す ([DR-0071](./DR-0071-module-pipe-connection.md) §3)。エラーの種類の追加で hooks の bundle は変わらないため、`PROTOCOL_VERSION` は上げない (下記の表と CI ガード)
- **plugin 更新後の反映タイミング**: 新 CLI と旧常駐 daemon の差は、新版の CLI が次に daemon へ接触した時点 (次のセッション開始時の `sidecar begin`、またはユーザの CLI 実行) で解消される。module の中継プロセスは daemon を置き換えない (§2) ため、それまでは旧 daemon が動き続ける。即座に揃えたい場合はユーザが `ccmsg daemon restart` を実行する

#### protocol の版 (major.minor) [kawaz 2026-11-08]

daemon とクライアント間の契約 (`packages/protocol` のスキーマ) の版は、リリース版とは別に `PROTOCOL_VERSION` (`{ major, minor }`、`packages/protocol/src/protocol-version.ts`) として手動管理する。クライアントは `hello` の `protocol` で自身の版を名乗り、daemon は `hello` と `ping` の応答で自身の版を返す。更新種別の判断基準は以下の通り:

| 変更の種類 | 上げる箇所 | daemon の扱い | webui の表示 |
|---|---|---|---|
| 通信不能になる変更 (封筒・hello・subscribe・event の構造) | major (minor は 0 に戻す) | major が異なる hello を拒否し、session の hello ならその sid に stale 印 (`PeerInfo.stale_client`) を付ける | そのセッションの ccmsg を赤 (`--danger`) 表示: Sessions 行の ⚠、Status の CCMSG 行、TL 下状態行の `ccmsg v…`。本文は印と版 (`⚠ v… (protocol 1)`)、説明は title に置く (状態行の版は拒否された client のもの)。webui 自身の bundle の major が daemon と違えばリロードボタンを赤にし、title で「ccmsg の protocol が変わった。リロードしてください」と案内 |
| 通信は通るが意味がずれうる変更 (tool / op の追加削除、schema 変更) | minor | 受け入れ、その client の版を `PeerInfo.protocol` に載せる | そのセッションの ccmsg (TL 下状態行の `ccmsg v…`、Status タブの CCMSG) のみ黄色 (`--warn`) 表示 (Sessions 行には出さない)。本文は印と版 (`△ v… (protocol 2.0)`) のみ、説明は title に置く:「このセッションの ccmsg の protocol は `<client>` で daemon は `<daemon>`。リロードでは直らない。セッションを起動し直すと直る」 |
| plugin の版のみ (bundle 変更) | 上げない | 何もしない | リロードボタンを青表示 (version 比較) |

- **minor 違いを受け入れる理由**: 古い module は daemon が送る op の新フィールドを黙って落とす (例: `prompt.send` の `mode: "bash"` を落として通常プロンプトとして投入する)。通信を止めずに警告表示で無言の不具合に気づかせれば十分である。解消にはセッションの再起動 (起動時の plugin の module が読み込まれる、[DR-0035](./DR-0035-user-input-via-composer-fill.md) §3) が必要で、webui のリロードでは直らない
- **major 違いを拒否する理由**: 通信形式が異なる相手とは対話できず、後方互換経路も持たないため (次項参照)。`protocol` を名乗らない hello および数値 (`1`) を名乗る hello は major 1 (`UNANNOUNCED_PROTOCOL_MAJOR`) として拒否する。major を 2 に上げたのは `hello.protocol` の型自体 (数値 → `{ major, minor }`) を変えたためであり、それ以前のクライアントはすべて major 1 として拒否され、セッションの再起動が必要になる
- **ping 応答のフォールバック**: `ping` 応答に `protocol` を含まない daemon も major 1 とみなす。webui は `hello` 拒否時に `ping` でこれを読んで bundle の major と比較する (bundle は daemon が配信するため、major が違えば新旧を問わずリロードで揃う)
- **`PeerInfo.protocol`**: その sid で最後に受理した hello の版を保持する。agents poll のみで把握しているセッション (hello したクライアントが不在) には載らない
- **古い minor の module への引数の断り** [統括 2026-12-11]: daemon は session role の接続が名乗った版 (`daemon.sock` の `hello`、または中継プロセスの `module_hello` の `protocol`) を接続ごとに保持する。その接続の op を引数の検査 (要求のスキーマ) で `invalid_args` として断る時、名乗った minor が daemon の minor より小さければ、断りの文 (`msg`) の後に「この module は daemon より古い版 (protocol <名乗った版>、daemon は <daemon の版>) なので、引数の形が合わない。/reload-plugins かセッションの再起動で module を新しくする」を添える。module の tool は断りの `msg` を tool の結果に含めるため、エージェントは何をすれば使えるようになるかを知る。添える所は要求を読む共通の 1 か所 (`handleOneRequest`) であり、op ごとの処理の中での断り (引数は読めて別の理由で断るもの) と、版が daemon と同じか新しい接続の断りには添えない。古い引数の形は受けない (下記の「後方互換は原則実装しない」)
- **CI / push ガード**: `just push` の依存タスク `check-protocol-bumped` は、`packages/protocol/src/` に `main@origin` からの変更があり、かつ hooks bundle (`hooks/register.bundle.js`、1 行目の bun 記録を除く) の内容が変わるにもかかわらず `PROTOCOL_VERSION` が更新されていない場合に push を止める (`protocol-version.ts` のみの変更は許可)。bundle が変わらない変更 (webui のみが読む schema や、plugin 更新で同時に入れ替わる CLI 専用の変更) では版を上げない。major か minor かの判断は人が上の表で行う

#### 最新であるべきは daemon プロセスだけ

- **セッション側クライアントの寿命**: hooks module は daemon 更新をまたいでセッション起動時の版のまま動き続け、daemon 停止後は中継プロセスの再接続を繰り返して新 daemon へ名乗り直す ([DR-0071](./DR-0071-module-pipe-connection.md) §3)。daemon はセッションを再起動せず、更新通知も会話へ投入しない (コンテキストを消費するため)。版の差は webui が上の表の通り可視化し、解消はユーザによるセッション再起動で行う
- **経路変更時のルール**: module が使う経路 (名乗り、module からの依頼、daemon からの依頼。旧版 module では `POST /op` とサイドカー、DR-0071 §5) を変える際は、旧版クライアントが通らなくなることを意識的に判断し、壊す場合は理由を DR に記す。壊さないための互換分岐は追加しない
- **後方互換は原則実装しない**: ccmsg は kawaz の単一ホストに閉じた系であり、新旧が併存する配布先を持たない (ホスト単位で一括進化する前提)。互換のために旧形式を残したり分岐を足したりすることは禁止し、必要に見えた場合は**実装せず kawaz に相談する** [kawaz]
- **意図的な互換切断の記録**: 互換を切る場合は判断理由と「旧版 module のセッションはその経路が通らなくなるため再起動が必要」である旨を DR に記録する (例: session role の `subscribe` 拒否、[DR-0039](./DR-0039-all-mods-and-typed-tools.md) §9)

### 5. Crash 回復 [提案]

- 外部監視プロセスは置かない。crash した daemon は、次に CLI が `ensureDaemon` で接触した時 (§2: セッション開始・`/clear`・`/resume` の `sidecar begin`、またはユーザの CLI 実行) に再 spawn される。module の中継プロセスは daemon を起動しないため、それまでの間、tool は daemon 不在を返し ([DR-0046](./DR-0046-module-op-over-http.md) §6)、module は中継プロセスの再接続を続けて次の daemon 起動時に名乗り直す
- **crash loop 対策 (クライアント側)**: spawn 後の接続確立を backoff 付きでリトライする (`SPAWN_RETRY_DELAYS_MS`: 25ms から 3s まで 12 回、累計約 10 秒。通常は数百 ms で応答するため前半を細かく刻み、後半は起動が遅い環境への保険とする)。すべて失敗したら `throw` して呼び出し元へ伝播する。spawn した daemon が応答前に非 0 で終了した場合は、その間に `daemon.log` へ書かれた行をエラーへ添える
- **エラー通知の簡素化**: 呼び出し元に「warn-once + 以降沈黙」のような専用状態管理は置かない。`sidecar begin` は失敗時に exit 1 と標準エラーを返し、module はそれをデバッグログへ 1 行残す (`hooks/session-lifecycle.ts`)。追加の通知状態を持つ複雑さに見合う実益がないためである

### 6. JSONL 耐久性

- daemon は room のログを書かない ([DR-0076](./DR-0076-remove-room-code.md))。daemon が追記する JSONL (コメント・送信待ちのプロンプト・trace) の書き込みと耐久性は、それぞれの機能が定める

### 7. Health / observability [提案]

- protocol の `ping` → `pong` ([DR-0003](./DR-0003-wire-protocol.md)) を health check とする
- `ccmsg status`: daemon の生存・version・uptime・pid・接続クライアント数・data dir を表示する
- `daemon.log`: 10 MB (`ROTATE_BYTES`) を超えたら 1 世代ローテーション (`daemon.log.1` へ rename) する。個人スケールでは数日〜数週で 10 MB に達せず、調査時に直前 1 世代が読めれば十分である。`ccmsg daemon run --foreground` でフォアグラウンドデバッグ起動ができる
- 停止は明示的な `ccmsg daemon stop` で行う。**idle auto-shutdown は行わない** (常駐コストは極小であり、再 spawn 頻発の複雑性の方が高くつく)

## Alternatives considered

| 案 | 判定・理由 |
|---|---|
| launchd / systemd 常駐 (`KeepAlive` による監視、または登録を必須にする) | 不採用。インストール手順が増えて「意識せず使える」要件に反し、launchd が旧い版を起動し直すとクライアントによる版の入れ替え (§4) と競合する。lazy spawn (§2) で回復性は十分。ログイン時に 1 回起動する opt-in の登録 (`ccmsg service`、[DR-0074](./DR-0074-macos-login-identity.md) §10) は常駐の監視ではなく、この判断と両立する |
| daemon の自己 version 監視 (バイナリ mtime watch 等) | 不採用。更新は必ずクライアント接触を伴うため、クライアント主導の比較の方が単純かつ確実 |
| version 不一致を等値比較で判定 | 不採用。gradual rollout で新旧クライアントが同時接触するとフラッピングする ([docs/issue/archive/2026-07-10-daemon-version-flapping-on-gradual-rollout.md](../issue/archive/2026-07-10-daemon-version-flapping-on-gradual-rollout.md))。newer-wins (§4) を採用 |
| daemon 更新時に subscribe を自動再起動 / 張り直し案内を出す | 不採用。通知と再接続が毎回セッションのコンテキストを浪費する (§4) |
| spawn 失敗を「5 回連続失敗で 1 回警告し以降沈黙」のセッション状態で管理 | 不採用。retry → throw だけで完結し、呼び出し元の終了コードとログで表面化する (§5) |
| fsync per record | 不採用。100ms 喪失窓の許容と torn 回復 (§6) の安全網を優先。性能実測で問題が出たら再検討する |
| idle auto-shutdown | 不採用 (§7) |

## Open questions

- (なし)

## Next steps

1. bun 検証結果 (ロック手段 / UDS / compile) を findings で確認し、§3 の実装手段を確定
2. MVP 実装 (`packages/daemon`) で本 DR を実装
