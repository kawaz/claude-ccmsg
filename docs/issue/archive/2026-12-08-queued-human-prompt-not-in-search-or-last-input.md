---
title: "ツールの実行中に入力したユーザのプロンプト (queued_command の attachment) が、セッション内の検索とサイドバーの並び順の対象にならない"
status: resolved
category: bug
created: 2026-12-08
close_reason: implemented
---

# ツールの実行中に入力したユーザのプロンプト (queued_command の attachment) が、セッション内の検索とサイドバーの並び順の対象にならない

## 現象

エージェントの作業中にユーザが入力したプロンプトは、transcript に `type:"attachment"` の行 (`attachment.type` が `queued_command`、`commandMode` が `prompt`、`origin.kind` が `human`) としてのみ記録される。この形の行は、次の 2 つの対象にならない。

- セッション内の検索 (`packages/daemon/src/session-search.ts` の `strictMatch` が `null` を返す)
- サイドバーの「最後のユーザの入力」の並び順 (`packages/daemon/src/session-user-input.ts` の `classifyUserInputRow` が `undefined` を返す)

Timeline では、同じ行がユーザの吹き出しとして表示される。

## 確認できている事実

- room の機能の削除 (DR-0076) の前のコード (v0.490.0) でも同じ結果になる。削除による退行ではない
- 1on1 の room ログの移行 ([findings 2026-12-08-room-1on1-transcript-migration](../../findings/2026-12-08-room-1on1-transcript-migration.md)) で置換した行のうち、1,524 行がこの形である。移行の前は、同じ発言が queue の enqueue の event 経由で検索の対象になっていた
- 置換後の enqueue の行 (`content` が本文のみ) も、検索の対象にならない

## 次に行うこと

- `queued_command` の attachment のうち、ユーザが入力したもの (`origin.kind` が `human`) を、検索と並び順の両方で通常のユーザのプロンプトと同じ扱いにする
- Timeline の分類 (`packages/webui/src/client/transcript-model.ts` の `queuedPersonPrompt`) と判定の条件を揃える

## 対応

- 原因: 共有の判定 (protocol の `ccmsg-direct-transcript.ts` の `queuedPersonPrompt`) は既にあり、Timeline・コメントの到達確定・dump・ブックマークはこれを使っていた。セッション内の検索 (`forEachSearchableMessage`) は `type:"user"` と `type:"assistant"` の行のみを読み、attachment の行を読まなかった。並び順 (`classifyUserInputRow`) は attachment の行を `queuedCommandPrompt` (`origin` が無いか `peer` の場合のみ) で読み、`origin.kind:"human"` の行を対象にしていなかった
- 修正: 検索と並び順の両方で `queuedPersonPrompt` を使い、Timeline と同じ判定で通常のユーザのプロンプトと同じ扱いにした。検索はユーザのメッセージ (`role:"user"`、行の `timestamp`) として扱い、並び順は行の `timestamp` (キューへの投入の時刻) を数える。同じ本文の `queue-operation` の enqueue の行は、どちらも対象にしない
- ツールの実行中に届いた送信でも並び順の値 (`last_user_input_at`) が進むため、DR-0035 §5 の未確認の送信の自動消去が、`last_user_input_at` が比較時刻以降になった契機 (`SessionInputComposer` の `prompt_rows` の呼び出し) でも動作する
- 検索は、画像のみ (text のブロックが無い) または本文が空のプロンプトを対象にしない (並び順では数える)
- `origin` を持たない古い形式の `queued_command` の行 (Claude Code 2.1.97〜2.1.181) は、Timeline・検索・並び順の 3 か所で対象外のまま揃えた
