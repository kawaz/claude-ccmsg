# transcript 追いつき走査の yield 方式変更: 4MB 単位から 8ms 単位・同時実行 2 本へ

- Date: 2026-11-20
- 対象: ccmsg v0.299.0 の daemon (`scanTranscriptLines` および transcript relay の追いつき処理)、bun 1.4.4、macOS (Darwin 25.5)
- 動機: issue `2026-11-12-catch-up-refold-holds-event-loop` (daemon 再起動直後の live セッション transcript 追いつき走査で event loop が 100ms 以上ブロックされる問題) に対する kawaz 裁定 (時間ベースでの yield と同時実行数の制限) の修正前後計測
- 採用した設定値と根拠は DR-0029 の追補「長い走査は時間で譲る」を参照

## 判明した事実

- 修正前 (4MB ごとに 1 回 yield、同時実行数の上限なし): 9 本 (合計 68〜72MB) の追いつき走査中、`ping` の最大 RTT は 235〜541ms だった。短い行が並ぶ合成データ (`simple`) が最長で 476〜541ms、実 transcript (`real`) は 252〜282ms
- 修正後 (8ms ごとに yield、同時実行 2 本、小さいファイル順): `ping` の最大 RTT は 25〜34ms、中央値 10〜16ms、p90 は 20〜24ms に改善した。いずれの組でも同水準
- 他 op の待ち時間は、ほぼ「同時実行本数 × yield 間隔」で決まる。上限なしの 9 本では 8ms 間隔で最大 88〜96ms、16ms 間隔で 141〜176ms になる。yield した走査の再開が次サイクルの check phase に連続して走るため
- 追いつきの総所要時間 (9 本すべてが完了するまで、`ping` を送らない run) は修正前比で 8〜15% 増加した (`simple` 1.08〜1.23 秒 → 1.18〜1.34 秒、`rich` 0.48〜0.53 秒 → 0.54〜0.59 秒、`real` 0.54〜0.59 秒 → 0.65〜0.70 秒)
- 総所要時間の増加は、行ごとの経過時間チェック (`performance.now` と中断判定) が原因ではない。間隔 100 秒・上限 99 (チェックのみ行い yield も並列制限もしない版) は修正前と同等だった (`real` 0.54〜0.59 秒)。また、間隔 2 / 4 / 8ms と上限 1 / 2 / 3 の組み合わせ間でも、総時間の差は run 間のばらつき (±10〜20%) の範囲内だった。増加の正確な要因は未特定
- 走査負荷はファイルサイズではなく行数に依存する。同じ 68MB でも `simple` (約 21 万行) は約 1.1 秒、`rich` (約 2.6 万行、実物に近い行構成) は約 0.5 秒、`real` (72MB、約 2.4 万行) は約 0.56 秒だった。読み込みと行分割のみ (fold なし) なら `simple` 68MB で 30〜60ms であり、残りは 5 つの fold 処理が占める
- issue 記載の当初計測 (12 本、`ping` 最大 125〜142ms、総時間 300ms 前後) より今回の修正前データは大きい。当時の計測スクリプトが残っていないため、本数・行構成・v0.299.0 までの fold 追加のうちどれが効いたかは切り分けていない

## 実用的な示唆 / ベストプラクティス

- 長時間走査の yield 基準はバイト数や件数ではなく時間で刻む。1 行・1 エントリあたりの処理コストは構造によって桁が変わる
- yield を挟む走査を並列実行すると、他リクエストの待ち時間は並列数倍に膨らむ。yield 間隔と同時実行上限は組で設計する
- 隔離 daemon で op の待ち時間を計測する際は、`ping` を間隔なしに連続送信して全 RTT を採取する。`ping` 応答自体も daemon の CPU を消費するため、総所要時間は `ping` なしの run で別途測る

## 検証の詳細

### 方法

- 隔離 daemon (テストの `startTestDaemon` と同構成。子プロセス起動、HOME・state・data は一時ディレクトリ、HTTP / network watch / agents poll は無効) を使用
- 9 本のセッション接続が fixture transcript を指定して `hello` を送信 (sid は新規発行し、transcript は `<sid>.jsonl` としてハードリンク)
- 9 接続が同時に `sidecar_hello` を送信 (= daemon 再起動直後に一斉に live になる状況)。これにより 9 本の追いつき走査が一斉に開始される
- 走査中、別の user 接続から `ping` を連続送信して全 RTT を記録する。もう 1 つの user 接続で `peers` (全追いつきの完了を待機) が返るまでを総所要時間とした
- 各条件 3 run (A/B の 5 run は個別に明記)。run ごとに daemon を再起動した
- fixture の組
  - `simple`: 9 本 (各 5〜10MB、計 68MB)。`{"type":"assistant","uuid":…,"message":{…"text":"line N xxx…"}}` の短い行 (約 350 バイト、計約 21 万行)
  - `rich`: 9 本 (同サイズ)。実物に近い 4 種の行 (ユーザ入力、thinking、`tool_use`、大きめの `tool_result`) を循環配置 (計約 2.6 万行)
  - `real`: 実 transcript 9 本 (各 5〜12MB、計 72MB、計約 2.4 万行) の複製。sid は新規発行
- 修正前は v0.299.0 の daemon ソース複製、修正後は本変更の workspace で計測した

<details>
<summary>計測スクリプト (bench.ts)</summary>

```ts
// usage: bun bench.ts <workspace> <fixture set dir> <runs> [noping]
import * as fs from "node:fs";
import * as path from "node:path";

const [ws, setDir, runsArg, mode] = process.argv.slice(2);
if (ws === undefined || setDir === undefined) throw new Error("usage");
const noPing = mode === "noping";
const runs = Number(runsArg ?? "3");
const h = await import(path.join(ws, "packages/daemon/test/helpers.ts"));

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))] ?? 0;
}

const files = fs.readdirSync(setDir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(setDir, f));
for (let run = 0; run < runs; run++) {
  const ctx = await h.startTestDaemon();
  try {
    const sessions = [];
    const runDir = fs.mkdtempSync(path.join(path.dirname(setDir), "run-"));
    for (const file of files) {
      const sid = crypto.randomUUID();
      const linked = path.join(runDir, `${sid}.jsonl`);
      fs.linkSync(file, linked);
      sessions.push(await h.sessionConn(ctx, sid, { transcript_path: linked }));
    }
    const pinger = await h.userConn(ctx);
    const observer = await h.userConn(ctx);
    for (let i = 0; i < 20; i++) await pinger.requestOk({ op: "ping" });
    let done = false;
    const rtts: number[] = [];
    const pingLoop = (async () => {
      while (!done && !noPing) {
        const t = performance.now();
        await pinger.requestOk({ op: "ping" });
        rtts.push(performance.now() - t);
      }
    })();
    const t0 = performance.now();
    await Promise.all(
      sessions.map((c) => c.requestOk({ op: "sidecar_hello", run_id: "run1", started_at: Date.now() })),
    );
    await observer.requestOk({ op: "peers" });
    const total = performance.now() - t0;
    done = true;
    await pingLoop;
    const sorted = [...rtts].sort((a, b) => a - b);
    console.log(JSON.stringify({
      set: path.basename(setDir), run, pings: rtts.length,
      max: sorted.at(-1) ?? 0, p50: pct(sorted, 50), p90: pct(sorted, 90), totalMs: total,
    }));
    for (const c of sessions) c.close();
    pinger.close();
    observer.close();
    fs.rmSync(runDir, { recursive: true, force: true });
  } finally {
    await h.stopTestDaemon(ctx);
  }
}
```

</details>

### 修正前後比較 (`ping` 連続送信あり、3 run の範囲、ms)

| 組 | 版 | ping 回数 | ping 最大 | ping p50 | ping p90 | 総時間 |
|---|---|---|---|---|---|---|
| simple | 修正前 | 6〜7 | 476〜541 | 62〜258 | 476〜541 | 1,068〜1,149 |
| simple | 修正後 | 104〜123 | 27〜31 | 16 | 20〜24 | 1,292〜1,652 |
| rich | 修正前 | 5 | 235〜259 | 23〜35 | 235〜259 | 467〜494 |
| rich | 修正後 | 55〜62 | 26〜34 | 11〜13 | 23〜24 | 599〜785 |
| real | 修正前 | 6〜7 | 252〜282 | 17〜74 | 252〜282 | 552〜625 |
| real | 修正後 | 53〜63 | 25〜29 | 11〜16 | 22〜23 | 695〜763 |

修正前は `ping` 1 回あたり数百 ms ブロックされるため、run 中に 5〜7 回しか往復しない。修正後の総時間には daemon が 100 回前後の `ping` を処理した分が含まれる (`ping` なしの純粋な総時間比較は次表)。

### 総所要時間 (`ping` なしの run、ms)

| 組 | 修正前 | 修正後 (8ms、2 本) |
|---|---|---|
| simple | 1,079〜1,227 (6 run) | 1,180〜1,344 (3 run) |
| rich | 482〜526 (3 run) | 542〜587 (3 run) |
| real | 539〜593 (6 run)、5 run の中央値 565 | 645〜701 (3 run)、5 run の中央値 607 |

`real` の 5 run 交互 A/B 計測 (中央値): 修正前 565、上限 1 で 620、上限 2 で 607、上限 9 で 694 (上限 9 は 568〜781 と二極化)。間隔 100 秒・上限 99 (行チェックのみで yield・制限なし) は 4 run で 544〜592、同一条件の修正前 4 run は 553〜578 だった。

### yield 間隔と並列上限のスイープ (`ping` 連続送信あり、3 run の範囲、ms)

| 間隔 | 上限 | 組 | ping 最大 | ping p50 | ping p90 | 総時間 |
|---|---|---|---|---|---|---|
| 2 | 2 | real | 16.5〜21.5 | 4.6〜5.3 | 6.4〜6.5 | 685〜737 |
| 2 | 2 | simple | 8.2〜16 | 4.1 | 6.2 | 1,346〜1,389 |
| 4 | 1 | real | 21.3〜33.4 | 0.8〜1.8 | 8.1 | 692〜697 |
| 4 | 1 | simple | 10.8〜17 | 4〜4.1 | 7.1〜7.7 | 1,289〜1,448 |
| 4 | 2 | real | 21.1〜37.9 | 8.2 | 12.3〜12.6 | 677〜754 |
| 4 | 2 | simple | 14.1〜24 | 8.1 | 12.2 | 1,288〜1,358 |
| 4 | 3 | real | 24.2〜34.3 | 12.2〜12.4 | 16.9〜17.3 | 681〜719 |
| 4 | 3 | simple | 18.9〜31.6 | 12.2 | 16.2〜16.3 | 1,289〜1,305 |
| 4 | 9 | real | 47.9〜60 | 33.3〜34.1 | 41.8〜44 | 574〜611 |
| 4 | 9 | simple | 45.2〜61.5 | 33.7〜36.2 | 40.8〜41.3 | 1,274〜1,318 |
| 8 | 1 | real | 24.7〜25.4 | 0.2 | 12.1〜13.7 | 657〜690 |
| 8 | 1 | simple | 20.4〜23.4 | 1.5〜7.9 | 9.2〜12.5 | 1,249〜1,446 |
| 8 | 2 | real | 27.9〜34.6 | 11.4〜16 | 23.4〜24.4 | 629〜721 |
| 8 | 2 | simple | 31〜37.1 | 13.5〜16.1 | 22〜24.2 | 1,307〜1,572 |
| 8 | 3 | real | 37.7〜42 | 16.8〜18.3 | 31.1〜32.8 | 626〜647 |
| 8 | 3 | simple | 38.2〜47 | 23.7〜24.2 | 31.2〜32.4 | 1,310〜1,331 |
| 8 | 9 | real | 88〜90.9 | 43.9〜67.2 | 78.5〜87.8 | 590〜605 |
| 8 | 9 | simple | 90.1〜95.7 | 59.7〜70 | 77.5〜80.3 | 1,192〜1,228 |
| 16 | 1 | real | 34.1〜47.4 | 0.1〜0.2 | 16.6〜25.2 | 562〜699 |
| 16 | 1 | simple | 32.7〜47.6 | 0.1〜0.7 | 17.6〜20.4 | 1,255〜1,344 |
| 16 | 2 | real | 47.7〜62.1 | 0.4〜7.4 | 30.3〜43.3 | 574〜666 |
| 16 | 2 | simple | 44.4〜53.5 | 17.8〜25.8 | 33.3〜34.1 | 1,256〜1,489 |
| 16 | 3 | real | 58.4〜83.7 | 26.9〜31.5 | 51.9〜53.6 | 645〜671 |
| 16 | 3 | simple | 63〜75.6 | 33.5〜34.1 | 49.2〜58.2 | 1,169〜1,229 |
| 16 | 9 | real | 141.1〜156.8 | 20.4〜49.6 | 141.1〜156.8 | 565〜575 |
| 16 | 9 | simple | 145.3〜175.8 | 59.4〜119.7 | 145.2〜155.1 | 1,161〜1,163 |

- p90 は「上限 × 間隔」に比例して増える (間隔 8ms で上限 1 / 2 / 3 / 9 → 約 12 / 24 / 32 / 80ms)
- 最大値は「上限 × 間隔」より数 ms〜十数 ms 上振れる。時間枠を使い切った最終行の処理、完了時の fold settle と残読み込み、`ping` 自体の処理コストが加算されるため

### 読み込みと行分割のみの時間 (fold なし、`simple` 9 本、ms)

| 版 | 逐次 9 本 | 並列 9 本 |
|---|---|---|
| 修正前 | 37〜47 | 28〜29 |
| 修正後 | 41〜61 | 34〜39 |

`performance.now()` 100 万回のコストは 37〜59ms (行あたり 1 回のため、`simple` の 21 万行では 8〜12ms 相当)。本表の「逐次」「並列」は 1 run 内で連続計測した値。
