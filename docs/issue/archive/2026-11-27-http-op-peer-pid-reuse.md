---
title: http.sock の頼み手の決め方を、pid の再利用で取り違えない形にするか決める
status: resolved
category: task
created: 2026-11-27
origin: 自リポ (暗号・プロセス保護の文書の見直し)
close_reason: implemented
---

# http.sock の頼み手の決め方を、pid の再利用で取り違えない形にするか決める

## 概要

[DR-0046](../decisions/DR-0046-module-op-over-http.md) §3 では、`http.sock` 接続相手の PID (`LOCAL_PEERPID` / `SO_PEERCRED`) と `sessions/<pid>.json` の突き合わせで呼び出し元セッションを特定している。しかし macOS の `LOCAL_PEERPID` は「そのソケット端で最後に送受信したプロセスの PID」を返す仕様であり、元プロセス終了後も同じ値が残り、PID が再利用されると無関係なプロセスを指す (procline の findings `2026-11-15-socketpair-peer-after-fork-exec`)。その結果、state file を残したまま終了したセッションの PID を別プロセスが再利用すると、state file を書かずにそのセッションとして認識されてしまう。

DR-0046 §5 はこの認証を「偶然の名乗り間違いや雑ななりすましを止める線」と位置付けている。PID 再利用は悪意がなくても起こり得る取り違えであるため、その線の内側の問題となる。次のいずれの方針を採るか決める。

1. **現状維持**: 取り違えの頻度が低いとみなし、DR-0046 §5 の守れない範囲に位置付ける。
2. **macOS で `LOCAL_PEERTOKEN` を使う**: audit token から PID と `pidversion` の組を取得する。Claude Code の state file に `pidversion` は含まれないため、照合基準 (プロセス開始時刻と state file 作成時刻の比較など) も併せて決める。
3. **プロセス開始時刻の検証を追加**: プロセス生存確認に加え、対象プロセスの開始時刻が state file 作成時刻より前であることを確認する。

## 背景

- reference の `macos-process-protection` M5 は PID ではなく audit token での身元確認を求めているが、M5 の想定脅威は同一 UID の悪意あるプロセスであり、DR-0046 の保護範囲外 (同一 UID なら state file 自体を書き換え可能)。本 issue で扱うのは悪意のない偶発的な取り違えのみ。
- `packages/daemon/src/peer-pid.ts` の冒頭コメントに `"the kernel's own record of who connected"` とあるが、connect 時点の記録となるのは Linux の `SO_PEERCRED` だけであり、macOS の `LOCAL_PEERPID` の実態と食い違っている。修正時にコメントも合わせる。
- [DR-0034](../decisions/DR-0034-peer-socket-injection.md) の登録簿にも、state file を残して終了したセッションの PID が再利用されると生存しているように見える同様の性質がある。

## 今の版の経路との関係 (2026-12-09 確認)

- `http.sock` を使うのは古い版の module のみで、[DR-0071](../decisions/DR-0071-module-pipe-connection.md) 段 6 ([issue](2026-12-07-dr0071-stage6-remove-old-ports.md)) で口ごと削除する
- 今の版の module の中継プロセスの接続 (`daemon.sock` の `module_hello`、`packages/daemon/src/server.ts` の `nameModuleRun`) も、接続相手 (中継プロセス) の pid の親を `sessions/<pid>.json` と突き合わせてセッションを決める。親は生きている Claude Code のプロセスだが、同じ pid の終了したセッションの記録が残っていて、新しいセッションの記録が書かれる前に `module_hello` が届いた場合は、古い記録のセッションと取り違えうる (コードの読解による。実機では未確認)
- したがって判断の対象は `http.sock` に限らず `module_hello` の経路を含む

## 決定 (kawaz 2026-12-11、QUESTIONS HP-Q1)

案 3: プロセスの開始時刻が記録 (`sessions/<pid>.json`) の作成時刻より前であることを確かめ、満たさない記録は使わない。`http.sock` と `module_hello` の両方の経路に入れる。

## 実装

- 両方の経路が使う `packages/daemon/src/process-session.ts` の `sessionOfProcess` で、プロセスの開始時刻 (`packages/daemon/src/process-info.ts` の `processStartedAt`) が記録の `startedAt` 以前であることを確かめる。満たさない記録、`startedAt` の無い記録、開始時刻を読めないプロセスは使わない (`unknown_peer`)
- 記録の作成時刻には記録の中の `startedAt` を使う。実機 (2 つの config dir の 29 プロセス、Claude Code 2.1.334〜2.1.345、2026-12-11) で、`startedAt` はカーネルのプロセスの開始時刻の 230〜700 ms 後、ファイルの作成時刻 (birth time) の 0〜5 ms 前で、書き直されても変わらなかった。ファイルの作成時刻は Linux のファイルシステムによっては取れないため使わない

## 受け入れ条件

- [x] 上記 3 案のいずれを採るか決定し、DR-0046 (または新規 DR) に反映する
- [x] `packages/daemon/src/peer-pid.ts` のコメントを macOS の実際の仕様に合わせる
