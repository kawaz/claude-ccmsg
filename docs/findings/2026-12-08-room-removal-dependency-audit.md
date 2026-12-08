# room の機能の削除の前の依存の棚卸し

- Date: 2026-12-08
- 対象: ccmsg v0.487.0 の `packages/` (protocol・daemon・cli・webui)、`hooks/`、`skills/`、`.claude/`、`README*`、`docs/design/`、`docs/decisions/`、`justfile`、`bin/`、実機の `~/.local/share/ccmsg/rooms/`
- 動機: ユーザの裁定 (2026-12-08)「room 関連の機能は UI とコードを削除する。ディスク上の room ログのファイルは削除せず残す」。削除の前に、[2026-10-13-room-dependencies-before-retirement.md](./2026-10-13-room-dependencies-before-retirement.md) (以下「前回の findings」) の各項目の現状と、削除で壊れる依存を確認する
- 方法:
  - `rg -i room` を上記の対象に対して実行し、各 hit を目視で確認した (英語の一般名詞 "room" (余地の意味) の hit は対象外とした)
  - 前回の findings の識別子ごとに `rg -F -l` を src (test・e2e・bundle を除外) と test に分けて実行した
  - 削除処理の有無を `rg` で確認し、実機のデータを `ls` / `du` / `find -mtime` で数えた
  - ファイルの変更を伴う検証 (bundle の再生成、`just test`) は実施していない

## 判明した事実

- 前回の findings の時点から状況が大きく変化している。DR-0036 段 C (書き込み・配送・storage の削除) は実装済みで、現在 room に残っているのは読み取り専用の閲覧の 3 op (`rooms` / `room_history` / `read`、user role のみ)、それを読む `packages/daemon/src/room-reader.ts`、webui の閲覧 UI、過去の transcript を描画する部分のみ。今回の削除の対象は、主にこの閲覧の残りの部分になる
- 前回の findings の「閲覧用の op は案 A と案 B のどちらにするか」は案 B (読み取り専用のリーダを新設し、session-dump と共有する) で実装済み
- `docs/QUESTIONS.md` の NAV-Q5 (room のメッセージアンカー) は削除済み (`jj diff -r @- --git docs/QUESTIONS.md` で確認)
- 実機データ: `~/.local/share/ccmsg/rooms/` は 396 ファイル、6.5M。30 日以内に更新されたファイルは 0 件 (前回の findings の時点は 98 件)
- 前回の findings に無い新規の依存:
  - **webui のルート `/` が room ビューになっている**: `packages/webui/src/client/locator.ts:127-128` は `/` を `{ view: "room", room: null }` として解釈する。store の初期値も `view: "room"` (`packages/webui/src/client/store.ts:586`)。`packages/webui/src/client/components/RoomView.tsx:31` が「room を選んでください」を表示する。RoomView を削除するとトップページの行き先が無くなる
  - **`packages/daemon/src/session-user-input.ts`** (サイドバーの「最後のユーザ入力」順): u1 の room msg を「ユーザの入力」として数える (8,46,52,69,75,96)
  - **`packages/webui/src/client/transcript-model.ts:1405-1412`**: u1 発の ccmsg room msg を含む行を boundary (ユーザの発話扱い) にする
  - **`SayBubble` / `SayCallBubble` / `TurnRespondingRow`** が `packages/webui/src/client/components/TimelineItem.tsx` (room の描画ファイル) に同居しており、セッションの Timeline が import している (`components/timeline/Timeline.tsx:19`、`components/timeline/TurnResponding.tsx:6`)
  - dump の context の `rooms` 欄 (`packages/daemon/src/session-dump.ts:101-106,146,847-925`)。CLI の出力と test が欄の存在を前提にしている (`packages/cli/test/cli.test.ts:338`)

## 前回の findings の各項目の現状

| 前回の findings の項目 | 現状 | 根拠 |
|---|---|---|
| op `create_room` / `next_room` / `leave` / `invite` / `kick` / `archive_room` / `set_title` | 解消済み (src に無い) | src 0 件。test は「削除済みの op を拒否する」テストのみ (`packages/daemon/test/integration.test.ts:141-147`、`packages/protocol/test/request.test.ts:1158-1164`) |
| op `read` / `room_history` / `rooms` | 残存 (読み取り専用、user role のみ) | `packages/daemon/src/server.ts:3908-3946`、`packages/protocol/src/request-rooms.ts`、`packages/protocol/src/response-rooms.ts` |
| `post` / `reply` の room 宛て経路、CLI の `post rN` | 解消済み | `ROOM_ID_RE` は `room-reader.ts` のみ。CLI は `create-room` / `next-room` / `leave` / `read` / `rooms` が unknown command (`packages/cli/test/cli.test.ts:1074-1078`) |
| stream event `room_cursors`、`since_seq`、recent replay、`sendBacklog` | 解消済み | src 0 件。`since_seq`・`sendBacklog` はコメントにのみ残存 (`packages/webui/src/client/store.ts:542`、`packages/webui/src/client/main.tsx:63`、`packages/daemon/src/http.ts:46`) |
| `ping` の `rooms` | 解消済み | `packages/protocol/src/response-host.ts` には room への言及がコメントのみ |
| `PeerInjector.send` の room 封筒 | 解消済み | `packages/daemon/src/peer-inject.ts` に room の語が 0 件 |
| `refuseOneOnOneWrite` / ErrorCode `not_a_member`・`broadcast_agent_target_required`・`self_reply`・`msg_not_found` | 解消済み | 0 件 |
| ErrorCode `room_not_found` | 残存 | `packages/protocol/src/index.ts:253`、`packages/daemon/src/server.ts:3917,3931` |
| `IDENTITY_OPS` の room 系の行 | 解消済み | `server.ts:2884-` に room の op は無い。`rooms` / `room_history` / `read` は別の一覧 (`server.ts:2902-2904`) に残る |
| `storage.ts`・`appendEvent`・`dedupIndex`・`joinAllBroadcasts`・`msgVisibleTo`・`injectToSessions` | 解消済み (案 B を採用済み) | 0 件。`room-reader.ts` (193 行) が読み取り専用のリーダ |
| dump が `rooms/` を自前で読む | 変化あり: `room-reader` を共有する形になった | `packages/daemon/src/session-dump.ts:40,961-964`、`server.ts:4836` (daemon の reader を渡す) |
| webui Timeline の `useCcmsgBody` が `read` を使用する | 変化なし (場所が `components/timeline/ccmsg.tsx` に移動) | `packages/webui/src/client/components/timeline/ccmsg.tsx:160-211` |
| `classifyCcmsgSendResult` の `other-ccmsg` 分岐 | 変化なし (過去の transcript 用) | `packages/protocol/src/ccmsg-direct-transcript.ts:499-532`、`session-dump.ts`、`transcript-model.ts` |
| session-search の `ADMIN_ID` | 変化なし | `packages/daemon/src/session-search.ts:636-667` (`MsgEventSchema` の entries も参照) |
| webui の RoomCreator / SessionRooms / RoomTitle / RoomComposerFab / rooms-filter | 解消済み | ファイルは無い。古いコメントのみ残存 (`packages/webui/src/client/useDismissOnOutsidePointer.ts:2,38`、`useFabPopup.ts:1,12,22`、`useDraggable.ts:1,509`、`file-search.ts:5`、`cwd-tree.ts:3`、`session-status-view.ts:3`、`session-creator.ts:2`、`components/composer-upload.ts:2`) |
| `CCMSG_DEDUP_WINDOW_MS` | コメントのみ残存 | `packages/protocol/src/version.ts:14` |
| 実機データ | 396 ファイル、6.5M (件数は変化なし)。30 日以内の更新は 0 件 | `ls`・`du -sh`・`find -mtime -30` |

## 層ごとの削除の対象

### protocol

- `packages/protocol/src/request-rooms.ts` (全体: `ReadRequestSchema` / `RoomHistoryRequestSchema` / `RoomsRequestSchema`)
- `packages/protocol/src/response-rooms.ts` (全体: `ReadResponseSchema` / `RoomHistoryResponseSchema` / `RoomSummarySchema` / `RoomsResponseSchema`)
- `packages/protocol/src/request.ts:66-68,145,189-190` (import・re-export・union)
- `packages/protocol/src/response.ts:41-44,130,159-161` (import・re-export・op と reply の対応)
- `packages/protocol/src/index.ts:253` (`ErrorCode.room_not_found`)
- `packages/protocol/src/index.ts:62-64` (`ADMIN_ID`。保持の判断が必要、「裁定が必要な問い」5)
- `packages/protocol/src/storage-event.ts` (全体。ただし `MsgEventSchema` は session-search が参照し、`StorageEvent` は room-reader・webui store が参照する)
- `packages/protocol/src/paths.ts:24,40,166` (`roomsDir`)
- コメントのみ: `response-host.ts:8`、`response-transcripts.ts:7`、`stream-event.ts:6`、`response-sessions.ts:7`、`response-files.ts:7` (いずれも「see response-rooms.ts」。参照先の削除に伴い書き換えが必要)、`config-migration.ts:1`

### daemon

- `packages/daemon/src/room-reader.ts` (全体)
- `packages/daemon/src/server.ts:361` (import)、`:431-433` (`Daemon.rooms`)、`:727` (`createRoomReader`)、`:2902-2904` (op 一覧の `rooms` / `room_history` / `read`)、`:3908-3946` (3 op のハンドラ)、`:4836` (dump に reader を渡す)
- `packages/daemon/src/session-dump.ts`:
  - `RoomKind` / `MemberEvent` / `MsgEvent` の import (5-7)
  - `SessionContextRoom` と context の `rooms` (101-106,146)
  - `DumpOptions.rooms` (179-181)
  - `CanonicalMessage` と `canonicalMessages` / `RoomPostAnswerLineSchema` / `parseResponse` / `canonicalEntry` / `CcmsgFragmentLineSchema` / `parseCcmsgFragment` / `peerEntries` の room 分岐 (232-500 付近)
  - `contextRooms` (846-)
  - room ログの読み込み (961-964)
  - tool_result `{ok,room,mid}` の照合 (1016)
  - `meta.room` の dedup (1202-1204)
  - context の組み立て (1225)
- `packages/daemon/src/session-user-input.ts:8,46,52,69,75,96` (u1 の room msg の検出。判断が必要)
- `packages/daemon/src/session-search.ts:636-667` (task-notification 内の room msg の検索。判断が必要)
- コメントのみ: `packages/daemon/src/http.ts:46` (`sendBacklog`)
- 対象外 (英語の一般名詞の hit、各行を目視で確認済み): `comments.ts`・`op-http.ts`・`sandbox.ts`・`session-launch.ts`・`user-prompt.ts`・`user-message.ts`・`session-wake.ts`・`llm-status.ts`・`llm-stats.ts`・`agent-send.ts`

### CLI

- サブコマンド: 対象なし (既に削除済み。`packages/cli/test/cli.test.ts:1074` が unknown command を確認している)
- help: `packages/cli/src/index.ts:575` (dump の説明の「rooms」)、`:690-691` (「Rooms are read-only…」)、`:704` (`CCMSG_DATA_DIR` の説明の `rooms/<id>.jsonl read-only`)
- 補完の定義: 対象なし。`bin/ccmsg` を含め `rg -i room` で 0 件
- `packages/cli/src/client.ts:52` は一般名詞で対象外

### hooks module / plugin の tool / skill

- `hooks/` のコード: 対象なし (`hooks/prompt-send.ts:29` は一般名詞)。`hooks/register.bundle.js` に `room` の文字列は 0 件 (`rg -c room` で一致なし)
- `skills/ccmsg/SKILL.md`: 対象なし (0 件)
- `.claude/skills/verify/SKILL.md:65` (「room member」の記述)

### Web UI

`packages/webui/src/` 配下。

- コンポーネント (全体を削除する): `client/components/RoomView.tsx` (182 行)、`client/components/RoomList.tsx` (103 行)、`client/components/RoomReadOnlyNote.tsx` (24 行)
- `client/components/MemberChip.tsx` (58 行): 利用元は RoomView と CatalogView (`client/components/CatalogView.tsx:15,26,373-432` の `CATALOG_ROOM`) のみ
- `client/components/TimelineItem.tsx`:
  - room 用: `MemberAvatar`・`bubbleHue`・`issueRepoForRoom`・`filePathCtxForSender`・`MsgItem`・`TimelineItem` (room event の switch、308-354)
  - 保持して別ファイルへ移動するもの: `SayBubble`・`SayCallBubble`・`TurnRespondingRow` (184-306)。セッションの Timeline が使用する
- `client/components/App.tsx:9,33-59,90-92,132-148,216,363-364` (RoomView のルーティング、topbar のタイトル、「このルームはありません」)
- `client/components/Sidebar.tsx:15,141,243,277` (ROOMS 区画)、`client/components/SidebarFold.tsx:1,57`
- `client/components/timeline/ccmsg.tsx:4,74,96,107-211` (`useCcmsgBody` と `read` のキャッシュ)、`:221-424` (`room` prop、`bubbleHue` / `memberLabel` / `MemberAvatar` の room 依存、`#room` の表示 341)
- `client/components/timeline/context.ts:5,117-123` (`rooms` の投影)、`client/components/timeline/Timeline.tsx:309,1795-1796,2025`
- store (`client/store.ts`):
  - `:20-21,104,106-133` (`MemberInfo` / `RoomState` / `View` の `"room"` / `MissingTarget` の `"room"`)
  - `:277-281` (`rooms` / `roomList`)
  - `:386-392` (`currentRoomId`・message anchor)
  - `:560-590` (初期値)
  - `:627-634` (action)
  - `:884-905` (`selectedRoomId` / `newRoom`)
  - `:957-1025` (`applyRoomsLoaded` / `setRoomHistory` / `foldRoomLog`)
  - `:1087-1094` (locator の room 分岐)
  - `:1305-1323` (reducer)
- ws: `client/ws.ts:229-235,1424-1426` (`read` / `rooms` / `roomHistory`)
- URL:
  - `client/locator.ts:67,127-128,145-150,261-270` (`/r/…`、ルートの `view: "room"`、`anchorId` / `messageHref` / `roomHref`)
  - `client/navigation.ts:206-212,268-278,422`
  - `client/sidebar-panes.ts:49,171-172`
  - `client/issue-ref.ts:67-113` (`rNmM` から `/r/rN/mM` へのリンク)
  - `client/utils.ts:1428-1464` (タブのタイトル)
- utils: `client/utils.ts:31,167-214` (`memberLabel` / `activeRoomsSorted` / `splitRoomsByArchived` / `splitRoomsByKind`)、`:236-243` (`isMemberConnected`、利用元は MemberChip)
- CSS (`public/app.css`):
  - room 専用: `#room-view`・`#room-list`・`#room-list-1on1`・`#room-list-archived`・`#sidebar-rooms` (728 付近)・`.room-*` (header / header-top / title / meta / kind-badge / archived / archived-badge / history-status / list-status / readonly-note)
  - 利用元が 0 件で既に使用されていない: `.new-room-btn`・`.new-room-form`・`.new-room-cancel-btn`・`.new-room-confirm-btn`
  - `.msg-anchor` は TimelineItem のみが使用する。`.msg-user`・`.msg-to` は `timeline/ccmsg.tsx` と共有のため保持する
  - コメント: 302・487・657・723
- コメントのみ: `client/components/timeline-autoscroll.ts:3-30` (ファイル自体は `client/components/timeline/useFilterScroll.ts` が使用するため保持する)、`client/filepath-linker.tsx:3,237,261`、`client/components/timeline/actions.tsx:111` (dump の説明の「rooms」)、`client/components/timeline/agents.tsx:91`、`client/components/SessionView.tsx:3`、`client/components/SessionSearchPanel.tsx:66`、`client/components/timeline/useTranscriptModel.ts:111`、`client/components/timeline/useTranscriptLoader.ts:171`

### テスト

room 専用 (削除する、または大きく修正する):

- daemon:
  - `packages/daemon/test/room-reader.test.ts` (room の hit 67 件)
  - `packages/daemon/test/room-ops.test.ts` (53 件)
  - `packages/daemon/test/session-dump.test.ts` の room 部分 (41,74,168-204,677-796,825,898-904,1180)
  - `packages/daemon/test/integration.test.ts` の room 部分
  - `packages/daemon/test/http-transport.test.ts:345-390` (`rooms` の往復)
- protocol:
  - `packages/protocol/test/request.test.ts`・`response.test.ts` の room 系
  - `packages/protocol/test/storage-event.test.ts`
  - `packages/protocol/test/transcript-rows.ts:149-175` (`roomLog` / `memberRow` / `msgRow`。利用元は room-ops・session-dump・integration・http-transport・room-reader の各 test)
- webui (`packages/webui/test/`):
  - `room-view.dom.test.ts` (58 件)、`room-readonly-note.test.ts` (20 件)、`store.test.ts` (158 件)、`utils.test.ts` (50 件)、`navigation.test.ts` (25 件)、`sidebar-folds.dom.test.ts` (22 件)、`ws.test.ts` (17 件)、`locator.test.ts` (9 件)、`issue-ref.test.ts` (4 件)
  - `app.test.ts:307-334` (`/r/r1` を既知の path とする)
  - `sidebar-panes.test.ts:99,224-228`
  - `tabs.test.ts:129-136` (`room-list-normal`)
  - `sidebar-url.test.ts:99,106` (`/r/room-1`)

room の op を道具として使用しているのみ (別の op に差し替える):

- `packages/cli/test/client-correlation.test.ts:49-57,109-114` (`room_history` を相関の確認に使用)
- `packages/daemon/test/request-correlation.test.ts:46` (`read` をエラーを起こす道具に使用)
- `packages/protocol/test/frame.test.ts:20-45,84` (`read` の返事を例に使用)
- `packages/webui/test/ccmsg-alias-href.dom.test.ts:42-47`・`packages/webui/test/ccmsg-bubble-overflow.dom.test.ts:66-71` (CcmsgBubble の `room` prop)
- `Paths.roomsDir` を組み立てているもの: `packages/daemon/test/helpers.ts:51,241`、`packages/daemon/test/user-prompt.test.ts:594`、`packages/daemon/test/agents.test.ts:141`、`packages/daemon/test/peers-from-transcript.test.ts:429`、`packages/daemon/test/llm-events-relay.test.ts:59`、`packages/webui/e2e/harness.ts:101`、`packages/protocol/test/paths.test.ts:21`

削除後に追加が必要なもの: `packages/daemon/test/integration.test.ts:141-147` と `packages/protocol/test/request.test.ts:1158-1164` の「削除済みの op を拒否する」一覧へ `rooms` / `room_history` / `read` を追加する (削除の検証)。

e2e (`read-fold`・`comment-reply`・`pane-hide` ほか) と残りの 1 件のみの hit は一般名詞で対象外。

### docs

- `README.md:80,95`、`README-ja.md:80,95`
- `docs/design/webui-url-grammar.md:61,77-79,133` (`/` の「ルーム未選択」、`/r/…`)
- `docs/design/webui-architecture.md:9,13,61-62,70`
- `docs/design/protocol-package.md:66,74,114,158-162,176`
- `docs/TESTING.md:31` (transcript / room の行ビルダー)
- `.claude/skills/verify/SKILL.md:65`
- 未完了の issue:
  - `docs/issue/2026-09-19-replace-chat-refs-with-quotes.md` (`ccmsg read` で room ログを解決する前提。CLI の `read` は既に無い)
  - `docs/issue/2026-09-07-multi-host-cluster.md:32,41,56` (クラスタ横断の room)
  - `docs/issue/2026-08-20-timeline-message-hover-toolbar.md:52` (r135 への出典参照)
- DR は「更新が必要な DR」を参照

## room 以外からの依存 (削除で壊れるもの)

| 機能 | 依存の内容 | 根拠 | 削除時の影響 |
|---|---|---|---|
| webui のトップページ `/` | `view: "room"` (room 未選択) として表示する | `packages/webui/src/client/locator.ts:127-128`、`store.ts:586`、`components/App.tsx:363`、`components/RoomView.tsx:31` | 行き先が無くなる。代替の画面の決定が必要 |
| セッションの Timeline の過去の room msg | (a) `read` で全文を取得し、切り詰められた本文を差し替える<br>(b) `AppState.rooms` から配色 (`bubbleHue`)・名前 (`memberLabel`)・アバター・filepath を解決する | `components/timeline/ccmsg.tsx:160-279`、`components/timeline/Timeline.tsx:309,2025` | (a) 切り詰められた本文がそのまま表示される<br>(b) 無彩色・member id の表示へフォールバックする。ただし `rooms` は ROOMS 区画を開いた時のみ取得されるため、現在も通常は未解決の状態 (`store.ts:278-281`、`applyRoomsLoaded`) |
| 本文中の `rNmM` のリンク | `/r/rN/mM` へのリンクを張る | `packages/webui/src/client/issue-ref.ts:72-113` | リンク先が 404 (UnknownPath) になる |
| dump (`ccmsg dump`・webui の dump) | (a) 過去の transcript 内の room msg を room ログの本文で復元する<br>(b) context の `rooms` 欄 | `packages/daemon/src/session-dump.ts:391-500,961-1016,1225` | (a) room-reader を削除すると、過去の room msg は dump から欠落する (`peerEntries` 内で `canonical.get(key)` が見つからない場合は何も出力しない)<br>(b) 欄の削除は dump の出力形式の変更 |
| サイドバーのセッションの並び順 | u1 の room msg を「ユーザの入力」として数える | `packages/daemon/src/session-user-input.ts:8,46-96` | 新規の room 配送は無いため、影響するのは過去の transcript の再読込時のみ |
| セッション内検索 | task-notification 内の room msg を user / agent の発話として検索する (`ADMIN_ID`、`MsgEventSchema`) | `packages/daemon/src/session-search.ts:636-667` | `storage-event.ts` を全削除すると型参照が壊れる |
| Timeline の boundary | u1 発の room msg を含む行を単独の吹き出しにする | `packages/webui/src/client/transcript-model.ts:1405-1412` (リテラル `"u1"`) | room のコードとは独立しており、削除しなければ影響なし |
| セッションの Timeline の say / 応答中の行 | `SayBubble`・`SayCallBubble`・`TurnRespondingRow` が `TimelineItem.tsx` にある | `components/timeline/Timeline.tsx:19`、`components/timeline/TurnResponding.tsx:6` | ファイルごと削除すると壊れる (移動が必要) |
| CatalogView | `MemberChip` と `CATALOG_ROOM` を見本として表示する | `components/CatalogView.tsx:373-432` | 見本の削除が必要 |
| サイドバーの高さ | `SIDEBAR_LIST_DEFAULT_PX` 等の根拠が ROOMS の見出しを含む | `packages/webui/src/client/sidebar-panes.ts:49`、DR-0043 の 274 行目 | 値の見直しが必要 (実機で確認する) |
| 過去の transcript の直送判定 | `classifyCcmsgSendResult` の `other-ccmsg`、`ROOM_REPLY_LINE_RE` | `packages/protocol/src/ccmsg-direct-transcript.ts:180-197,499-532` | room のファイルとは独立。過去の transcript の描画のため保持を推奨 |

room の仕組みを共有していないことを確認したもの:

- `send` (直送): `packages/daemon/src/send-message.ts`・`peer-inject.ts`・`mid-issuer.ts` に room の語が 0 件
- コメント: `packages/daemon/src/comments.ts` の 3 件は一般名詞 (278,280,1948)
- 通知・say の既読: 既読は `<stateDir>/say-read.json` (`packages/protocol/src/paths.ts:8,70,176`) であり、`rooms/` を使用していない。`StorageEvent` の `say` / `say_read` は 1on1 room ログの描画にのみ使用されている (`components/TimelineItem.tsx:323`)
- 履歴 (ブラウザの履歴): room の分岐は `navigation.ts` の missing 判定と `locator.ts` の room view のみ
- `packages/daemon/src/mtime-cache.ts`: `workflow-drilldown.ts`・`workspace-folders.ts`・`session-status.ts` も使用しているため保持する

## ログのファイルを残すために保持するもの

- 削除処理の有無: `rooms/` を削除する処理は無い。`rg -n "(rmSync|\.rm\(|unlink|rmdir)" daemon/src protocol/src cli/src` の対象は agy・trace・userscript・comments・prompt-queue・project-auto-mode・peer-inject・op-http・session-begin・config-migration のみで、いずれも `rooms/` ではない。`packages/protocol/src/config-migration.ts` が移動するのは `config.json` / `allowed-origins.json` のみ (`MIGRATED_CONFIG_FILES`)
- 起動時の scan・truncate: 現在は無い (`packages/daemon/src/room-reader.ts:10-11` に「the file is never written back」と明記されている。DR-0002 の 99 行目の torn line の退避と truncate は現在の実装と一致しない)
- 保持が必要なもの: `dataDir` の解決 (`packages/protocol/src/paths.ts:161-183`、`dumps` と共有) のみ。`roomsDir` を `Paths` から削除してもファイルは残る
- 提案: 削除後に `CCMSG_DATA_DIR` 配下を整理する処理や未知のファイルを掃除する処理を将来追加しないよう、DR に「`rooms/` は daemon が触らない」と明記するのが妥当
- 実機の状態: `~/.local/share/ccmsg/` の内容は `dumps`、`rooms` (396 ファイル、6.5M)、`webhook-llm-gateway.token`

## 版と互換

- `PROTOCOL_VERSION` は `{ major: 2, minor: 38 }` (`packages/protocol/src/protocol-version.ts:40`)。定義のコメントに「A change that only the webui reads does not move it」と記載されている。3 op は user role (webui) 専用 (`packages/daemon/src/server.ts:3909-3941`)
- `just check-protocol-bumped` (`justfile:305-328`) は hooks の bundle が変化した場合のみ bump を要求する。bundle に `room` の文字列は 0 件のため、room のスキーマ・`ErrorCode.room_not_found`・`ADMIN_ID` を削除しても bundle は変化しない見込み。**未検証**: bundle を実際に再生成した差分は確認していない
- 結論: 版の bump は不要の見込み。CLI は plugin と同時に入れ替わるため、旧 CLI の問題も無い (CLI は既に room の op を送らない)
- 旧版の webui (リロード前のタブ) は `rooms` / `room_history` / `read` を送り、未知の op として bad_request が返る。webui の bundle は daemon が配信しており、version-guard がリロードを促すため、影響はリロードまでの間の ROOMS 区画と Timeline の全文取得の失敗のみ (`components/timeline/ccmsg.tsx:269` の「本文を取得できません」の表示)。**未検証**: 旧 bundle での実機の確認はしていない
- 旧版の module は room の op を使用しないため影響なし

## 削除の順序の案

各段で `just test` が通る単位に分割する (各段の `just test` の成否は未検証)。

1. **R1 webui の閲覧 UI を削除する** (daemon の op は残す)
   - 先に `SayBubble` / `SayCallBubble` / `TurnRespondingRow` を `TimelineItem.tsx` から別ファイルへ移動する
   - RoomView / RoomList / RoomReadOnlyNote / MemberChip、ROOMS 区画、`/r/…` のルーティング、store の `rooms` / `roomList` / `currentRoomId`、`View` の `"room"`、ws の `rooms` / `roomHistory`、CSS、CatalogView の見本を削除する
   - `/` の行き先を問い 1 の裁定に合わせる
   - `issue-ref.ts` の `rNmM` のリンクを問い 3 の裁定に合わせる
   - テスト: webui の room 専用テストを削除し、locator / app / sidebar 系を修正する
2. **R2 Timeline の全文取得と room の配色を削除する** (問い 2 の裁定次第で R1 に含める)
   - `useCcmsgBody`・ws の `read`、`ccmsg.tsx` の `room` prop と `bubbleHue` / `memberLabel` の room 依存、`timeline/context.ts` の `rooms`
3. **R3 daemon の op と protocol を削除する**
   - `server.ts` の 3 op、`request-rooms.ts` / `response-rooms.ts`、`ErrorCode.room_not_found`
   - テスト: 道具として使用する側 (client-correlation・request-correlation・frame・http-transport) を別の op に差し替え、「削除済みの op を拒否する」一覧に 3 op を追加する
4. **R4 dump と room-reader を削除する** (問い 4 の裁定次第)
   - `session-dump.ts` の room 分岐と context の `rooms` 欄、`room-reader.ts`、`Daemon.rooms`、`Paths.roomsDir`、`storage-event.ts` のうち不要な部分、`transcript-rows.ts` の room ビルダー
   - CLI の help (`packages/cli/src/index.ts:575,690-691,704`) と webui の dump ボタンの説明 (`components/timeline/actions.tsx:111`)
5. **R5 過去の transcript の読み取りを整理する** (問い 5 の裁定次第。保持する場合は作業なし)
   - `session-user-input.ts`・`session-search.ts`・`transcript-model.ts` の u1、`ADMIN_ID`、`classifyCcmsgSendResult` の `other-ccmsg`
6. **R6 docs**: README、design の 3 文書、`docs/TESTING.md`、verify skill、古いコメントの整理、DR の更新 (「更新が必要な DR」)

R1 と R2 は webui のみの変更で daemon と独立しているため、先行してリリースできる。R3 は R1・R2 の後に実施する (旧 webui が送る op を受ける期間を残すため)。

## 裁定が必要な問い

観察として記載する (起票は別途行う)。

1. **トップページ `/` の行き先**: room ビューを削除した後に何を表示するか (a: 空の案内画面、b: 最後に見ていたセッションへ移動、c: サイドバーのみ)。DR に記載なし
2. **Timeline の過去の room msg の扱い**: `read` による全文取得と room の配色を削除し、transcript 内の (切り詰められうる) 本文と無彩色の表示で妥協するか。DR-0027 §4 の方針 (本文は daemon の一次情報から取得する) を撤回する判断になる
3. **本文中の `rNmM` のリンク**: リンク化を削除する (プレーンテキスト化) か、ログのファイルを開く別の手段に置き換えるか
4. **dump の room 依存**: 過去の room msg を room ログの本文で復元する処理と context の `rooms` 欄を削除するか。削除すると、room の時期のセッションの dump から room msg が欠落する (現在の実装では canonical が見つからない場合は何も出力しないため、transcript 内の断片へのフォールバックも無い)。残す場合は `room-reader.ts` と `storage-event.ts` が残り、「room のコードを削除する」と両立しない
5. **過去の transcript の読み取り (u1 の扱い)**: `session-user-input` (並び順)・`session-search` (検索)・`transcript-model` (boundary)・`classifyCcmsgSendResult` の `other-ccmsg` を room の機能とみなして削除するか、過去の transcript の描画として保持するか。保持する場合は `ADMIN_ID` と `MsgEventSchema` の置き場 (`storage-event.ts` 以外) の決定が必要
6. **ErrorCode・Paths の扱い**: `room_not_found` と `Paths.roomsDir` を削除するか (互換上の問題は無い。`roomsDir` を削除するとファイルの所在がコードから読めなくなるため、`paths.ts` のコメントに「daemon が触らない旧データ」として記載を残すか)
7. **room ログの今後の閲覧手段**: UI から削除した後、ファイルを読む手段は直接開くのみになる。`docs/issue/2026-09-19-replace-chat-refs-with-quotes.md` (出典の `mid=` 参照を引用に置き換える案) は room ログの読み取りを前提にしているため、この issue を先に処理するか、ファイルを直接読む方式に書き換えるか

## 更新が必要な DR

置き換え (Status の変更または追記が必要):

- **DR-0036** (`Status: Accepted ✅ 実装済み`): §2 の注 (「`rooms` / `room_history` / `read` のみ §3 のとおり残す」) と §3 の「既存 room データ」(「webui に読み取り専用の最小閲覧機能を残す」) が今回の裁定で覆る。新しい DR を作成して Superseded の部分指定にするか、Addendum (2026-12-08 の裁定) を追記する
- **DR-0027**: §1〜§4 (`read` による全文取得、`{ok,room,mid}` の照合) が問い 2・4 の裁定次第で失効する
- **DR-0043**: サイドバーの区画 SESSIONS / ROOMS / GLOBALS (1,15,29,48-81,274 行目)。ROOMS 区画の削除と高さの根拠の更新
- **DR-0004**: 87,98,102,107,119,126 行目 (`rooms` / `read` の op、`/r` の URL、room view)
- **DR-0056**: 表の room の 3 行 (77-79 行目) と 38-39,53,94 行目 (RoomView のスクロール)
- **DR-0002**: 35 行目 (data dir の `rooms/`)、99-100 行目 (起動 scan・torn line の truncate。既に実装と一致しない)、105 行目 (`ccmsg status` の room 数)
- **DR-0035**: 1on1 room の読み取り専用の扱い (`components/TimelineItem.tsx:323` が参照する §2)

退避の候補 (room 前提の記述が中心で、本文の更新では現状に合わない):

- **DR-0001** (room の hit 36 件)・**DR-0003** (37 件): `docs/decisions/INDEX.md` で既に「一部 置き換わる予定」「契約に吸収」。room の記述が中核のため、archive への退避か Superseded の明記を推奨
- **DR-0006** (13 件、u1 / a1 / rN の id 体系): `ADMIN_ID` を保持するかどうか (問い 5) で扱いが変わる

参照のみで変更不要の見込み: DR-0005、DR-0008、DR-0015、DR-0032、DR-0033、DR-0034、DR-0038、DR-0039、DR-0040、DR-0045、DR-0057、DR-0062、DR-0066 (DR-0036 §3 の「永続状態を増やさない」原則の参照、または経緯の記述のみ)。DR-0036 を Superseded にする場合は、§3 の原則が新しい DR に引き継がれることを明記すると、これらのリンクが有効なまま残る。

## 確認に使用したコマンド

- `rg -i -c room packages hooks skills .claude README.md README-ja.md justfile bin scripts`
- `rg -i -c room docs --glob '!docs/decisions/**' --glob '!docs/findings/**' --glob '!docs/journal/**'`
- 識別子ごとの `rg -F -l --glob '!**/test/**' --glob '!**/e2e/**' --glob '!*.bundle.js' -e <識別子> packages hooks` と `rg -F -l --glob '**/test/**' -e <識別子> packages hooks` (「前回の findings の各項目の現状」の根拠)
- `rg -c room hooks/register.bundle.js` (一致なし)
- `rg -o -i "room_history|\"rooms\"|room_not_found|ADMIN_ID|roomsDir|RoomKind" hooks/register.bundle.js` (一致なし)
- `rg -n "(rmSync|\.rm\(|unlink|rmdir)" daemon/src protocol/src cli/src` (`packages/` で実行)
- `rg -o -i "[#.][a-z0-9_-]*room[a-z0-9_-]*" public/app.css` と各セレクタの利用元の `rg -l -F` (`packages/webui/src/` で実行)
- `ls ~/.local/share/ccmsg/rooms | wc -l` (396)、`du -sh ~/.local/share/ccmsg/rooms` (6.5M)、`find ~/.local/share/ccmsg/rooms -mtime -30 -type f | wc -l` (0)
- `jj diff -r @- --git docs/QUESTIONS.md` (NAV-Q5 が削除済みであることを確認)
