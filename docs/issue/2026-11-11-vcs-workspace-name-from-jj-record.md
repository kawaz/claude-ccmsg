---
title: peers の vcs.workspace を jj の記録にある workspace 名から取る (今はディレクトリ名)
status: open
category: design
created: 2026-11-11T21:48:11+09:00
origin: 一覧のモデルの 1 段目の実装で worker が気づいた (2026-11-11)
---

# peers の vcs.workspace を jj の記録にある workspace 名から取る (今はディレクトリ名)

## 概要

セッション一覧の `vcs.workspace` (および旧 `ws`) は現在、jj の workspace 名をディレクトリ名から取得している。そのため `jj workspace add <dir> --name <name>` でディレクトリ名と異なる名前を付けた場合、jj 上の workspace 名と食い違う (jj の default workspace と git の main worktree には現在 `vcs.workspace` を出力していない)。

## 観測 (2026-11-11)

- jj は workspace ごとの記録 `.jj/working_copy/checkout` (protobuf) に workspace 名を保持している。実例として worker の workspace では `peer-model-stage1`、main 作業コピーでは `main` が記録されていた。
- 同日、ディレクトリ名 `ws-baseline` に対して `--name permit-jump-baseline` で作成した workspace が存在し、ディレクトリ名と jj 名の不一致が実在した。
- git の linked worktree でも同様のずれがある。ディレクトリ名が `1234-5678-topic` でも、`.git` が `gitdir: …/.bare/worktrees/1234-topic` を指していれば git 上の worktree 名は `1234-topic` となる (v0.246.0 の実 daemon での `ccmsg peers` で観測。`vcs.workspace` にはディレクトリ名が入る)。

## 決めること

- daemon が jj 内部の protobuf 記録 (jj の版で形式が変わり得る) を直接読むか。読む場合は default workspace にも名前が付き `--name` とのずれも解消される。読まない場合は現行の「ディレクトリ名」規約 ([DR-0003](../decisions/DR-0003-wire-protocol.md) §3) を維持する。
- git の linked worktree 名を gitdir 末尾 (`worktrees/<name>`) から取得するか。
- 子プロセスを起動しない制約 (`repo-derive.ts`) は維持する。

## 関連

- [DR-0003-wire-protocol.md](../decisions/DR-0003-wire-protocol.md) §3 (daemon が cwd から導くフィールド)
- [2026-11-11-peer-model-workspace-vcs-repo.md](./archive/2026-11-11-peer-model-workspace-vcs-repo.md) (一覧モデルの整理。2 段目で `ws` を廃止する際に併せて検討)

## 受け入れ条件

- [ ] jj の記録を読むかどうかの結論を出し、DR-0003 §3 に反映する
