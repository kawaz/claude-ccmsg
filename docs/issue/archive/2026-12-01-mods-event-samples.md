---
title: mods の全 event の見本を、セッションごとに種類ごとの最新数件で集めて残す
status: resolved
category: request
created: 2026-12-01
origin: "kawaz の発案 (2026-12-01、webui のコメント)"
close_reason: implemented
---

# mods の全 event の見本を、セッションごとに種類ごとの最新数件で集めて残す

## 目的

mods で新しい機能を作る時に「どんな event の種類があり、中身はどんな形か」を、その都度 probe を書いて調べ直さずに済むよう、普段の使用から見本を集めて残しておく。

## 決めた形 (kawaz 2026-12-01)

- **集め方**: hooks module に、全 event (`*`) を聞く hook を 1 つ置く。中は全部 try で囲み、必ず `next` に渡す (他の hook の連鎖を止めない)
- **種類**: event の名前を種類にする。同じ名前で形の違う物は、`{ event, sep?: (e) => string }` の表で別の種類に分ける。最初は `session.append` を door で分ける。分けたい物に気づいたら表に 1 行足す
- **覚え方 (種類ごと、メモリ)**: event を切らずに丸ごと持つ (どの件もそのまま parse できる)。新しい方から積んで、合計が 2MB を超えた所で古い方を落とす。ただし最新の 2 件は大きさに関係なく残す。最大 10 件 (例: 5MB の event なら最新 2 件の 10MB を持つ)
- **各件に付ける物**: Claude Code の版 (event の形は版で変わる)、受けた時刻
- **書き出し**: 最大 1 時間に 1 回 (throttle) と、セッションの終わり (session.end) に、`$TMPDIR` の決まった名前の json に書き出す。書き出してもメモリからは消さない
- **daemon**: セッションが書き出した json のパスを daemon に知らせ、daemon はセッションごと × 種類ごとの最新数件の json に集め直して資料として取っておく。消すのはセッションごとの記録を掃除するのと同じ時機
- **セッションをまたいで見る時**: daemon はセッションごとに持つだけにする。またいで見たい時は、セッションごとの json を `find -mtime -5` 等で集めて jq で並べ直せば足りる

## 注意

- 中身は会話の本文や環境変数を含む。置き場 (`$TMPDIR`、daemon の state) はどちらも私用の場所なので問題ないが、資料として public のリポへ写す時は伏せる
- request の hook (`turn.step` 等) のような大きい event の種類は、セッションごとに最新 2 件分のメモリ (数 MB〜十数 MB) を持ち続ける
- `*` の hook は、2.1.333 から session.state / session.load も聞く (turn ごとに 2 回以上。lab-claude の共有、issue `2026-12-01-claude-code-2-1-333`)。新しく増えた event を名前で `on()` しなければ、古い版で module が読み込まれなくなることは無い

## 結末

決めた形のとおりに作り、[DR-0070](../../decisions/DR-0070-mods-event-samples.md) に書いた (kawaz 2026-12-01)。hooks module の `*` の hook が種類ごとの見本を覚え、1 時間ごとと session.end に `$TMPDIR/ccmsg-event-samples-<sid>.json` へ書いて op `event_samples` で daemon に知らせ、daemon が `<stateDir>/sessions/<sid>.event-samples.json` に集め直す。消すのは `sessions/` の他のファイルと同じ `pruneOldSessionFiles`。プロセスが終わる時の session.end の知らせが daemon に断られることは issue `2026-12-01-event-samples-exit-not-taken` に分けた。
