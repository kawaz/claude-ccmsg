# webui 全体設計 (状態 / 描画 / レイアウト / URL / 永続化 / 通信)

- Status: **Draft**。状態層と action の読み替えは [DR-0032](../decisions/DR-0032-repo-split-protocol-first.md) §2.1 で裁定済み。未確定事項は §9。実装着手は DR-0032 確定と §9 の後とし、本文書はその時点で新 webui リポ向けに再構成する
- 関係 DR: DR-0032 (リポ分離、webui は別リポの静的サイト)。DR-0004 §2 (WS 同一プロトコル) は不変
- 一次資料: 現状のコンポーネントツリー実測 (2026-09-05、[QUESTIONS.md](../QUESTIONS.md) 起票時の調査)、`packages/webui/src/client/` の実装

## 1. なぜ全体設計を書き直すか

現状の webui は、店舗 (room 一覧 + room view) だった時期の構造のまま workspace (セッション一覧 / Timeline / Files / Status / 検索 / usage) へ拡張されたため、層の境界が無いまま機能が積み上がっている。症状として以下が観測されている。

- **無関係な component の再レンダー**: store が単一の `AppState` を丸ごと差し替え、購読に selector が無い (`useStoreState` = 全 action で全購読者を再レンダー)。App がルートで全状態を購読し props で配るため、どの action でもツリー全体が再レンダーされる。
- **画面幅による DOM 構造の分岐**: 720px の閾値を CSS と JS の双方が持ち、同一概念 (サイドバー幅、フォームの親) が幅によって別要素・別キーになる箇所が残る。
- **layout の都合がドメイン状態へ漏出**: `sidebarOpen` のような描画都合の値が、ドメイン状態 (rooms / peers / sessions) と同じ store・同じ reducer に同居している。
- **単一ファイルの肥大化**: `Timeline.tsx` が 4900 行、`store.ts` が 1300 行、`ws.ts` が 1060 行に達している。

根本原因は「状態の粒度」と「層の責務」が未定義であることにあるため、個別修正ではなく層構造を先に定義する。

## 2. 層と責務

```mermaid
flowchart TD
    Components["Components (Preact) - signal を読み、intent を呼ぶ"]
    Intents["Intents - ユーザ操作の意味単位 (selectSession / post 等)"]
    State["State (signals) - 独立に変わる単位ごとの signal + computed"]
    Transport["Transport (ws.ts) - WS 通信・受信イベントを state へ反映"]
    Navigation["Navigation (locator / sidebar-url) - URL と state の双方向同期"]
    Persistence["Persistence (storage.ts) - state と storage の永続化同期"]

    Components -->|"ユーザ操作"| Intents
    State -.->|"signal 購読"| Components
    Intents -->|"状態更新"| State
    Intents -->|"送信"| Transport
    Intents -->|"遷移"| Navigation
    Transport -->|"受信イベント反映"| State
    Navigation <-->|"URL / state 同期"| State
    Persistence <-->|"effect 追随・復元"| State
```

| 層 | 責務 | 持ってはいけないもの |
|---|---|---|
| **Transport** (`ws.ts`) | WS 接続・再接続・hello・request/response 相関、受信イベントを **state への書き込み**へ変換 | 描画の知識、URL の知識 |
| **State** | ドメイン状態を **独立に変わる単位ごとの signal** で保持。派生値は `computed` | 副作用 (送信 / storage / DOM) |
| **Navigation** | URL (path + `sb.*`) と state (`locator`, `sidebar`) の双方向同期、history の push / replace 判断 | ドメイン状態の直接変更 (選択変更は intent 経由) |
| **Persistence** | 値の永続化 3 分類 (§6) と復元。state の signal に `effect` で追随 | ドメイン知識 |
| **Intents** | ユーザ操作の意味単位 (「セッションを選ぶ」「投稿する」「パネルを開く」)。state 更新・transport 送信・navigation を**ここで束ねる** | JSX |
| **Components** | signal を読んで描画し、イベントでは intent を呼ぶだけ | store 構造に依存した組み立て処理、URL 組み立て |

「サーバイベントと UI 操作が同じ形式に乗る」(DR-0005 §1、kawaz 要求) は維持する。サーバイベントは Transport が、UI 操作は Intents が、いずれも **state への書き込み関数**を呼ぶ形に揃える。型付き action + 単一 reducer という器が粒度問題 (全体が 1 つの値になる問題) を生んでいたため、**更新関数 = action** と読み替える (関数名が action 名、引数が payload となり、reducer の switch は消える)。

## 3. State: signal の単位

`@preact/signals` を採用する (候補比較は QUESTIONS の WA-Q1)。**単位の決め方**は「同じタイミングで一緒に変わり、一緒に読まれる」ものを 1 signal にまとめ、独立に変わるものを同居させないこと。

現在の `AppState` (39 フィールド) の振り分け:

| 群 | signal | 変わる契機 |
|---|---|---|
| 接続 | `connStatus`, `daemonInfo`, `versionMismatch` | hello / 切断 |
| 能力 | `capabilities` = {translator, terminalGatewayUrl, llmUsage, llmStats, llmStatus, sandbox, fork} | hello 直後の 1 回 |
| セッション一覧 | `peers`, `agents`, `sessionErrors`, `llmRequests`, `sessionBookmarks` | それぞれ別の push / ポーリング |
| room (読み取り専用) | `rooms` (`Map<id, RoomState>`)、`roomList` | 一覧取得 (`rooms`) / room ログ取得 (`room_history`) |
| 現在地 | `locator` = {view, sid, roomId, tab, mid, agent, unknownPath, missingTarget} | Navigation |
| サイドバー | `sidebar` (= `sb.*` の URL 状態)、`sidebarPanel` (フォームパネルの開閉、URL に載せない) | Navigation (`sidebar`)、サイドバー自身 (`sidebarPanel`) |
| セッション別 | `sessionTrees` (`Map<sid, tree>`)、`sessionStatuses` (`Map<sid, status>`) | transcript / status 購読 |
| 表示設定 | `peerSortKey`, `usageTab`, `usagePeriod`, `usageDays` | ユーザ操作 (永続) |
| レイアウト | `sidebarOpen`, 各ペイン幅 | ユーザ操作 (永続、§6) |

規約:

- **Map / Set を持つ signal の要素単位化**: `sessionTrees` のように sid ごとに独立して変化・参照されるものは `Map<sid, Signal<tree>>` とし、1 セッションの更新が他セッションの Timeline に波及しないようにする (`rooms` も同様)。
- **派生値は `computed`**: 現在のセッションの tree やセクション分けした一覧などは `computed` で定義し、component 内で毎回組み立てない。
- **レイアウト値のモジュール分離**: レイアウト値は state 層に置くが、永続化分類が異なるためドメイン signal とは別モジュール (`layout-state.ts`) に分ける (§6)。

## 4. 描画: component の規約

- **必要な signal のみ購読**: component は `useApp()` から state を受け取り、必要な signal だけを読む。App から props で state を配る形は廃止し、App は骨格 (`Topbar` / `Layout` / `Footer`) の配置のみ担う。
- **signal の直接埋め込み**: JSX 内で `signal.value` ではなく `signal` をそのまま置ける箇所 (テキスト・属性) はそうする (`@preact/signals` がテキストノードを直接更新するため component の再レンダー自体が起きない)。
- **入力欄のローカル状態保持**: 入力欄は自身の状態を自分で持つ (uncontrolled または local signal)。親の再レンダーで `value` を書き戻さない (IME 変換中の破壊を防ぐ)。下書き永続化は Persistence が local signal に追随して行う。
- **大きな list の要素分割**: Timeline の行や一覧の行は「要素ごとの component + 要素単位の signal」とし、1 行の更新が他行へ波及しないようにする。
- **`memo` / `useMemo` の非採用**: signal 化で不要になるものとして扱い、新規には追加しない。
- **JS は幅 (breakpoint) を持たない**: 縦横や表示切替は CSS が決定し、JS で軸が必要なときは `getComputedStyle` から読む (`pane-axis.ts` / `layout-mode.ts` の方式)。

## 5. レイアウト

- **単一の DOM 骨格**: `App = Topbar + Layout(Sidebar | main) + Footer` とし、Sidebar 内部は `SidebarPanes(Lists | Splitter | Form) + SidebarSplitter` とする。画面幅による違いは CSS のみで表現する (PC: main は残り幅 / スマホ: main は viewport 幅で Layout が横スクロール + スナップ)。
- **絶対配置の限定**: `position: fixed / absolute` はレイアウトに参加しない装飾・浮遊要素に限る — composer の FAB とパネル、パネル入力欄の左上つまみ、lightbox、Timeline 右端つまみ、スプリッターの当たり判定拡張、cache ring の重ね描き。**ペインや列の配置には使わない**。
- **下部パネル入力欄のリサイズ**: パネルは画面下端に付くため、入力欄は右下 (ブラウザ組み込みの `resize`) に加えて左上のつまみでも高さを変えられる。つまみは入力欄内側角の小さな斜線とし、上端を掴んだ点に合わせて上端のみ動かす (下端は固定、手動移動したパネルは伸びた分だけ上へずらす)。高さは組み込み `resize` と同じく入力欄の inline style に書き、双方のつまみで同じ高さを操作する。
- **スプリッターの責務分離**: `PaneSplitter` はドラッグの配管のみ担当し、呼び出し側で「位置 → 一覧側のサイズ」へ変換する (`pane-axis.ts`)。下限は `PANE_MIN_PX`、上限はコンテナ幅から導出する。
- **z-index の集約**: 用途別トークン (`--z-composer` 等) に集約し、リテラルを散らさない。

## 6. 永続化の 3 分類

| 分類 | 例 | 保存先 | 読み込み順 |
|---|---|---|---|
| 窓ごと | `sidebarOpen` | `sessionStorage` のみ | 新しいタブでは既定値に戻る |
| レイアウト寸法 | 各ペイン幅 / 高さ / 比率 | `sessionStorage` + `localStorage` の両方へ書く | session → local → 既定値 |
| 内容 | 下書き、ブックマーク、表示設定 | `localStorage` | `localStorage` |

URL に載せる項目 (path と `sb.*`) は [webui-url-grammar.md](./webui-url-grammar.md) を正本とする。共有や戻る/進むの対象は URL、その窓や個人の好みは storage へと分離する。

## 7. Transport と再接続

- **イベント単位のピンポイント更新**: 受信イベントは種類ごとに対応する signal のみ更新する (`ev:agents` → `agents`、`ev:llm_requests` → `llmRequests`、transcript push → 該当 sid の tree signal)。
- **再接続時の差分維持**: 再接続時の再取得も同じ経路を通り、**全状態を作り直さない** (`onOpen` で全 signal を一斉に書き換えると全体再レンダーの引き金になる、§1 の症状の 1 つ)。
- **差分判定の分担**: 差分判定は daemon 側が担う (`peers` の compare key、`agents` の stableKey)。webui 側は届いた値をそのまま書き込み、同値の再書き込みは signal 側で抑止する (`===` なら購読者へ通知しない)。

## 8. 移行計画

進め方は DR-0032 §2.2 に従い、新 webui を別リポで並走させて画面ごとに移す。本文書の層定義 (§2〜§7) を新 webui の規約とし、段階ごとに「1 イベントあたりの再レンダー component 数」を Preact の debug hook で計測して記録する。Timeline の分割 (行種別ごとの component、fold・検索・自動追随の intent、transcript-model) は別文書 (`timeline-architecture.md`) として起こす。

## 9. 未確定 (新 webui の実装時に統括が決める)

- **signal の要素単位化の範囲**: まず群単位で始め、Timeline 実装の段階で要素単位 signal の適用範囲を判断する。
