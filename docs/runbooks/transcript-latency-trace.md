# Runbook: Timeline 更新遅延の切り分け (trace.jsonl)

- Last Updated: 2026-10-28

## 適用ケース

webui の Timeline が「セッションは動いているのに追従が遅い / 止まって見える」状態になったとき、**どの境界で時間が消費されているか**を特定する。推測せず `trace.jsonl` を読んで切り分ける。

## 何が記録されるか

transcript の 1 行がファイルに書き込まれてからブラウザの DOM に反映されるまでの各境界を、1 本の JSONL に時刻付きで記録する。相関キーは **`(sid, start, end)`** (daemon が wire に載せた byte 範囲) で、全境界の行がこの 3 つを共有するため `jq` で束ねられる。

```mermaid
flowchart LR
  subgraph CC["Claude Code"]
    Entry["entry_ts (JSONL 行書込)"]
  end
  subgraph Daemon["daemon (全配信を記録)"]
    Read["transcript_read"]
    Wire["wire_write"]
  end
  subgraph WebUI["webui (1秒超は全件 / 通常 1/20)"]
    WS["ws_receive"]
    Store["store_dispatch"]
    DOM["dom_commit"]
  end
  Entry -->|"entry_to_read"| Read
  Read -->|"read_to_wire"| Wire
  Wire -->|"wire_to_ws"| WS
  WS -->|"ws_to_store"| Store
  Store -->|"store_to_dom"| DOM
```

| kind | comp | 意味 |
|---|---|---|
| `transcript_read` | daemon | hooks module の push を合図に完全な行を読み終えた (`bytes` / `lines`。`source` は `push` = push 受信時の読み取り、`retry` = 未書込の行を待つ再読み取り、[DR-0045](../decisions/DR-0045-say-speaks-in-tool-shown-from-transcript.md) §2) |
| `wire_write` | daemon | 購読者へ送信 (`subscriber` は購読者の連番、`entry_ts`) |
| `ws_receive` | webui | タブが WebSocket で受信 |
| `store_dispatch` | webui | reducer の反映が完了 |
| `dom_commit` | webui | 追記行が document に反映された |

`entry_ts` は読み込んだ行自身の `.timestamp` であり、Claude Code がその行を書き込んだ時刻を指す。ファイル書き込み以前のレイテンシ (セッション側の遅延) はこことの差として現れる。

補足:

- **保存先**: `<stateDir>/trace.jsonl` (通常 `~/.local/state/ccmsg/trace.jsonl`。`CCMSG_STATE_DIR` を設定していればその配下)。10MB で `trace.jsonl.1` に 1 世代だけローテーションする
- **サンプリング**: daemon 側は全配信を記録する。ブラウザ側は受信から DOM 反映までが 1 秒を超えた配信を必ず記録し、それ以外は 20 件に 1 件を間引いて記録する (`packages/webui/src/client/trace.ts` の `SLOW_DELIVERY_MS` / `HEALTHY_SAMPLE_EVERY`)。遅い配信を取り逃さない設計のため、「遅かったのに webui の行が無い」場合はタブへ届いていないことを意味する
- **時計のずれ**: ブラウザ側 3 点の時刻はタブの時計で打刻される。daemon と時計がずれている環境では daemon↔webui をまたぐ差分にオフセットが乗る (webui 側 3 点間の差分には影響しない)
- **記録条件**: 行が読めた回だけ記録される。未書込の行を待つ再読み取りで何も読めなかった回は残らない

## 手順

### 1. 対象 sid の配信が記録されているか確認する

```bash
sid=<対象の sid>
jq -c --arg sid "$sid" 'select(.sid == $sid)' ~/.local/state/ccmsg/trace.jsonl | tail -20
```

### 2. 境界ごとの所要時間に分解する

各配信を 1 行に束ね、境界ごとの差分 (ms) を算出して**遅い境界を特定する**:

```bash
jq -s --arg sid "$sid" '
  def ms: (sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) * 1000 + (.[20:23] | tonumber);
  map(select(.sid == $sid))
  | group_by([.start, .end])
  | map({
      end: .[0].end,
      t: (map({key: .kind, value: (.ts | ms)}) | from_entries),
      entry: (map(.entry_ts // empty) | first | if . == null then null else ms end),
      source: (map(.source // empty) | first)
    })
  | map(select(.t.dom_commit))
  | map({
      end,
      source,
      entry_to_read: ((.t.transcript_read - .entry) | round),
      read_to_wire:  (.t.wire_write - .t.transcript_read),
      wire_to_ws:    (.t.ws_receive - .t.wire_write),
      ws_to_store:   (.t.store_dispatch - .t.ws_receive),
      store_to_dom:  (.t.dom_commit - .t.store_dispatch),
      total_ms:      ((.t.dom_commit - .entry) | round)
    })
' ~/.local/state/ccmsg/trace.jsonl
```

`entry_to_read` は Claude Code が行を書き込んだ時刻 (`entry_ts`) から daemon が読み取るまでの時間である。行は hooks module の push より 20〜200 ms 遅れて書かれ、daemon はそれを 50 ms 間隔の再読み取りで拾うため、正常時でもこの程度の時間は乗る (実測は [findings](../findings/2026-10-28-transcript-push-live-verify.md))。

### 3. 遅い境界から原因を絞る

| 大きい境界 | 意味 | 次に確認するもの |
|---|---|---|
| `entry_to_read` | 行が書かれてから読むまでが遅い | push が届いているか (手順 4)。`daemon.log` の `gave up waiting` (待機上限 5 秒を過ぎた行は次の push まで届かない) |
| `read_to_wire` | daemon 内の送信処理が遅い | 配信サイズ (`bytes`)、daemon の負荷 |
| `wire_to_ws` | daemon 送信からタブ受信までが遅い | ネットワーク経路、WS のバックプレッシャ、タブのバックグラウンドスロットリング |
| `ws_to_store` | reducer 処理が遅い | 配信サイズ、`needsResync` による再取得の有無 |
| `store_to_dom` | 再レンダーが遅い | Timeline の行数、fold / highlight のコスト |
| **`dom_commit` の行が無い** | タブまで届いていない、または描画されていない | 手順 5 |

### 4. hooks module の push が届いているか確認する

daemon は hooks module の push を合図にしてのみ JSONL を読む。対象 sid の `transcript_read` が 1 行も無ければ、そのセッションから push が届いていない:

```bash
jq -r --arg sid "$sid" 'select(.sid == $sid and .kind == "transcript_read") | .source' \
  ~/.local/state/ccmsg/trace.jsonl | sort | uniq -c
```

push が来ない原因は、セッションに hooks module が入っていない (module の無いセッションでは live の Timeline は動かない)、または module が push 非対応の古い版であること。後者はセッション再起動で新しい版に切り替わる。

### 5. daemon は送信したのにブラウザの行が無い場合

**個々の配信に webui の行が無いこと自体は正常**である。正常時は 20 件に 19 件が間引かれるため、「webui の行が無い配信を探す」クエリはほぼ全件を拾ってしまい役に立たない。代わりに **webui の行が途切れてからの経過**を確認する:

```bash
jq -s --arg sid "$sid" '
  def ms: (sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) * 1000 + (.[20:23] | tonumber);
  map(select(.sid == $sid))
  | { last_wire:   (map(select(.kind == "wire_write"))  | last),
      last_commit: (map(select(.kind == "dom_commit")) | last) }
  | { last_wire_ts: .last_wire.ts, last_commit_ts: .last_commit.ts,
      wire_end: .last_wire.end, commit_end: .last_commit.end,
      gap_ms: (if .last_commit then ((.last_wire.ts | ms) - (.last_commit.ts | ms) | round) else null end) }
' ~/.local/state/ccmsg/trace.jsonl
```

判定基準:

- `gap_ms` が数秒以内で `commit_end` が `wire_end` に追いついている → ブラウザ側は生きている。遅延の内訳は手順 2 で確認する (最後の配信が記録対象だった場合、commit は wire より後になるため `gap_ms` は 0 前後の負値になり、追いついている印になる)
- `gap_ms` が大きく `commit_end` が `wire_end` から大きく取り残されている、または `last_commit_ts` が `null` → **原因は daemon より下流** (WS 切断・タブの休止・`transcript_subscribe` の消失)。20 件に 1 件は必ず届くはずの報告が長時間途切れており、間引きでは説明できない
- 1 秒超の配信は必ず記録されるため、`elapsed_ms` が大きい webui 行があればそれが遅延の実サンプルになる:

```bash
jq -c 'select(.kind == "dom_commit" and .elapsed_ms > 1000)' ~/.local/state/ccmsg/trace.jsonl | tail
```

## 再現環境で試すとき

本番 daemon を触らずに確認する場合は、`.claude/skills/verify` の隔離 daemon 手順 (`CCMSG_STATE_DIR` / `CCMSG_CONFIG_DIR` / `CCMSG_DATA_DIR` を temp dir に、`CCMSG_HTTP_BIND` を空きポートに設定) を使う。`trace.jsonl` はその `CCMSG_STATE_DIR` 配下に出力される。

## 関連

- `packages/daemon/src/trace.ts` — 書き出しとローテーション
- `packages/daemon/src/transcript.ts` — daemon 側 3 境界
- `packages/webui/src/client/trace.ts` — ブラウザ側 3 境界とサンプリング
