# DR-0071 段 4 残りリクエスト・tool `agy` の `TMPDIR` / `running`・tool `send` 8 秒上限の実機検証 — Claude Code 2.1.337

## 目的

段 4 ([2026-12-07-pipe-stage4](./2026-12-07-pipe-stage4.md)) および段 3 で単体テストのみだった項目を、隔離 daemon と対話の試験セッションで実機検証する:

- 中継プロセス接続経由で未確認だった daemon → module 依頼 4 種: `agent.send`、`agent.wake`、`notice.append`、`request.override`
- tool `agy`: 新規会話戻り値の `tmpdir` が依頼元セッション `$TMPDIR` 配下に作成され agy の環境変数 `TMPDIR` になること、継続依頼では同一ディレクトリが使われ戻り値に `tmpdir` が出ないこと、起動が 8 秒を超過した場合に `running` が返り後続で結果が会話へ届くこと ([DR-0066](../decisions/DR-0066-agy-conversation-tool.md) §2・§6、[DR-0071](../decisions/DR-0071-module-pipe-connection.md) Q12)
- tool `send`: 配送が 8 秒を超過した場合に「届いたか確かめられなかった」が返ること (DR-0071 Q12)

## 環境

- Claude Code 2.1.337、macOS 26 (arm64)、Bun 1.4.4、ccmsg 0.481.0 (`main` の `d91a1c720130` を複製した jj workspace)
- 隔離 daemon: 一時ディレクトリ配下の `CCMSG_STATE_DIR` / `CCMSG_CONFIG_DIR` / `CCMSG_DATA_DIR` / `HOME`、`CCMSG_HTTP_BIND=127.0.0.1:18646` で `bun packages/daemon/src/index.ts --foreground` を起動。設定は以下の 2 項目のみ
  - `say_command`: 標準入力をファイルへ追記するダミースクリプト (無音)
  - `agy.command`: 偽 agy。起動ごとに PID・`TMPDIR`・引数を 1 行記録し、別ファイル指定秒数だけ待機した後に `packages/daemon/test/fake-agy.ts` を `exec` (`models` は即時実行)。`fake-agy` は `init` 後に依頼ごと `echo:<prompt>` を返し、`sleep:<ms>:` 接頭辞のプロンプトは指定 ms 待機
- 試験セッション `🤖ccmsg-verify-rest`: 実 config dir、cwd は `scripts/verify-cwd.ts acquire` の信頼済み空ディレクトリ。継承 `CLAUDE_CODE_*`・`HYOUI_SESSION_ID` を外し、daemon 同一の `CCMSG_*` と一時ディレクトリ配下 `TMPDIR` を付与して `hyoui run --detached --pty-stdin` 内で `claude --name "🤖ccmsg-verify-rest" --plugin-dir <workspace> --settings '{"enabledPlugins":{"ccmsg-v1@ccmsg-v1":false},"teammateMode":"in-process"}' --model sonnet --effort low --debug-file <一時ベース>` を起動。指示は `hyoui input` で投入
- 本セッションは中継プロセスのみで名乗った (`module fbe9e336-….mxd5cgfzz2tmemxv named pid=76998 pipe=77123 terminal named by pipe; live runs of the session: 1`)。`claude` (76998) の子 ccmsg は `sidecar pipe` (77123) のみで、state dir に `sidecars/` なし
- webui 相当の op は user role で `daemon.sock` へ接続する小スクリプトから送信

## 結果

### daemon → module 依頼 (各 1 回)

| 依頼 | 実行方法 | 期待 | 結果 |
|---|---|---|---|
| `request.override` (model 付与) | user role で `request_override` (`model: "haiku"`) | 中継プロセス経由で `applied`、次ターンが haiku で実行 | `{"ok":true,"delivery":"applied"}` (3ms)。`daemon.log`: `request-override -> fbe9e336-…: {"model":"haiku","clear_once":["model"]} applied tries=[… fbe9e336-….mxd5cgfzz2tmemxv pipe applied]`。次応答の transcript `message.model` が `claude-haiku-5-5` |
| `request.override` (解除) | 同 op で `model: null` | `applied`、次ターンが起動時モデルへ復帰 | `{"clear_once":["model"]} applied tries=[… pipe applied]`。次応答 `message.model` が `claude-sonnet-5-5` |
| `notice.append` (main) | モデルに tool `agy` を呼ばせ応答待機 | 応答が会話に入り空 wake でターン起動 | `daemon.log`: `agy: fake-77987-… seq 1 SUCCESS to fbe9e336-…: delivered` / `peer-wake -> fbe9e336-….76998: written`。モデルが `agyid:fake-77987-… から: {"seq":1,…,"response":"echo:ping-1"}` を受信して報告。後続 seq 2・3 も同様 |
| `notice.append` (subagent) + `agent.wake` | バックグラウンド subagent に tool `agy` (`sleep:6000:sub-ping`) を呼ばせ、Bash `sleep 45` をバックグラウンド実行して待機 | subagent 会話に返答が入り wake でターン進行 | `daemon.log`: `agy_run: fbe9e336-… agent a5d542487a1b0206a … seq 1` / `agy: … seq 1 SUCCESS to fbe9e336-… agent a5d542487a1b0206a: delivered` (`not woken` なし)。subagent transcript に 10:50:53.911 `queued_command` (`prompt: "."`, `origin: {kind: coordinator, plugin: ccmsg-v1}`, wake) と 10:50:53.915 `plugin_note` (`agyid:fake-80067-… から: …"response":"echo:sleep:6000:sub-ping"`) が入り、subagent が次応答で読み取り |
| `agent.send` | モデルに tool `send` を自 sid + 上記 subagent ID 宛で実行 | 中継プロセス経由で `delivered`、subagent に到達 | `daemon.log`: `agent-send -> fbe9e336-… a5d542487a1b0206a: delivered tries=[… fbe9e336-….mxd5cgfzz2tmemxv pipe delivered]` (10:51:45.386)。subagent transcript に `queued_command` `ccmsg:fbe9e336-… から:\nagent-send-check` が Bash 終了直後 (10:52:28.570) に到達 |

### tool `agy` の `TMPDIR` と `running` (偽 agy)

| 検証項目 | 期待 | 結果 |
|---|---|---|
| 新規会話 (起動待ち 0 秒) の tool 結果 | `tmpdir` が付与されセッション `$TMPDIR` 配下にある | `{"agyid":"fake-77987-1796640516017","seq":1,"ahead":0,"tmpdir":"<セッション TMPDIR>/agy-8friNJ"}`、パーミッション `drwx------` |
| agy の環境変数 `TMPDIR` | tool 結果の `tmpdir` と一致 | 偽 agy 記録 `"TMPDIR":"<セッション TMPDIR>/agy-8friNJ"` (PID 77987)、`fake-agy` 記録も一致 |
| 継続依頼 (プロセス生存中) | 結果に `tmpdir` なし | `{"agyid":"fake-77987-1796640516017","seq":2,"ahead":0}` (同一 PID 77987 へ送信) |
| 継続依頼 (SIGINT 終了後) | 同一ディレクトリで再起動、結果に `tmpdir` なし | `pid 77987 exited 1` 後に `agy: started pid 78916`。偽 agy 記録 `"TMPDIR":"<セッション TMPDIR>/agy-8friNJ"`、引数 `--conversation fake-77987-1796640516017`、結果 `{"agyid":"fake-77987-1796640516017","seq":3,"ahead":0}` |
| 起動に 11 秒かかる新規会話 | 8 秒で `running` 返却、後続で受付通知と返答が会話へ到達 | tool 結果: `agy の起動がまだ終わっていない。受け付けたか (agyid・seq) は終わった時に ccmsg からこの会話に届く。同じ依頼を投げ直さない`。debug log: `tool.run settled in 8008.0ms` / `tool.call settled in 8017.6ms` (10 秒予算内)。11 秒後 (10:49:56.922) に `Message from @ccmsg-daemon: ccmsg の agy の run を受け付けた: {"agyid":"fake-79203-1796640596619","seq":1,"ahead":0,"tmpdir":"<セッション TMPDIR>/agy-IkkzCN"}` (`agy_run: told fbe9e336-…: delivered`)、続けて `echo:ping-4` が wake 付きで到達。偽 agy の `TMPDIR` も `agy-IkkzCN` |

### tool `send` の 8 秒超過 (1 回)

再現構成: daemon の peer 配送 (`PeerInjector.deliver`) は宛先 sid ごとに逐次実行され、1 回あたり `INJECT_WRITE_MS` (2 秒) で打ち切られる。読み取らない peer ソケットへ大きなメッセージを連続投入すると後続配送が遅延する。

- 偽宛先: fixture config dir に `sessions/<pid>.json` (`messagingSocketPath` + `peerProtocol: 1`) と `<pid>.<hex>.key` を配置し、peer ソケットを listen して読まない (`pauseOnConnect`) プロセスを起動。その子が `daemon.sock` へ `module_hello` (`takes_requests: true`) で名乗り、PID 照合を通過 (`module 99b769ce-….fakerun0001 named pid=82785 pipe=82790 … named by pipe`)
- 詰まらせる側: 別 sid で `hello` したスクリプトが偽宛先へ 200KB の `send_message` を 10 本連続送信
- 1 秒後、試験セッションのモデルに tool `send` で偽宛先へ短文送信を指示

| 検証項目 | 期待 | 結果 |
|---|---|---|
| 詰まらせる側の 10 本 | 先頭から 2 秒ごとに打ち切られ、8 秒超過分は `unconfirmed` で先行返答 | 2・4・6 秒に各 1 本 `outcome: "unconfirmed"` (書き込み打ち切り)、残り 7 本は 8.01 秒に一括 `unconfirmed` (tool 待機期限)。`daemon.log` に 2 秒間隔の `peer-inject … (send_message): unconfirmed` と `send_message from 4e659a54-…: ended after its answer: … unconfirmed` |
| 試験セッションの tool `send` | 8 秒で「届いたか確かめられなかった」返却 | tool 結果: `1 件の宛先のうち 0 件に届いた。届いた宛先には送り直さない。\n- session_id: 99b769ce-…: 届いたか確かめられなかった。送り直すと二重に届くかもしれないので、まず相手の返事を待つ`。debug log: `tool.call settled in 8004.4ms` |
| バックグラウンド継続配送の結末 | 配送継続し結果のみ `daemon.log` へ記録 (会話通知なし) | 10:55:14.017 `peer-inject …/13 -> 99b769ce-….82785 (send_message): delivered` / `send_message from fbe9e336-…: ended after its answer: 99b769ce-… delivered`。試験セッション会話への追加なし |

## 判明した事実

- `agent.send`・`agent.wake`・`notice.append`・`request.override` はいずれも中継プロセスのみで名乗った run へ正常配信され、応答も受理された (`tries` は `pipe`、sidecar プロセスおよび `sidecars/` なし)。`request.override` は次ターンモデルへ反映され、解除で復帰した
- 新規 agy 会話は依頼元セッション `$TMPDIR` 配下に `0700` の `agy-*` ディレクトリを作成して agy の `TMPDIR` とし、初回 tool 結果の `tmpdir` でのみ通知する。継続依頼はプロセス生存中ならそのまま、終了後なら同一ディレクトリで再起動し、`tmpdir` は返さない
- agy 起動が 8 秒を超過した場合、tool hook は 8 秒で `running` メッセージを返して 10 秒予算内に完了し、受付通知 (`tmpdir` 含む) と返答は後から会話へ届く
- tool `send` の配送が 8 秒を超過した場合、tool hook は 8 秒で「届いたか確かめられなかった」を返し、継続配送の結果は `daemon.log` のみに出力される

## 気づき (記録のみ)

- 8 秒タイムアウトで `unconfirmed` を返した宛先行には `sid` のみ含まれ、間に合った行の `name` / `cwd` が欠ける (`server.ts` の遅延返答分岐)
- 空 wake (`EMPTY_WAKE_TEXT`) はアイドル時には端末へ `❯ .` と表示され、応答中に到着した際 (11 秒起動検証の受付通知ターン中) は Claude Code が `Another Claude session sent a message:` 前置き付きで表示した。いずれも直後にモデルが `plugin_note` を読み取った

## 未確認事項

- `request.override` の run 再名乗り時の再送 (`resendSessionOverride`) および daemon 再起動後の module 報告からの復元 (`adopt`)
- `agent.wake` が届かなかったケース (subagent 終了後等) の挙動
- webui UI 操作からの `request.override` 実行 (op 自体は同一ものをスクリプト送信で確認)
- 本物の agy バイナリでの起動・`TMPDIR` 挙動 (本検証は偽 agy)
