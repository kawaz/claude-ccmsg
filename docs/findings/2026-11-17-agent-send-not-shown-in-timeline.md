# webui 入力欄から subagent へ送った文が TL に表示されない件の調査

- Date: 2026-11-17
- 対象: Claude Code 2.1.325（観測行の `version`）、ccmsg v0.274.0（webui・daemon・hooks module）
- 動機: kawaz 2026-11-17 の報告。worker（subagent）の TL を開いた状態で FAB（＋）入力欄から送信すると宛先はその agent になるが、送信したユーザメッセージが agent の TL にも親セッションの TL にも表示されない
- 方法:
  - コード経路を追跡した（入力欄 → op → sidecar リクエスト → module → engine）
  - 実データ: 個人面の実 transcript（subagent の `subagents/agent-<id>.jsonl` および親セッション jsonl）と実 daemon の `daemon.log` を読み取り専用で確認した（会話本文は転記していない）
  - 再現: webui Timeline を happy-dom 上にマウントし、実 transcript と同形式の行（本文のみダミー）を初回読み込みで返した（`packages/webui/test/timeline-agent-person-message.dom.test.ts`）。隔離 daemon・実ブラウザは未使用

## 判明した事実

### 1. 送信経路と agent への到達確認

| 段 | 箇所 | 処理内容 |
|---|---|---|
| 入力欄 | `SessionInputComposer.tsx` の `handleAgentSubmit` | agent TL 表示中はユーザが宛先変更しない限り対象 agent（`timelineAgentId`）を宛先とし、op `user_message { session_id, agent_id, text }` を送信する。結果が `appended` なら入力欄を空にして閉じ、それ以外は理由を表示 |
| daemon | `server.ts` の `case "user_message"` → `user-message.ts` | セッションの生存 run の module へ sidecar リクエスト `agent.append { agentId, text }` を順に渡し、結果を `agent-input -> <sid> <agent id>: <outcome>` として `daemon.log` に記録 |
| module | `hooks/subagents.ts` の `appendToAgent` | `$.session.append({ message: { type: "user", content: [{ type: "text", text: "ユーザから (ccmsg 経由):\n" + text }] }, agentId })` |
| agent | engine | 次リクエストで直前の `tool_result` と同じ user message の text block として読み込む（DR-0039 §6） |

- 報告時刻の 2 回の送信は、実 daemon の `daemon.log` に `agent-input -> 7c8b0b3a… a0f97ceb…: appended` として記録されていた（08:19:58.808Z、08:20:48.957Z）。双方とも subagent の transcript に行が存在し、後続で subagent のリクエスト（`api-request-blob`）と応答が続いていた。**メッセージ自体は agent に到達しており**、問題は表示のみ

### 2. transcript に残る行

subagent の transcript（`subagents/agent-a0f97ceb….jsonl`）に送信 1 回あたり 1 行が記録される:

| field | 値 |
|---|---|
| `type` | `"user"` |
| `isMeta` | `true` |
| `isSidechain` | `true` |
| `agentId` | subagent の id |
| `parentUuid` | 非 null（直前行） |
| `promptId` | 文字列 |
| `origin` | `{ kind: "plugin", name: "ccmsg-v1" }`（`name` はインストール済み plugin 名） |
| `promptSource` | なし |
| `message.content` | text block 1 件の配列。text は `ユーザから (ccmsg 経由):`、改行、本文 |

- 行位置は subagent が実行中の `tool_use` 行と `tool_result` 行の間（2 回とも）。`timestamp` は daemon の `appended` ログの 3〜12 ms 前
- 親セッションの transcript（`7c8b0b3a….jsonl`）には印文字列 0 件。**親セッション側には行が残らない**
- 同一形式（`isMeta`、`origin.kind: "plugin"`、text block 1 件）の行は、ccmsg 自身の案内（`このセッションでは ccmsg が使える` 始まり）、他 plugin の注入、`ccmsg:<sid> から:` 始まりの行（11-08・11-09 の 4 行。書き込み元バージョン・経路は未確認。現行 `agent.send` は `$.session.send` を使用し、[2026-11-10-session-append-vs-send](2026-11-10-session-append-vs-send.md) では `origin` が `coordinator`）にも存在する。個人面 subagent transcript で `origin.kind === "plugin"` の行は 5 ファイル計 11 行あり、ユーザ印で始まるのは上記 2 行のみ

### 3. TL 側の扱い（原因）

- webui の `classifyUserMessage`（`transcript-model.ts`）がこの行を `unknown-array` に分類していた（`promptSource` が `"system"` でなく、content が `tool_result` を含まない配列で、長さ 1 の text block が中断印にも skill 前置きにも一致しないため）。`unknown-array` はユーザ発言種別（`isUserSpeechKind`）ではないため `classifyBoundaryLine` が null を返し、tool・thinking を畳む fold group 内に `SystemMessageFold`（`▶ 時刻 unknown-array`）として配置される
- 行が `tool_use` と `tool_result` の間に位置するため、その tool を畳んだ fold group の中に沈む。fold group は既定で閉じているため吹き出しにならず、展開しない限り見えない
- セッション本体への prompt 行は `origin: { kind: "human" }`、`promptSource: "typed"`、content 文字列であり、`user-prompt` として fold 外の右寄せ吹き出し（`UserPromptBubble`、`.tl-bubble-right`）になる。分岐するのは `classifyUserMessage` の分類のみであり、`user-prompt` になれば同一の吹き出しコンポーネントを通る
- daemon の `classifyUserInputRow`（`session-user-input.ts`）は `isSidechain` 行を冒頭で除外しており、そもそもセッション本体 jsonl のみ流すため本件とは無関係

### 4. 送信直後の表示

- セッション本体送信時にも楽観的描画（transcript 行到達前の先行表示）はない。TL へ現れるのは、module の `transcript_push` を契機に daemon が jsonl 追記分を読み取り（DR-0045）、`ev:"transcript"` で配信した時点
- agent TL は live push を購読していなかった（DR-0025 §4 / §8、`useLiveTailSubscription.ts` は agent TL で購読しない）。daemon は `transcript_push` で `agent_id` 付きの行も受信するが、relay 待機キューへ入れていたのは `agent_id` なしの行のみ（`server.ts`）。agent TL が新行を読むのはオープン時・別セッションからの復帰時・再接続時の追いつきと手動「更新」のみだった
- `$.session.append` 返却時点では jsonl へ未書き込みであり、200 ms 以内に書き込まれる（[2026-10-28-session-append-vs-jsonl](2026-10-28-session-append-vs-jsonl.md) §3、append 全般の観測）。そのため `appended` 返却直後に webui が agent transcript を再読込しても行を取り逃し得る

### 5. 「どこにも表示されない」原因のまとめ

以下の 2 要因が重なっていた:

1. **分類**: agent TL を再読込しても、送信文が `unknown-array` の system 行として閉じた fold group 内へ沈み、ユーザ吹き出しにならない（3）
2. **live push の不在**: agent TL は送信後に自動伸長しないため、送信直後には行自体が届かない（4）。この調査後、agent TL でも表示中は対象 agent transcript を購読し、agent 行の push を契機に daemon が読んで届けるよう改善した（DR-0025 §4 / §6）

親セッションの TL には該当行自体が transcript に存在しないため表示されない（2）。

## 実用的な示唆

- (1) は webui の分類修正で解決した: `classifyUserMessage` で、`isMeta` かつ `origin.kind === "plugin"` で text block 1 件の行のうち、先頭が印行＋改行で始まるものを `user-prompt` と判定し、`parseTranscriptLine` で印以降の本文のみを text segment として抽出する。ユーザ文の識別根拠は先頭印のみのため、印文字列を protocol の `AGENT_APPEND_MARK` に定義し webui から参照する。module 側 `agentMessage` が同じ印を付与することは hooks テストで固定した（module ソースはリテラル維持。import 化にはバンドル再構築が必要）
- (2) は webui 側だけでは確実に解決できない。送信直後に表示するには daemon が agent 行の push を受けて jsonl 書き込み完了を待ってから agent TL へ配信する経路が必要（DR-0025 §8 の変更）。webui が `appended` 後に単純再読込すると書き込み前に読んで取り逃し得る
- 未到達時は従来どおり入力欄に理由を表示して入力文を保持する（`agent-input.ts` の `not_delivered` / `unconfirmed` / `failed`）。本件では変更していない

## 検証の詳細

### 実データ確認結果

| 確認項目 | 結果 |
|---|---|
| 報告時刻の送信が daemon に届き module が追加したか | `daemon.log` に `appended` 2 件（08:19:58.808Z、08:20:48.957Z） |
| subagent transcript に行が存在するか | 2 件（`timestamp`: 08:19:58.796Z、08:20:48.954Z） |
| 行の構造 | §2 の表と一致（2/2） |
| 親セッション transcript に行が存在するか | 印文字列 0 件 |
| 送信後に agent が読んだか | 2 件とも後続で subagent のリクエストと応答が続いた |
| 同形式で印のない行 | 個人面 subagent transcript の `origin.kind === "plugin"` 11 行のうち 9 行（ccmsg の `ccmsg:<sid> から:` 4 行、他 plugin 5 行） |

### 分類確認

実 transcript と同形式の行を修正前の `parseTranscriptLine` に通した結果: `userMessageKind: "unknown-array"`、segment は印行を含む text 1 件、`classifyBoundaryLine` は null。

### DOM テスト（`timeline-agent-person-message.dom.test.ts`）

agent TL を開き、`spawn prompt` → `Bash tool_use` → ユーザ文行 → `tool_result` → 応答の順で返却した。

| テスト | 修正前 | 修正後 |
|---|---|---|
| ユーザ文が右寄せ吹き出しに本文のみで表示される | fail（吹き出しなし） | pass |
| 吹き出しがセッション本体 prompt と同一 class・同一本文描画 | fail（吹き出しなし） | pass |
| 印で始まらない plugin 行（`ccmsg:<sid> から:`）は吹き出しにならない | pass | pass |

### 未検証

- 実ブラウザおよび隔離 daemon での表示確認（DOM テストのみで確認）
- in-process teammate へ append した際の行形式（観測したのは subagent 2 行のみ。teammate TL でも同一分類になる見込みだが未確認）
- `appended` 応答と agent jsonl への行書き込みの前後関係（agent 宛て append 単独での実測なし。200 ms は main / subagent 全般の観測）
