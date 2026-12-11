# deferred の tool の説明と schema は transcript に記録され、module を新しくしても同じ会話では古いまま使われる

- 日付: 2026-12-11
- 観測元: 利用側のセッション (別の config dir、Claude Code 2.1.345) の transcript を読み取りだけで確かめた

## 現象

tool `session` の引数名を `sid` から `session_id` に変えた版 (protocol 2.45) の後、そのセッションは module を新しくした (watch の `message.match` の登録が通り、`session_id` を渡した restart も通った) のに、ToolSearch で `select:mcp__ccmsg-v1__session` を読み込み直しても、説明・例文・parameters の schema は `sid` の形のままだった。

## 観測

- transcript には `type: "attachment"`、`attachment.type: "deferred_tools_record"` の行があり、`attachment.entries` に、ToolSearch で読み込んだ tool の `name`・`description` (と schema) がそのまま入っていた。最初の記録 (module が古い版の時) の `mcp__ccmsg-v1__session` の説明は `sid` の形だった
- module を新しくした後の記録の行は `entries` が空 (新しく読み込んだ tool が無い) で、`toolInputCopies` だけを持っていた
- module を新しくした後の API の request の形の行 (`api-request-shape`) でも、`mcp__ccmsg-v1__session` の説明は `sid` の形、`mcp__ccmsg-v1__watch` の説明は `notify` を含む古い形だった

## 結論

Claude Code は、deferred の tool を ToolSearch で読み込んだ時の説明と schema を会話 (transcript) に記録し、同じ会話の以後の request ではその記録を使う。module が新しい schema で tool を登録し直しても、同じ会話では古い説明と schema が model に渡り続ける (resume をまたいでも同じ)。ToolSearch で読み込み直しても置き換わらない。

## 影響

- tool の入力の形を変えた版を出すと、既に動いている会話では、model は古い説明どおりに呼び、module の新しい検査で断られる。断りの文が正しい形を示さないと、model は正しい形に辿り着けない
- 「tool の schema と daemon が受ける形がずれる」ことは、出荷物の中では起きない (module の tool の schema は protocol の valibot の schema から作っている、`hooks/tool-input-schemas.ts`)。ずれは、会話に記録された古い説明と、今の module の間で起きる

## 未確認

- `/clear` や compaction の後に記録が捨てられるか
- 新しいセッションでは今の module の説明が記録されること (起動し直したセッションで確かめる)
