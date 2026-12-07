# DR-0071 段 4 の残りの依頼と、tool `agy` の TMPDIR・`running`、tool `send` の 8 秒の実機確認 — Claude Code 2.1.337

## 目的

段 4 の findings ([2026-12-07-pipe-stage4](./2026-12-07-pipe-stage4.md)) と段 3 の findings で単体テストだけだったものを、隔離した daemon と対話の試験用セッションで確かめる。

- daemon からの依頼のうち中継プロセスの接続で実機確認していない 4 つ: `agent.send`、`agent.wake`、`notice.append`、`request.override`
- tool `agy`: 新しい会話の結果の `tmpdir` が、頼んだセッションの `$TMPDIR` の下にあり、agy の環境変数 `TMPDIR` になること。続きの依頼で同じディレクトリが使われ、結果に `tmpdir` が出ないこと。起動が 8 秒を超えた時に `running` が返り、後で結果が会話に届くこと ([DR-0066](../decisions/DR-0066-agy-conversation-tool.md) §2・§6、[DR-0071](../decisions/DR-0071-module-pipe-connection.md) Q12)
- tool `send`: 配送が 8 秒を超えた時に「届いたか確かめられなかった」が返ること (DR-0071 Q12)

## 環境

- Claude Code 2.1.337、macOS 26 (arm64)、Bun 1.4.4、ccmsg 0.481.0 (main の `d91a1c720130` を写した jj workspace)
- 隔離 daemon: 一時ベースの `CCMSG_STATE_DIR` / `CCMSG_CONFIG_DIR` / `CCMSG_DATA_DIR` と `HOME`、`CCMSG_HTTP_BIND=127.0.0.1:18646`、workspace から `bun packages/daemon/src/index.ts --foreground`。config は次の 2 つだけ
  - `say_command`: 標準入力を file に足すだけの script (音を出さない)
  - `agy.command`: 偽の agy。起動のたびに自分の pid・`TMPDIR`・引数を 1 行記録し、別 file に書いた秒数だけ待ってから daemon の単体テストの `packages/daemon/test/fake-agy.ts` に `exec` する (`models` は待たずに渡す)。fake-agy は `init` の後、依頼ごとに `echo:<prompt>` を返し、`sleep:<ms>:` で始まる prompt はその間待つ
- 試験用セッション `🤖ccmsg-verify-rest`: 実 config dir (model の応答が要るため)、cwd は `scripts/verify-cwd.ts acquire` の信頼済みの空ディレクトリ、継承の `CLAUDE_CODE_*` と `HYOUI_SESSION_ID` を外し、daemon と同じ `CCMSG_*` と、一時ベースの下の `TMPDIR` を渡して、`hyoui run --detached --pty-stdin` の中で `claude --name "🤖ccmsg-verify-rest" --plugin-dir <workspace> --settings '{"enabledPlugins":{"ccmsg-v1@ccmsg-v1":false},"teammateMode":"in-process"}' --model sonnet --effort low --debug-file <一時ベース>`。指示は `hyoui input` で打った
- このセッションは中継プロセスだけで名乗った (`module fbe9e336-….mxd5cgfzz2tmemxv named pid=76998 pipe=77123 terminal named by pipe; live runs of the session: 1`)。claude (76998) の子の ccmsg は `sidecar pipe` (77123) だけで、state dir に `sidecars/` は無かった。以下の依頼はどれもこの接続に書かれている
- webui の op は、user role で `daemon.sock` に繋ぐ小さな script から送った (webui と同じ op)

## 結果

### daemon からの依頼 (各 1 回)

| 依頼 | 起こし方 | 期待 | 結果 |
|---|---|---|---|
| `request.override` (model を付ける) | user role の `request_override` (`model: "haiku"`) | 中継プロセスで届いて applied、次の turn が haiku で動く | 返事 `{"ok":true,"delivery":"applied"}` (3 ms)。daemon.log `request-override -> fbe9e336-…: {"model":"haiku","clear_once":["model"]} applied tries=[… fbe9e336-….mxd5cgfzz2tmemxv pipe applied]`。sonnet で起動したセッションの次の応答の transcript の `message.model` が `claude-haiku-5-5` |
| `request.override` (外す) | 同じ op で `model: null` | applied、次の turn が起動時の model に戻る | `{"clear_once":["model"]} applied tries=[… pipe applied]`。次の応答の `message.model` が `claude-sonnet-5-5` |
| `notice.append` (main) | 試験用セッションの model に tool `agy` を呼ばせ、agy の返事を待つ | 返事が会話に入り、空の wake で turn が始まる | daemon.log `agy: fake-77987-… seq 1 SUCCESS to fbe9e336-…: delivered` と `peer-wake -> fbe9e336-….76998: written`。model は `agyid:fake-77987-… から: {"seq":1,…,"response":"echo:ping-1"}` を受けて表示した。続きの seq 2・3 も同じ |
| `notice.append` (subagent) と `agent.wake` | background の subagent に tool `agy` (`sleep:6000:sub-ping`) を呼ばせ、Bash の `sleep 45` を background で走らせて待たせる | subagent の会話に返事が入り、wake で subagent の turn が進む | daemon.log `agy_run: fbe9e336-… agent a5d542487a1b0206a … seq 1` と `agy: … seq 1 SUCCESS to fbe9e336-… agent a5d542487a1b0206a: delivered`。wake が届かなかった時の行 (`not woken`) は無い。subagent の transcript に、10:50:53.911 の `queued_command` (`prompt: "."`、`origin: {kind: coordinator, plugin: ccmsg-v1}`、wake) と 10:50:53.915 の `plugin_note` (`agyid:fake-80067-… から: …"response":"echo:sleep:6000:sub-ping"`) が入り、subagent は次の応答で返事を読んだ |
| `agent.send` | 試験用セッションの model に tool `send` を、自分の session id と上の subagent の agent id で呼ばせる | 中継プロセスで届いて delivered、subagent に文が入る | daemon.log `agent-send -> fbe9e336-… a5d542487a1b0206a: delivered tries=[… fbe9e336-….mxd5cgfzz2tmemxv pipe delivered]` (10:51:45.386)。subagent の transcript に `queued_command` `ccmsg:fbe9e336-… から:\nagent-send-check` が入った。入った時刻は 10:52:28.570 で、subagent が走らせていた Bash が終わった直後 (Claude Code は tool の途中に来た文を tool の後に渡す) |

### tool `agy` の TMPDIR と `running` (偽の agy)

| 確かめたこと | 期待 | 結果 |
|---|---|---|
| 新しい会話 (起動の待ち 0 秒) の tool の結果 | `tmpdir` が付き、セッションの `$TMPDIR` の下 | `{"agyid":"fake-77987-1796640516017","seq":1,"ahead":0,"tmpdir":"<セッションの TMPDIR>/agy-8friNJ"}`。ディレクトリは `drwx------` |
| agy の環境変数 `TMPDIR` | tool の結果の `tmpdir` と同じ | 偽の agy の記録 `"TMPDIR":"<セッションの TMPDIR>/agy-8friNJ"` (pid 77987)。fake-agy 自身の記録も同じ |
| 続きの依頼 (process が生きている) | 結果に `tmpdir` が無い | `{"agyid":"fake-77987-1796640516017","seq":2,"ahead":0}`。同じ process (77987) に書かれた |
| 続きの依頼 (process を SIGINT で終わらせた後) | 同じディレクトリで起動し直し、結果に `tmpdir` が無い | daemon.log `pid 77987 exited 1` の後 `agy: started pid 78916`。偽の agy の記録 `"TMPDIR":"<セッションの TMPDIR>/agy-8friNJ"`、引数に `--conversation fake-77987-1796640516017`。結果は `{"agyid":"fake-77987-1796640516017","seq":3,"ahead":0}` |
| 起動に 11 秒かかる新しい会話 | 8 秒で `running`、後で受け付けた知らせと返事が会話に届く | tool の結果は `agy の起動がまだ終わっていない。受け付けたか (agyid・seq) は終わった時に ccmsg からこの会話に届く。同じ依頼を投げ直さない`。debug log の `tool.run settled in 8008.0ms` と `tool.call settled in 8017.6ms` (hook の 10 秒の内)。起動の 11 秒後 (10:49:56.922) に `Message from @ccmsg-daemon: ccmsg の agy の run を受け付けた: {"agyid":"fake-79203-1796640596619","seq":1,"ahead":0,"tmpdir":"<セッションの TMPDIR>/agy-IkkzCN"}` が届き (`agy_run: told fbe9e336-…: delivered`)、続けて返事 `echo:ping-4` が wake とともに入った。偽の agy の `TMPDIR` も `agy-IkkzCN` |

### tool `send` の配送が 8 秒を超えた時 (1 回)

再現の作り方: daemon の peer の配送 (`PeerInjector.deliver`) は宛先の session id ごとに 1 つずつ進み、1 回の書き込みは `INJECT_WRITE_MS` (2 秒) で打ち切られる。読まない peer socket に大きな文を続けて送ると、後ろの配送が前の分だけ待つ。

- 偽の宛先: 一時ベースの fixture の config dir に、自分の `sessions/<pid>.json` (`messagingSocketPath` と `peerProtocol: 1`) と `<pid>.<hex>.key` を書き、peer socket を listen して読まない (`pauseOnConnect`) process。その子が `daemon.sock` に `module_hello` (`takes_requests: true`) で run を名乗る (中継プロセスと同じ親子の形で、daemon の pid の照合を通った: `module 99b769ce-….fakerun0001 named pid=82785 pipe=82790 … named by pipe`)
- 詰まらせる側: 別の session id で `hello` した script が、偽の宛先に 200 KB の `send_message` を 10 本続けて送る
- その 1 秒後に、試験用セッションの model に tool `send` で偽の宛先へ短い文を送らせた

| 確かめたこと | 期待 | 結果 |
|---|---|---|
| 詰まらせる側の 10 本 | 前から順に 2 秒ずつ書き込みが打ち切られ、8 秒を超えたものは `unconfirmed` で先に答えられる | 2・4・6 秒に 1 本ずつ `outcome: "unconfirmed"` (書き込みの打ち切り)、残る 7 本は 8.01 秒にまとめて `unconfirmed` (tool の待ちの期限)。daemon.log に 2 秒おきの `peer-inject … (send_message): unconfirmed` と `send_message from 4e659a54-…: ended after its answer: … unconfirmed` |
| 試験用セッションの tool `send` | 8 秒で「届いたか確かめられなかった」 | tool の結果 `1 件の宛先のうち 0 件に届いた。届いた宛先には送り直さない。\n- session_id: 99b769ce-…: 届いたか確かめられなかった。送り直すと二重に届くかもしれないので、まず相手の返事を待つ`。debug log の `tool.call settled in 8004.4ms` |
| その配送のその後 | 続けられ、終わった結果が daemon.log に出て、会話には知らせない | 10:55:14.017 `peer-inject …/13 -> 99b769ce-….82785 (send_message): delivered` と `send_message from fbe9e336-…: ended after its answer: 99b769ce-… delivered`。試験用セッションの会話には何も入らなかった |

## 分かったこと

- `agent.send`、`agent.wake`、`notice.append`、`request.override` は、中継プロセスだけで名乗った run に、その接続で届き、返事も受理された (`tries` の `pipe`、サイドカーの process と `sidecars/` は無し)。`request.override` は次の turn の model に効き、外すと戻った
- 新しい agy の会話は、頼んだセッションの `$TMPDIR` の下に `agy-` で始まる 0700 のディレクトリを持ち、それが agy の `TMPDIR` になり、tool の結果の `tmpdir` で 1 度だけ伝わる。続きの依頼は、process が生きていればそのまま、終わっていれば記録の同じディレクトリで起動し直し、結果に `tmpdir` は出ない
- agy の起動が 8 秒を超えると、tool の hook は 8 秒で `running` の文を返し、受け付けた知らせ (`tmpdir` を含む) と返事は後で会話に届いた
- tool `send` の配送が 8 秒を超えると、tool の hook は 8 秒で「届いたか確かめられなかった」を返し、配送は続いて結果は daemon.log だけに出た

## 気づいたこと (判断はしていない)

- 8 秒の待ちで `unconfirmed` と答えた宛先の行は `sid` だけで、間に合った行が持つ `name` と `cwd` が無い (`server.ts` の `send_message` の遅れた場合の返事)。tool の文は session_id だけの行になる
- 空の wake (`EMPTY_WAKE_TEXT`) は、セッションが待っている時には端末に `❯ .` と出た。応答中に届いた時 (起動 11 秒の試験で、受け付けた知らせへの turn の最中) は、Claude Code が `Another Claude session sent a message:` の前置きを付けて出した。どちらも model は直後に返事の `plugin_note` を読んだ

## 未確認

- `request.override` の、run の名乗り直しの時の渡し直し (`resendSessionOverride`) と、daemon の再起動の後の module の報告からの取り戻し (`adopt`)。この試験では daemon を立て直していない
- `agent.wake` が届かなかった場合 (subagent が終わった後など) の扱い。今回の wake は届いた側だけ
- `request.override` を webui の画面の操作から起こすこと (op は webui と同じものを script から送った)
- 偽の agy での確認で、本物の agy の起動・`TMPDIR` の使い方は見ていない
