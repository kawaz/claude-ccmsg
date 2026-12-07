// agent (subagent / teammate) の起動・送信の fold とカード。
import { useContext, useRef } from "preact/hooks";
import { Avatar, hueForSeed } from "../../avatar.tsx";
import { type Segment } from "../../transcript-model.ts";
import { LinkedMarkdownView } from "../../filepath-linker.tsx";
import { agentDirectionMarker } from "../../agent-communication-view.ts";
import { spawnModelLabel } from "../agent-tree-view.ts";
import {
  AgentEngineLabelsContext,
  AgentTimelineHrefsContext,
  CcmsgRenderContext,
  SessionFilePathCtxContext,
  useCategoryOpen,
} from "./context.ts";
import { FoldGuide, FoldSummary } from "./folds.tsx";
import {
  type TranslationAvailability,
  useBubbleTranslationTab,
  useTranslatedText,
} from "./translation.ts";
import { TranslatedScope } from "./translated-scope.tsx";
import { BubbleFooter } from "./BubbleFooter.tsx";
import { CommentReplyRow } from "./comments.tsx";

// エージェント識別子 (avatar + 名前)。`linkify=true` の時だけ名前を TL への
// リンクにする: FoldSummary 内ではクリックを fold の開閉のみに専念させるため
// linkify を渡さず、展開後の AgentCard ヘッダ側でのみリンク化する。
// fold の <details> toggle に巻き込まれないよう click は stopPropagation する。
// 名前の右には agent tree から取得した model / effort (取れない時だけ spawn の
// `spawnModel`) を淡色で並べる。
export function AgentIdentity({
  name,
  spawnModel,
  linkify = false,
}: {
  name: string;
  spawnModel?: string;
  linkify?: boolean;
}) {
  const tlHref = useContext(AgentTimelineHrefsContext).get(name);
  const engine =
    useContext(AgentEngineLabelsContext).get(name) ??
    (spawnModel ? spawnModelLabel(spawnModel) : undefined);
  return (
    <span class="tl-agent-identity">
      <Avatar seed={`agent:${name}`} size={18} />
      {linkify && tlHref ? (
        <a class="tl-agent-name-link" href={tlHref} onClick={(event) => event.stopPropagation()}>
          <strong>{name}</strong>
        </a>
      ) : (
        <strong>{name}</strong>
      )}
      {engine ? <span class="tl-agent-model-inline">{engine}</span> : null}
    </span>
  );
}

export function AgentCard({
  name,
  direction,
  title,
  body,
  model,
  channelLabel,
  ts,
  translationAvailability,
}: {
  name: string;
  direction: "inbound" | "outbound";
  title?: string | null;
  body: string;
  /** Transport this message rode (`peerChannelLabel`) — shown as one quiet
   * chip on the header's right edge so a Claude Code cross-session peer can
   * be told from an in-process teammate without giving it a different bubble.
   * `null`/undefined for the unmarked default. */
  channelLabel?: string | null;
  // Agent spawn 用: spawn の Agent call が渡した model。agent tree から実物が
  // 取れない時だけ名前の右に出す (AgentIdentity)。SendMessage / relay は
  // undefined。
  model?: string;
  /** この発話の行の時刻。足元に他の吹き出しと同じ位置で出す。 */
  ts: string | null;
  translationAvailability: TranslationAvailability;
}) {
  const now = useContext(CcmsgRenderContext)?.now;
  const marker = agentDirectionMarker(direction);
  // CcmsgBubble と同じ左寄せの rich バブル形式に統一する (max-width 85% で
  // 右端のユーザ領域に触れさせない)。hue seed はアイコンと同じ `agent:${name}`
  // で色を揃える。ヘッダは direction marker (🤖← / 🤖→) → icon + 名前 の順。
  // peer-message はルーム経由ではないため room 表記は付けない。方向は marker で
  // 表すため、送信 / 受信等の方向バッジも付与しない。
  // body は LinkedMarkdownView で描画し、prompt 内の `path:line` もリンク化する。
  const filePathCtx = useContext(SessionFilePathCtxContext);
  const hue = hueForSeed(`agent:${name}`);
  // 翻訳タブと既定の判定は応答のバブルと同じ (DR-0049 §8)。訳すのは本文
  // だけで、ヘッダ (名前、summary、channel ラベル) は原文のまま。
  const bubbleRef = useRef<HTMLDivElement>(null);
  const { tab, selectTab } = useBubbleTranslationTab({
    text: body,
    availability: translationAvailability,
    elementRef: bubbleRef,
    defaultByText: true,
  });
  const { bodyText, translatingLabel } = useTranslatedText(body, translationAvailability, tab);
  return (
    <div
      class={`tl-bubble tl-bubble-left tl-bubble-peer tl-bubble-agent tl-bubble-agent-${direction}`}
      style={{ "--member-hue": String(hue) }}
      ref={bubbleRef}
    >
      <div class="tl-bubble-body">
        <div class="tl-bubble-from tl-agent-card-head">
          <span class="tl-agent-direction-marker">{marker}</span>
          <AgentIdentity name={name} spawnModel={model} linkify />
          {channelLabel ? (
            <span
              class="tl-agent-badge"
              title="Claude Code ネイティブのセッション間メッセージ (SendMessage / ListAgents)"
            >
              {channelLabel}
            </span>
          ) : null}
        </div>
        {title ? <div class="tl-agent-title">{title}</div> : null}
        {body ? (
          <div class="tl-agent-md">
            <TranslatedScope tab={tab} commentText>
              <LinkedMarkdownView source={bodyText} ctx={filePathCtx} />
            </TranslatedScope>
            {translatingLabel ? <p class="tl-thinking-translating">{translatingLabel}</p> : null}
          </div>
        ) : null}
        <CommentReplyRow />
      </div>
      <BubbleFooter
        translation={
          body ? { availability: translationAvailability, tab, onSelect: selectTab } : undefined
        }
        ts={ts}
        now={now}
      />
    </div>
  );
}

export function AgentSendFold({
  segment,
  ts,
  translationAvailability,
}: {
  segment: Extract<Segment, { kind: "agent-send" }>;
  ts: string | null;
  translationAvailability: TranslationAvailability;
}) {
  const [open, setOpen] = useCategoryOpen("agent");
  const label = `SendMessage → ${segment.to}`;
  return (
    <details
      class="tl-fold tl-agent-fold"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <FoldSummary
        ts={ts}
        label={label}
        open={open}
        decoration={{
          kind: "agent",
          prefix: "SendMessage",
          name: segment.to,
          direction: "outbound",
        }}
      />
      <div class="tl-guided">
        <FoldGuide />
        <AgentCard
          name={segment.to}
          direction="outbound"
          title={segment.summary}
          body={segment.message}
          ts={ts}
          translationAvailability={translationAvailability}
        />
      </div>
    </details>
  );
}

/* Agent tool 起動 (spawn) も SendMessage / peer-message と同じ fold 形式で
 * 描画する。agentType / background は description と結合してタイトル行に置く。 */
export function AgentSpawnFold({
  segment,
  ts,
  translationAvailability,
}: {
  segment: Extract<Segment, { kind: "agent-spawn" }>;
  ts: string | null;
  translationAvailability: TranslationAvailability;
}) {
  const [open, setOpen] = useCategoryOpen("agent");
  const typeMeta = `${segment.agentType || "agent"}${segment.background ? " · background" : ""}`;
  const combinedTitle = segment.description ? `${typeMeta} — ${segment.description}` : typeMeta;
  return (
    <details
      class="tl-fold tl-agent-fold"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <FoldSummary
        ts={ts}
        label={`Agent → ${segment.name}`}
        open={open}
        decoration={{
          kind: "agent",
          prefix: "Agent",
          name: segment.name,
          direction: "outbound",
        }}
      />
      <div class="tl-guided">
        <FoldGuide />
        <AgentCard
          name={segment.name}
          direction="outbound"
          model={segment.model || undefined}
          title={combinedTitle}
          body={segment.prompt}
          ts={ts}
          translationAvailability={translationAvailability}
        />
      </div>
    </details>
  );
}
