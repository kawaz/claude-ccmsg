---
title: 詰まった翻訳が後続の翻訳を最大 240 s 止め、webui から取り消せない
status: open
category: design
created: 2026-10-18T18:25:44+09:00
origin: 自リポ TODO
---

# 詰まった翻訳が後続の翻訳を最大 240 s 止め、webui から取り消せない

## 概要

daemon の翻訳サービス (`packages/daemon/src/translate-helper.ts`) は、helper へ 1 件ずつ直列に request を送る (`sendChain`)。詰まった request は watchdog 期限 (60s + 1s / 100 文字、上限 240s) で helper を kill して回復する仕組みだが、期限までは後続の翻訳 (webui が段落ごとに送る op) がすべてブロックされる。

### 発生している問題

- **詰まりの実在**: 14.7k 文字の 1 段落が推論を約 2 分で停止したまま 12 分返らなかった ([2026-07-17-macos-translation-poc.md](../findings/2026-07-17-macos-translation-poc.md)、2026-10-18)。
- **期限短縮の制約**: OS 側の文章解析が on-device モデルを占有している間は 1 文でも最大 30.6s 待たされ、外部からは待ちと詰まりを区別できない ([DR-0023](../decisions/DR-0023-daemon-local-translation.md) §7)。
- **キャンセル手段の欠如**: webui から送信済みの translate op を取り消せない。fold を閉じたり別セッションへ移ったりしても不要な翻訳が待ち行列に残り、helper の処理時間を消費し続ける。

## 論点 (いずれも未検証)

- **op のキャンセル**: protocol に cancel を追加する、または WS 切断・要求世代で破棄すれば、helper 送信前の待機 request を間引ける (送信済みのものは helper を kill しないと止まらない)。
- **待ち行列の優先度制御**: 長い段落を後回しにする・短い段落を先に処理する等で、後続へのブロッキングを減らす。
- **長文の事前分割**: 詰まりやすい長さ (数千文字以上) の段落を helper 送信前に分割する (文脈が途切れるトレードオフあり)。

採否は裏取りしてから決定する。

## 関連

- [2026-10-18-translate-watchdog-vs-os-model-contention.md](./archive/2026-10-18-translate-watchdog-vs-os-model-contention.md) (watchdog 期限の再設計)
- [DR-0023](../decisions/DR-0023-daemon-local-translation.md) §5・§7
