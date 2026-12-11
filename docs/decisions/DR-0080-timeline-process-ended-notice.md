# DR-0080: セッションのプロセスが止まったら、TL の一番下に赤で「プロセスは停止済み」と出す

- Status: Accepted (2026-12-11、kawaz 指示) — ✅ 実装済み (daemon: `server.ts` の `AgentsRound` / `agentsRoundOf` / `processEndedOf` / `takeAgentsRound` と `Daemon.agentsRound`、`session-status.ts` の `processEnded` の取得元・`transcriptConfigDir`・`refreshProcessEnded`。protocol: `session-status.ts` の `SessionStatusSnapshotSchema.process_ended`。webui: `timeline/bubbles.tsx` の `ProcessEndedNotice`、`Timeline` の末尾の並びと `endShape`、app.css の `.tl-process-ended-notice` / `.tl-process-ended-notice-label`)
- Date: 2026-12-11

## Context

kawaz の指示 (2026-12-11):

> sessionが停止中であることがTLを開きっぱなしだと分からない。sessionの停止をwebuiに通知して、停止中のセッションではtlの一番下に赤でプロセスは停止済みと表示しておいて。

webui がセッションの生き死にを知る材料は 2 つあったが、どちらも「止まった」とは言わない。

- `peers` (op と `ev:"peers"`): daemon は agents poll の回で、登録簿に載っていたセッションが消えると registry から外す ([DR-0034](./DR-0034-peer-socket-injection.md) §5 の忘却)。セッションは一覧から消えるだけで、止まったとは書かれない。`hello` だけで登録されたセッションも同じく消える
- `agents` (op と `ev:"agents"`): 生きているプロセスの行だけを持つ。行が無いことは、プロセスが終わったことのほかに、agents poll が off、その config dir を丸ごと読めなかった回 (その dir の行は出ない)、daemon がまだ一度も読んでいない、のいずれでも起きる

そのため webui の側では、止まったセッションと、daemon が分からないセッションを見分けられない。開いたままの TL は、止まったセッションでも何も変わらない。

## 目的

TL を見ている人が、セッションの Claude Code のプロセスが止まっていることに、読み込み直さずに気付けるようにする。daemon を起動し直した後に開いた、止まったままのセッションの TL でも気付けるようにする。

増やしたくないもの:

- 生き死にの材料の二重化 (agents poll の回の読み取り結果だけを使う)
- 止まっているか分からないセッションへの誤った「停止」の表示
- 新しい op と新しい push の種類
- TL を開いていないセッションの分まで webui へ送る量

## Decision

### 1. 停止の判定と知らせ方 (daemon)

- **判定に使う回**: agents poll ([DR-0034](./DR-0034-peer-socket-injection.md) §5) の回のうち、daemon が受け持つ全ての config dir (`servedDirs`) を丸ごと読めた回だけを使う (`agentsRoundOf`)。どれか 1 つでも読めなかった回の後は「分からない」として、どのセッションも停止としない (`takeAgentsRound` が判定の材料を空にする)。停止を表示している購読へは、停止の解除を push する。同じ session id のプロセスが、読めなかった dir に記録されているかもしれないため (停止の表示の後に同じ id のプロセスが起動していても、読めない間は分からない)
- **判定**: 次をすべて満たす時に「停止」とする (`processEndedOf`)
  - その回の受け持ちの dir に、セッションの transcript がある config dir が入っている。transcript がある config dir は、transcript の realpath の `<config dir>/projects/<project>/<sid>.jsonl` の `<config dir>` とする (`transcriptConfigDir`)。`projects/` が別の dir への symlink なら、その先の dir になる。受け持ちの外なら判定しない
  - その回の一覧に、その session id のプロセスが 1 つも無い (全ての config dir の分を見る)
  - そのセッションの hooks module の run が、その回の時点で生きていない (`liveOf`。run のプロセスが動いている)。その回の後に run が名乗った時も、次の回まで生きているものとして扱う。transcript と別の、受け持ちの外の `CLAUDE_CONFIG_DIR` で動いているプロセスを、生きている run が示すため
- 同じ session id のプロセスが複数ある間は、1 つでも一覧にあれば停止としない
- 一覧に同じ session id のプロセスがまた現れたら (restart・resume で同じ id のまま開き直された時) 停止でなくなる
- daemon がそのセッションのプロセスを過去に見たかは問わない。daemon を起動し直した後も、最初にその dir を丸ごと読めた回の後に停止となる
- 停止としない (分からないので出さない) もの:
  - まだ 1 度も回が済んでいない間、agents poll が off の daemon
  - 最新の回がその config dir を丸ごと読めなかった時、その config dir を受け持っていない時 (受け持ちは `servedDirs`。`hello` で名乗ったセッションのためだけに読む dir は、他のセッションの行を持たないので数えない)
  - transcript が config dir の `projects/` の下に無いセッション
- 中継プロセス・hooks module の接続が切れたこと (module の読み込み直しを含む) は停止の材料にならない。切れた run も次の回までは生きているものとして扱い、次の回にプロセスの記録も生きている run も無ければ停止とする。生きている run は停止でない材料として使う (逆向き)
- **知らせ方**: TL を開いているセッションに限って知らせるため、webui が TL (と Files / Status) を見ている間購読している `session_status` に載せる。`SessionStatusSnapshot` に `process_ended: true` を足し、停止の間だけ載せる。購読の最初の答えにも載るので、開いた時に既に止まっていれば出る
- **push の契機**: agents poll の回ごとに (`takeAgentsRound`) と、hooks module の run が名乗った時に、購読されている各セッションの判定を前回の snapshot と比べ、変わったものだけ snapshot を push する (`refreshProcessEnded`。`input_readiness` の `refreshInputReadiness` と同じ形)。購読ごとに transcript のパスを覚えておき、回ごとにその realpath から config dir を求め直してから判定する (`transcriptConfigDir`。購読の後に `projects/` の symlink が付け替わっても、開いたままの TL と読み直した snapshot が食い違わない)。求め直すのは購読しているセッション (TL 等を開いているセッション) の数までで、transcript の中身は読み直さない
- **購読の最初の答えとの前後**: 答えの判定の後、答えを書くまでの間に回が来た時は、答えを書いた後に push する (`subscribeSessionStatus` が答えの判定と今の判定を比べる)。push は transcript を読んでから書くので答えより後になる。同じセッションを複数の接続が購読していれば、各接続に 1 度ずつ push する。push が届く前に購読を解いた接続には書かない
- **protocol の版**: webui だけが読む変更であり、hooks module の bundle は変わらないので `PROTOCOL_VERSION` は上げない (`protocol-version.ts` の規則)

### 2. TL の表示 (webui)

- **表示条件**: セッション本体の TL で、そのセッションの `session_status` に `process_ended` がある間だけ表示し、無くなれば消す。transcript に行が 1 つも無い時も、`(空の transcript)` の下に出す
- subagent / teammate の TL (locator に `agent` あり) と、Files / Status / Terminal タブには出さない ([DR-0059](./DR-0059-timeline-waiting-notice.md) §1 と同じ)
- **置き場所**: [DR-0054](./DR-0054-timeline-day-bands.md) §1 の末尾の並びの、ログインのメッセージ ([DR-0074](./DR-0074-macos-login-identity.md) §15) の後、フロー外の「↑最新のプロンプトへ移動↑」の前 (TL の行の列の一番下)
- **見た目と文言**: `Waiting...` の行 (DR-0059 §2) と同じ形と大きさ (`--font-size-4xl`・太字) を `--danger` で描く (左 3px 罫線と薄い背景も `--danger`)。文言は `プロセスは停止済み` のみとし、点滅・アニメーション・アイコンは付けない。`role="status"` を付ける
- **会話の行ではない**: 既読・検索・選択・位置・ブックマークのいずれも持たない (DR-0059 と同じ)
- **読んでいる位置**: 表示の出入りを `useStickToBottom` の `endShape` に入れ、末尾の agent の数の行 (DR-0054 §4) と同じく、位置を張っておらず最下部付近にいる時だけ即時に末尾へ寄せ直す (機械的な追従なので smooth にしない、[DR-0056](./DR-0056-scroll-motion-by-cause.md))。遡って読んでいる時は、表示は読んでいる位置より下で出入りするので位置は動かない

## Alternatives Considered

| 案 | 採らない理由 |
|---|---|
| webui が `agents` の行が無いことから停止を推す | agents poll が off・config dir を読めなかった回・daemon が一度も読んでいないセッションでも行は無く、止まっているか分からないセッションに「停止」と出る (Context) |
| 登録簿に載っていたセッションが消えた時 (registry の忘却) だけを停止とし、daemon のメモリに持つ | daemon は release のたびに起動し直すため、その後に開いた止まったままのセッションには出ない |
| 停止したセッションの id を `agents` の答えと push に全部載せる | 上の判定では過去の全てのセッションが対象になりうり、件数に上限なく push が伸びる。TL を開いていないセッションの分は要らない |
| 停止したセッションを `peers` に残し、行に停止の印を付ける | 止まったセッションを registry から外す既存の振る舞い (DR-0034 §5) と、`peers` を使う配送・`peer_list` の意味が変わる |
| Timeline の購読 (`transcript_subscribe`) に載せる | 接続中のセッションしか購読できず (止まったセッションの TL は静的な読み込み)、止まったセッションに知らせる経路にならない |
| `input_readiness` の `ended` を使う | `ended` は registry に無いことで、agents poll が off や `hello` の無いセッションでも `ended` になり、「分からない時は出さない」を満たさない |

## Consequences

- 停止の表示は agents poll の回に連動するため、プロセスの終了から表示まで、`sessions/` の watch が知らせるまでの間 (最長で poll の間隔の 5 秒) 遅れる
- daemon を起動し直した直後は、受け持ちの全ての dir を丸ごと読めた最初の回が済むまで表示は出ない
- 受け持ちの dir の 1 つが読めない状態が続くと、その間はどのセッションにも停止は出ない
- transcript が受け持ちの dir にあり、同じ session id の生きているプロセスが受け持ちの外の config dir で動いていて、hooks module の run も無い時は、停止と出る。Claude Code は自分の config dir に transcript を書くため、transcript を別の config dir へ写して resume した時にしか起きない (統括の判断で許容、2026-12-11)
- 止まっていたセッションを resume した直後は、登録簿に行が載る (次の回) か hooks module が名乗るまでの数秒、停止の表示が残る
- `/clear` で session id が替わると、元の id の TL は停止と出る。`/clear` の扱いは設計しない ([DR-0061](./DR-0061-no-clear-handling.md))
- `session_status` を購読していない画面 (サイドバー等) には停止は知らされない

## 関連

- [DR-0034](./DR-0034-peer-socket-injection.md) §5 — 登録簿の読み取り (停止の判定の材料)
- [DR-0020](./DR-0020-session-status-tab.md) — `session_status` の購読
- [DR-0054](./DR-0054-timeline-day-bands.md) §1 — TL の末尾の並び
- [DR-0059](./DR-0059-timeline-waiting-notice.md) — TL 末尾の `Waiting...` (同じ形の行)
- [DR-0074](./DR-0074-macos-login-identity.md) §15 — TL 末尾のログインのメッセージ
- [DR-0056](./DR-0056-scroll-motion-by-cause.md) — 機械的な追従は即時
