# DR-0059: セッションが Waiting の間、TL 末尾に `Waiting...` を表示する

- Status: Accepted (2026-11-21、kawaz 指示) — ✅ 実装済み (`timeline/bubbles.tsx` の `WaitingNotice`、`Timeline` の末尾の並び、app.css の `.tl-waiting-notice` / `.tl-waiting-notice-label`)
- Date: 2026-11-21

## Context

セッションが承認待ちダイアログ等で Waiting 状態にあるかは Claude Code の `sessions/<pid>.json` の `status` (webui には `agents` 行として配信) にのみ存在し、transcript には現れない。そのためサイドバーを閉じて TL のみを見ていると待機状態に気付けなかった。kawaz の指示 (2026-11-21):

> TL の一番下に普通に `Waiting...` っていう大きめフォントの黄色文字が出るだけで良い。何か反応ないな?って気づくのは応答を待っている時で、TL の一番下を見ている。エラーの場合はそこに赤字で API エラーが出て気づくし、Waiting も同じ場所に何か表示が出ればそれで良い。

## 目的

応答を待ちながら TL 最下部を見ているユーザが、サイドバーを開かずにセッションの操作待ち状態へ気付けるようにする。

増やしたくないもの:

- Waiting 判定の二重化 (サイドバーの Waiting と同一判定を使う)
- 会話行として扱われる要素 (既読・検索・選択・位置・ブックマークのいずれも持たない)

## Decision

### 1. 表示条件

- セッション本体の TL で、サイドバーの Waiting と同一判定 (`toSessionRow` で算出する `sessionStatus === "waiting"`) が成り立つ間のみ表示し、解除とともに消す
- Error (`"error"`、API エラー停止) 時は表示しない (サイドバーと同じく Error が Waiting に優先し、エラー自体が TL に出る)
- subagent / teammate の TL (locator に `agent` あり) および Files / Status / Terminal タブには表示しない
- 表示有無は Timeline が store (`peers`・`agents`・セッションエラー) から描画時に導出する

### 2. 配置と見た目

- TL 末尾の並び ([DR-0054](./DR-0054-timeline-day-bands.md) §1: `最後の項目 → 末尾の経過時間 → 今日の帯 → 応答中の行`) の後ろに配置する。API エラー行 (`turn interrupted`) と同じ最下部位置であり、その下に来るのは、セッションのプロセスが現在のログインとは別のログインにある間のログインのメッセージ ([DR-0074](./DR-0074-macos-login-identity.md) §15)、セッションのプロセスが止まっている間の「プロセスは停止済み」([DR-0080](./DR-0080-timeline-process-ended-notice.md) §2)、フロー外の「↑最新のプロンプトへ移動↑」(DR-0054 §10) のみ
- レイアウトは API エラー行 (`.tl-line.tl-api-error`) と揃え、色と文言のみ変える: 左 3px 罫線と薄い背景を `--warn`、テキストは `Waiting...` を `--warn`・太字・`--font-size-4xl` (本文より大きい)
- 文言は `Waiting...` のみとし、点滅・アニメーション・アイコンは付けない。`role="status"` を付与する

## Alternatives Considered

| 案 | 採らない理由 |
|---|---|
| TL 全体の背景色を warn 系に寄せる | kawaz 指示で差し替え。応答待ちの視線は TL 最下部にあり、エラー表示と場所を揃える方が自然 |
| `waitingFor` (待機理由) を併記する | kawaz 指示は `Waiting...` のみ。Claude Code 内部語でありユーザ向け文言ではない |

## Consequences

- `agents` 行更新 (daemon poll) に連動して出入りするため、Waiting 遷移から表示まで poll 間隔分の遅延がある

## 関連

- [DR-0043](./DR-0043-sidebar-folds-and-globals.md) — サイドバーの Sessions の Waiting の区画
- [DR-0044](./DR-0044-turn-abort.md) — TL の末尾の応答中の行
- [DR-0054](./DR-0054-timeline-day-bands.md) — TL の末尾の並び
