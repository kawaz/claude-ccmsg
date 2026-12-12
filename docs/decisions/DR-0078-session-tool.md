# DR-0078: セッションを起動・続きから開く・再起動・停止する tool `session` (tool `launch` を置き換える)

- Status: Accepted (2026-12-11、kawaz 裁定) — ✅ 実装済み (protocol の op `session_tool`、daemon の各 op の実現、hooks module の tool `session` と説明、skill。実機の確認は未実施)
- Date: 2026-12-11

「Decision」の §1〜§3 は kawaz の裁定 (2026-12-11) を、§4 は統括の判断 (2026-12-11) を記載したもの。「今の仕組みへの載せ方」(§5〜§11) は、それらを今の hooks module と daemon の仕組みで実現するために起草者が設計したもので、その判断は「統括の確認が要る判断」に列挙する。

## Context

エージェントが自分のセッションを再起動する手段と、自分を閉じる手段が無い。

- 新しい版の hooks module や tool をすぐ試すには、セッションのプロセスを止めて同じ id で開き直す必要がある。webui の Status 画面の「再起動」([DR-0028](./DR-0028-session-kill.md) 「restart」) は人の操作で、エージェントからは使えない
- ライブの引き継ぎ (rules リポの reference `session-state/handoff`) では、旧のセッションは本文を送り答え切った後、ユーザに「このセッションは閉じて良いです」と知らせて止まる。プロセスの終了はユーザが行う
- tool `launch` ([DR-0018](./DR-0018-session-launcher.md) §3.7) は起動のみで、`continue` / `resume` / `fork_session` を claude のオプションの組み合わせで表す

### 載せ方の前提になる今の仕組み

- **起動**: daemon の `session_launch` (user / session の両 role) と `launch_tool` (session role、tool `launch` 用) は、config で固定した 1 つの起動コマンドに起動の入力 (`LaunchInputSchema`) を渡す (DR-0018 §3.4・§3.5)。`launch_tool` は `TOOL_REPLY_WAIT_MS` (8 秒) まで待ち、超えた起動は `running` を返して、終わった時に呼び出し元の会話へ notify で結果を送る (subagent からの呼び出しはその subagent 宛て、DR-0018 §3.7)。`resume` の起動では daemon が未指定の model / effort を今の値で補う (DR-0018 §3.2)。組み込みの起動コマンドは `continue` を `ccmsg launch-context` で対象を選んで `--resume` にし、effort が無ければ model ごとの既定を付ける ([launch-command](../design/launch-command.md))
- **停止**: `session_kill` (user role のみ) は `sessions/<pid>.json` を読み直して pid を引き、argv[0] が claude であることを確かめてから SIGTERM を 2 回送る。SIGKILL は `force` の時のみ (DR-0028)。sid から pid を探す config dir は、daemon が提供する config dir と、そのセッションが接続している config dir (`scopeDirsOf`)
- **再起動**: `session_restart` (user role のみ) は、拒否の理由をすべて止める前に確かめ、`session_kill` と同じ止め方で止め、消えたのを確かめてから同じ id を `resume` で起動する。model / effort は依頼に無ければ今の値、名前はプロセスの記録の `name`。起動コマンドへの依頼者 (`CCMSG_LAUNCH_REQUESTED_BY`) は `user` 固定 (DR-0028 「restart」)
- **permission**: hooks module の tool は `tool.call` で `next` を呼ばずに答えると permission の判定を通らず (DR-0039 §3)、`tool.run` で答えると判定を通った後にだけ答える ([DR-0066](./DR-0066-agy-conversation-tool.md) C15・C16。`agy` と `watch` ([DR-0077](./DR-0077-watch-tool.md) W1) がこの形)
- **入力の形**: Claude Code は最上位に `oneOf` / `anyOf` を持つ tool を除外するため、op で分かれる入力もモデルには 1 つの object で見せ、op ごとの検査は handler が行う (DR-0018 §3.7、`watch` の `readWatchCall`)

## 目的

エージェントが、別のセッションの起動と続きからの再開に加えて、自分または他のセッションの再起動と停止を、ユーザの許可の範囲で行えるようにする。

増やしたくないもの:

- **止め方・開き方の種類**: 止めるのは DR-0028 の止め方、開くのは DR-0018 の起動コマンドのみで、tool 用の別の手順を作らない (§5)
- **エージェントが判断を逃がす口**: 再起動で model / effort を変える (effort を上げて逃げる、model を変えてキャッシュを捨てる) 手段を持たせない (§1)

## Decision

### 1. スキーマ (kawaz 2026-12-11)

```ts
type SessionArgs =
  | { op: "launch"; cwd: string; model: string; effort?: string; name?: string; prompt: string }
  | { op: "continue"; cwd: string; prompt?: string }   // prompt の既定 "process resumed"
  | { op: "resume"; session_id: string; prompt?: string }      // 既定 "process resumed"
  | { op: "restart"; session_id: string; prompt?: string }     // 既定 "process resumed"
  | { op: "stop"; session_id: string };
```

- `launch`: 新しいセッションを起動する (tool `launch` の新規の起動)。今の tool `launch` の引数のうち、このスキーマに無いもの (`fork_session`、`continue` / `resume` と組む `model` / `effort` / `name`) は持たない
- `continue`: その cwd で最後に動いたセッションを続きから開く (`claude --continue` 相当)。対象が「その cwd の最後のセッション」で決まることを tool の説明に明記する
- `resume`: 止まっているセッションを sid で開く (`claude --resume <session_id>` 相当)
- `restart`: 動いているセッションを止めて同じ sid で開き直す。止め方は daemon の `session_restart` (DR-0028) と同じ。model / effort は変えない (kawaz: effort を上げて逃げる・model を変えてキャッシュを捨てる、をさせないため)
- `stop`: セッションを止める。止め方は daemon の `session_kill` と同じで、SIGKILL への切り替えは持たない
- `resume` / `restart` / `stop` の `session_id` は省略できない。自分を対象にする時も自分の id を書く (kawaz 2026-12-12)

### 2. tool `launch` は無くす

別名は作らない。skill と tool の説明から `launch` の記述を除く。

### 3. 自分を止めた時

自分のセッションを `restart` / `stop` すると tool の結果は返らない。`restart` は開き直した後の最初のプロンプトで伝わる。`stop` は呼んだ時点で終わるので、止める前に引き継ぎ等を済ませることを tool の説明に書く。

### 4. 統括の判断 (2026-12-11)

- **permission の判定に通す**: tool `session` は `watch` と同じく `tool.run` で答え、呼び出しを permission の判定に通す (他のセッションを止める・再起動する操作を含むため。auto mode では classifier が対象の sid を含む呼び出しの入力を見て判断する)
- **A. resume の開く場所**: `resume` に cwd は無いので、daemon が sid から決める。sid の transcript を config dir から探し (`resolveTranscript`)、その最初の cwd (`scanTranscriptCwd`) で開く。見つからなければ拒否する
- **B. 動いているセッションの resume**: 対象のプロセスが在る (`session_kill` と同じ確かめ方で claude のプロセスが見つかる) 時は拒否し、`restart` を案内する。同じ transcript を 2 つのプロセスで開かないため ([DR-0018](./DR-0018-session-launcher.md) §7 の「稼働中セッションへの `resume` / `continue`」のうち、tool の `resume` はここで閉じる)。エラーコードは新設せず `invalid_args` と文で答える
- **C. 自分を止めた時の遅れた結果**: 呼び出し元のセッション自身 (subagent からの呼び出しでも本体の sid) を `restart` / `stop` する呼び出しは、8 秒を超えて終わっても遅れた結果の通知を送らない (`restart` は最初のプロンプトで伝わり、`stop` は相手が居ない)。daemon.log には記録する。他のセッションが対象なら tool `launch` と同じく通知する
- **D. continue の対象**: `continue` の対象は起動コマンドが選ぶため、daemon は動いているかを確かめない。tool の説明に「その cwd で動いているセッション (自分を含む) があれば使わず、`resume` / `restart` で id を指定する」と書く
- **E. launch の effort**: スキーマのとおり省略可とし、`LaunchInputSchema` の「新規の起動では effort が必須」の検査を外す。effort の既定は起動コマンドが model ごとに決める (DR-0018 §2.1)。webui のフォームは今のまま effort を選ばせ、その検査はフォームの側に置く (`session-creator.ts` の `checkSessionCreatorForm`)
- **F. resume の名前**: daemon が transcript の最後の `custom-title` 行の名前を起動の `name` として渡す。`claude --resume` は名前を戻さず、webui の Session Search の「resume」も同じく今の名前を `name` に入れている (`session-creator.ts` の `ResumePrefill`)。名前が無ければ `name` を付けない
- **op の載せ方**: 新しい op `session_tool` (session role のみ) を足して `launch_tool` を削る。user role の `session_kill` / `session_restart` は user role のみのまま。DR-0028 の「session role のエージェントは互いに止めてはならない」は、tool の経路に限り permission の判定を条件に外す。`restart` の依頼者は呼び出し元の sid にする。subagent からの呼び出しも受ける。protocol の版は 2.44 (その後 tool の入力のフィールド sid を session_id に改名して 2.45)

## 今の仕組みへの載せ方

### 5. 全体の構成

```mermaid
flowchart LR
  M["モデル: mcp__ccmsg-v1__session"] -->|"permission の判定 (PreToolUse・ダイアログ・classifier)"| RUN["hooks module の tool.run"]
  RUN -->|"readSessionCall (op ごとの strict な検査、prompt の既定)"| PIPE["中継プロセス: op session_tool { call, agent_id? }"]
  PIPE --> D{"daemon (session role のみ)"}
  D -->|launch / continue| L["startLaunch (session_launch と同じ)"]
  D -->|resume| R["sessionResumeLaunch (動いていたら拒否、transcript の cwd と最後の名前) → startLaunch"]
  D -->|restart| RS["startRestart (session_restart と同じ、依頼者は呼び出し元)"]
  D -->|stop| K["stopSession (session_kill と同じ、force なし)"]
  L & R & RS & K --> W["withinToolWait (8 秒)"]
  W -->|"終わった"| DONE["{ outcome: done, result: { op, ... } }"]
  W -->|"超えた"| RUNNING["{ outcome: running }、終わった時に通知 (自分を止めた時は通知しない)"]
```

### 6. tool の入力と hooks module (`hooks/tools.ts`、`packages/protocol/src/session-tool.ts`)

- **モデルに見せる形**: `SessionFieldsSchema` (op の picklist と、全 op のフィールド `cwd` / `model` / `effort` / `name` / `prompt` / `session_id` の 1 つの object、`required: ["op"]`)。`model` は `launch` と同じくフィールド内の `anyOf` で簡易名 5 つと任意の文字列 (DR-0018 §3.7)。フィールドの説明は `session_id` の「対象のセッションの id」のみ
- **op ごとの検査**: `readSessionCall` が op ごとの strict な object で読み直し、op が受け取らないこの tool のフィールド (`resume` の `name`、`restart` の `model` 等) を名前を挙げて断る。`launch` は `LaunchInputSchema` で読む (`cwd`・`model`・`prompt` が必須)。`continue` / `resume` / `restart` の `prompt` が無ければ `SESSION_RESUMED_PROMPT` (`"process resumed"`) を入れる
- **engine の欄**: 入力は tool のフィールドだけを取り出す非 strict の object で読む (DR-0018 §3.7 の `launch` と同じ理由)。このため tool のフィールドでない名前 (今の `launch` の `fork_session` 等) は断られず捨てられる
- **答え方**: `tool.run` で答える (permission の判定を通った後)。結果は `done` なら `result` から `op` を除いた JSON、`running` なら op に応じた「まだ終わっていない。結果は終わった時に ccmsg からこの会話に届く」。拒否の文は `sessionErrorText` で、「断ったので何もしていない」、`restart` の `launch_command_unavailable` は「止めたが開き直していない」、`internal` は「確かめられなかった」と `peers` の案内に分ける
- **subagent**: 受ける。遅れた結果はその subagent 宛て (DR-0018 §3.7)。permission のダイアログは本体の画面に出る (DR-0066 C15)

### 7. op `session_tool` (`packages/protocol/src/request-sessions.ts`、`packages/daemon/src/server.ts`)

- request: `{ op: "session_tool", call: SessionCall, agent_id? }`。`SessionCall` は op で分かれる variant で、`launch` は `{ launch: LaunchInput }`、`continue` は `{ cwd, prompt }`、`resume` / `restart` は `{ session_id, prompt }`、`stop` は `{ session_id }` (prompt は module が既定を入れた後の値)
- response: `{ ok: true, outcome: "done", result }` または `{ ok: true, outcome: "running" }`。`result` は op で分かれる (`launch` / `continue` / `resume` は `session_launch` の応答の欄、`restart` は `session_restart` の応答の欄、`stop` は `{ terminated }`)
- session role 以外は `bad_request`。拒否は各 op の元の op と同じエラーコード
- `launch_tool` は削る。`ACTIVITY_OPS` (DR-0053 §3) と module の待ち (`PIPE_REPLY_WAIT_MS`、DR-0071 Q12) の `launch_tool` を `session_tool` に置き換える

### 8. 各 op の実現

- **launch**: `startLaunch` (依頼者は呼び出し元の sid)。`session_launch` と同じ手順 (DR-0018 §3.5)
- **continue**: `{ cwd, continue: true, prompt }` の起動。対象の選び方と `--resume` への置き換えは起動コマンド (DR-0018 §3.2、[launch-command](../design/launch-command.md))
- **resume**: `sessionResumeLaunch` (`packages/daemon/src/session-resume.ts`) が、(1) `findVerifiedProcess` で対象のプロセスを探し (config dir は `scopeDirsOf` と HOME の `.claude*`)、在れば拒否する、(2) `resolveTranscript` (HOME の `.claude*` も探す) で transcript を探し、無ければ `session_not_found`、(3) 最初の cwd を読み、無ければ `not_found`、(4) 最後の `custom-title` を読む (統括の判断 F)。`{ cwd, resume: sid, name?, prompt }` を `startLaunch` に渡し、model / effort は resume の補完 (DR-0018 §3.2) で今の値になる
- **restart**: `startRestart` は `session_restart` の op の中身 (終了中・同時実行の上限の検査、`restartSession`、`daemon.launches` への計上) を関数にしたもので、`session_restart` の op もこれを呼ぶ。依頼者 (`CCMSG_LAUNCH_REQUESTED_BY`) を引数にし、tool からは呼び出し元の sid、webui からは `user`。依頼に model / effort を入れないので、今の値で開き直す (DR-0028 手順 3)
- **stop**: `stopSession` は `session_kill` の op の中身 (sid から pid、argv[0] の確かめ、SIGTERM 2 回、消えたら登録を外して peers を配る) を関数にしたもので、`session_kill` の op もこれを呼ぶ。tool からは `force: false` のみ。プロセスが見つからなければ `not_found`
- 対象を探す config dir は `session_kill` と同じ (daemon が提供する config dir と、そのセッションが接続している config dir)。daemon が届かないセッションは止められない

### 9. 自分を止めた時 (§3、統括の判断 C)

- `stop` で自分を止めると、プロセスと中継プロセスが終わり、daemon の答えはどこにも届かない。8 秒を超えた場合は通知を送らず、daemon.log に `session_tool: stop of the asking session <sid> ended (...): not told` を記録する
- `restart` で自分を止めると、daemon は止まったのを確かめた後に同じ id を起動する。開き直したセッションは最初のプロンプト (`prompt`、既定 `process resumed`) で読む。止められずに `restart_timeout` になった場合はプロセスが残っているので、tool の結果としてその文が返る
- §3 の「tool の結果は返らない」は、daemon の `restart` / `stop` の確定の結果 (止めた、開き直した) が返らないことを指す。止める前に、次の項の tool の結果が返ることがある
- 自分を止める手順では、daemon の返事より先に中継プロセスの接続が切れ、プロセスが終わる前に tool の結果が会話に入る (実機 2026-12-11、`restart` で観測)。通常の手順では daemon は止める間に接続を閉じないので、切れるのはセッションの側の終了処理による。ただし daemon の再起動、daemon の側の接続の切断、中継プロセスの異常終了、`$.process.read` の失敗でも同じく切れ、その時はセッションは止まっていない。module はこれらを見分けられない
- 自分を対象にした `restart` / `stop` で、送った依頼の返事の前に接続が切れた (`unanswered` の `cause` が `pipe_ended`) 時、module は「返事の前に daemon との接続が切れた。止める手順によるものならこのプロセスは間もなく終わる (`restart` なら開き直した後の最初のプロンプトで伝わる) ので、ここで turn を終える。終わらずに次の turn が来たら止まっていないので `peers` で確かめる」旨を返す (`sessionStoppingSelfText`)。止まった時には何もさせず、止まらなかった時だけ次の turn で確かめさせる。結果を返さずに待ち続ける形にしないのは、止まらなかった時にセッションが待ち続けないため。返事が待ちの上限 (`PIPE_REPLY_WAIT_MS`) までに来ない時と、依頼を送り切れなかった時は、他のセッションが対象の時と同じく確かめられなかった旨と `peers` の案内を返す
- 上の接続が切れた分岐を通った時、呼び出しの tool_use は上の文を結果として transcript に残る。daemon の返事が届かないまま結果を返さずにプロセスが終わった時は、結果の無いまま残る。resume の後にその tool_use を Claude Code がどう扱うかは確かめていない (「実機の確認の手順」の 4)

### 10. permission (統括の判断)

- `tool.run` で答えるため、default の permission mode では呼び出しのたびに確認のダイアログが出る。auto mode では classifier が呼び出しの入力 (op・sid・cwd・prompt) を見て判断する。settings の `permissions.allow` に `mcp__ccmsg-v1__session` を完全一致で入れると判定無しで通る (DR-0066 C16)
- DR-0028 は session role から `session_kill` / `session_restart` を断ることでエージェントが互いを止めないようにしている。tool `session` の経路では、この断りを permission の判定に置き換える。user role の op の契約は変えない

### 11. protocol と bundle

- protocol の版を 2.44 に上げる (op の追加と削除、DR-0002 §4 の minor)
- tool の入力のフィールド `sid` を `session_id` に改名する (kawaz 2026-12-11。tool `send` の宛先・`peers` の結果・`watch` の `status` に揃える)。旧名は受けず、`sid` はその op に無いフィールドとして断る。protocol の版を 2.45 に上げる
- `packages/protocol/src/session-tool.ts` は hooks module が bundle するため、valibot と依存の無い protocol のファイル (`launch.ts`・`parse.ts`) のみを import する。`packages/protocol/package.json` の `exports` と `tsconfig.json` の `paths` に `./session-tool` を足す
- `LaunchToolResponseSchema` と daemon の `launchOutcomeNotice` は削り、遅れた結果の文は `sessionOutcomeNotice` (「ccmsg の session の `<op>` (`cwd: …` / `session_id: …`) が終わった: …」) にする

## 統括の確認が要る判断

起草者が載せ方で決めた判断。状態の列に、確定・確認待ちを書く。

| # | 判断 (推し) | 根拠 | 状態 |
|---|---|---|---|
| S1 | 新しい op `session_tool` を足し `launch_tool` を削る。user role の op は変えない | user role の `session_kill` / `session_restart` は 8 秒の待ちと遅れた結果の通知を持たず、session role に開くと webui の契約 (DR-0028) を変える | 確定 (統括 2026-12-11) |
| S2 | `restart` / `stop` の中身を `startRestart` / `stopSession` に括り出し、user role の op と tool で共用する | 「既存の止め方・開き方を作り直さない」。依頼者を引数にするだけで手順は同じ | 確認待ち |
| S3 | tool の入力は非 strict に読み、tool のフィールドでない名前は捨てる | engine が足す欄を名前で除外しない (DR-0018 §3.7、`watch` と同じ)。この tool のフィールドのうち op が受け取らないものは断る | 確認待ち |
| S4 | `resume` の名前は transcript を末尾まで読み、最後の `custom-title` を取る (`custom-title` を含む行だけ parse する) | 止まった時の名前で開くため。Session Search は先頭の窓で最初の名前を取るが、resume の頻度なら全体を読む費用は小さい | 確認待ち |
| S5 | `resume` の動いているかの確かめは、`scopeDirsOf` に加えて HOME の `.claude*` の `sessions/` も探す | 止まっているセッションは接続していないので `scopeDirsOf` に入らないことがある。動いていて daemon が提供していない config dir のセッションも拒否するため | 確認待ち |
| S6 | 遅れた結果の通知の文を「ccmsg の session の `<op>` (`<対象>`) が終わった: …」にする (tool `launch` の「ccmsg の launch (cwd: …) が終わった」を置き換える) | op ごとに対象が cwd か sid かが違う | 確認待ち |

## Alternatives Considered

| 案 | 不採用の理由 |
|---|---|
| tool `launch` に `stop` / `restart` を足す | 「起動」の tool に止める操作が入り、名前が用途を表さない。op で分ける 1 つの tool にする (kawaz 2026-12-11) |
| `restart` に `model` / `effort` を持たせる | エージェントが再起動で effort を上げて逃げる、model を変えてキャッシュを捨てる経路になる (kawaz 2026-12-11)。変えたい時は人が webui の再起動のフォームで選ぶ |
| `launch` の別名を残す | 2 つの名前の tool を説明と skill で維持することになる。別名は作らない (kawaz 2026-12-11) |
| `session_kill` / `session_restart` を session role にも開く | 8 秒の待ちと遅れた結果の通知を持たないので、tool の hook の 10 秒の予算を超えうる (restart は止める猶予と起動コマンドの待ちで最長 50 秒超)。webui の契約 (DR-0028 の user role のみ) も変わる |
| `resume` に `cwd` を持たせる (今の tool `launch` と同じ) | 裁定のスキーマに無い。sid から transcript の場所が決まるので、呼び出し元が cwd を書き違える余地を残さない |
| `resume` で動いているセッションも開く (今の tool `launch` と同じく説明で注意するのみ) | 同じ transcript を 2 つのプロセスが書く。動いているセッションには `restart` がある (統括の判断 B) |
| tool `session` を `tool.call` で答え、permission を通さない (今の tool `launch` と同じ) | 他のセッションを止める・再起動する操作が、ユーザの承認も classifier の判断も無く実行できる (統括の判断) |

## Consequences

- エージェントは、ユーザの承認 (または auto mode の classifier の判断) の下で、他のセッションを止める・再起動することができる。auto mode の classifier は sid がどのセッションか (自分の worker か、ユーザが作業中のセッションか) を入力だけでは見分けられず、会話の文脈で判断する
- tool `launch` を使っていた手順書 (rules リポの reference `session-state/handoff` 等) は `session` の `op: "launch"` に書き換える必要がある (統括が書き換え済み)
- 今の tool `launch` で使われていた `resume` の `name` / `model` / `effort` と `fork_session` は使えなくなる。`resume` の名前と model / effort は daemon が transcript から補うので、明示する必要は無い。fork はエージェントからは行えず、webui の Status 画面の「fork」のみになる
- `launch` で `prompt` が必須になる (今の tool `launch` は省略可)。`continue` は prompt が無ければ `process resumed` で始まる (今の tool `launch` は prompt なしで起動していた)
- `LaunchInputSchema` が新規の起動で effort を求めなくなったため、`session_launch` を直接使うクライアント (webui 以外) は effort を省略でき、その場合は起動コマンドの既定になる
- 自分を `restart` する呼び出しは turn の途中で行われるため、DR-0028 の「turn 実行中など停止に 3s 超かかる場合に `restart_timeout` になるか」(未検証) にそのまま当たる

## 実機の確認の手順

未実施 (指示により `claude` を起動していない)。モデルの応答が要るため、kawaz の許可を取ってから行う。

1. 準備: 作業コピーの plugin を `--plugin-dir` で読み、認証情報を抜いた隔離の config dir と隔離の `CCMSG_STATE_DIR` で daemon を起こし (`ccmsg daemon start`)、試験用のセッションを `--name "🤖ccmsg-verify-session"` で起動する。daemon の config には `session_launcher` (組み込みの起動コマンド、`root_dirs` に作業用の一時ディレクトリ) を置く。default の permission mode で始める。観測は daemon.log、module の debug log (`--debug`)、transcript の行、`ps -axo pid,command | grep claude`
2. permission: `{ "op": "launch", "cwd": "<一時ディレクトリ>", "model": "haiku", "prompt": "準備して待て" }` を呼ばせ、確認のダイアログが出ること、No で何も起動せず、Yes で `session_id` が返って `peers` に新しいセッションが載ることを確かめる。effort を省略したので、起動したセッションが haiku の既定 (`low`) で動くことを Status 画面で確かめる
3. 他のセッションの restart / stop / resume: 2 で起動したセッションを `restart` させ、同じ id で開き直って最初のプロンプトが `process resumed` であること、model / effort が変わらないことを確かめる。`stop` させて `{"terminated":true}` が返り、プロセスが消えることを確かめる。止まった後に `resume` させ、同じ cwd と同じ名前で開き直ることを確かめる。動いている間の `resume` が `restart` の案内で断られることを確かめる
4. 自分の restart: 試験用のセッションに自分の sid で `restart` させる。止める手順で daemon の返事より先に中継プロセスの接続が切れ、プロセスが終わる前に tool の結果が会話に入る (2026-12-11 に実機で観測)。その結果が「返事の前に daemon との接続が切れたので、ここで turn を終える。終わらずに次の turn が来たら `peers` で確かめる」旨の文 (`sessionStoppingSelfText`) であること、モデルがその turn で `peers` や `restart` の呼び直しをせずに turn を終えること、プロセスが終わり、同じ id で開き直ったセッションの最初のプロンプトが `process resumed` であること、`restart` の tool_use とその結果が resume の後の transcript でどう見えるかを記録する。turn の途中の停止が 3 秒の猶予に収まるか (`restart_timeout` にならないか) を daemon.log の `session_restart:` 行で確かめる
5. 自分の stop: 試験用のセッションに自分の sid で `stop` させ、結果が返らないか、返るなら「返事の前に daemon との接続が切れたので、ここで turn を終える」旨の文 (`sessionStoppingSelfText`) で、モデルがその turn で `peers` を呼ばずに turn を終えること、プロセスが終わり、daemon.log に通知を送らなかった旨 (8 秒を超えた場合) または何も無いことを確かめる
6. auto mode: 試験用のセッションを auto mode にし、ユーザの依頼に無い他のセッションの `stop` を classifier が止めるか、依頼された `restart` を通すかを観測する
7. subagent: subagent に `launch` を呼ばせ、ダイアログが本体の画面に出ること、遅れた結果 (起動コマンドに 9 秒以上かかるものに差し替えて) が subagent に届くことを確かめる

## 関連

- [DR-0018](./DR-0018-session-launcher.md) — 起動コマンドと `session_launch`、tool `launch` (§3.7) の 8 秒の待ちと遅れた結果の通知
- [DR-0028](./DR-0028-session-kill.md) — `session_kill` / `session_restart` の止め方と開き直し方
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) — typed tool の登録と答え方
- [DR-0066](./DR-0066-agy-conversation-tool.md) — `tool.run` で答えて permission の判定に通す形 (C15・C16)
- [DR-0071](./DR-0071-module-pipe-connection.md) — module の中継プロセスと op の待ち (Q12)
- [DR-0077](./DR-0077-watch-tool.md) — op で分かれる入力を 1 つの object で見せる形と `tool.run` (W1)
