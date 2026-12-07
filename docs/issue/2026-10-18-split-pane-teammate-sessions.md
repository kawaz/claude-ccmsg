---
title: split pane の teammate を ccmsg のセッションとしてどう扱うか
status: open
category: design
created: 2026-10-18T14:02:37+09:00
origin: 自リポ TODO
---

# split pane の teammate を ccmsg のセッションとしてどう扱うか

## 概要

agent teams が有効で `teammateMode` に tmux / iTerm2 の split pane が選ばれた場合、name 付きの Agent の子は別プロセス・別 sid の teammate になる。これを ccmsg のセッションとしてどう扱うかを決める。

### 現状の挙動

- leader の hooks module からは `$.agent.list()` に `id === teammateId` で running / idle として見えるが、`agentId` 付きの `turn.*` は発火せず、`$.session.append({agentId})` も `no running loop` で拒否される ([DR-0039](../decisions/DR-0039-all-mods-and-typed-tools.md) §6 の直送宛先にならない)。
- teammate プロセス自体は自分の sid で ccmsg の sidecar を起動するが、daemon の agents poll (`claude agents`) に載らないため `"dropped: its harness is gone (not listed)"` として破棄され、`peers` / `send` の宛先にもならない。

### 決めること

1. daemon が teammate プロセスを別セッションとして受け入れるか (`argv` の `--parent-session-id` や team config の `members` から leader と紐付けられるかは要調査)
2. webui で leader のセッション配下に「このセッションの teammate」として表示するか
3. `readSubagents` (module 読み込み時に `$.agent.list()` の running を一覧化) が split pane の teammate も拾う問題の扱い (観測上は split pane が `id === teammateId`、in-process が `id !== teammateId` だが、API 仕様の保証はない)

## 背景

根拠: [2026-10-18-subagents-teammate-vs-subagent.md](../findings/2026-10-18-subagents-teammate-vs-subagent.md)。

## 受け入れ条件

- [ ] 上記 3 点の方針が裁定され、DR または実装 issue に落ちている
