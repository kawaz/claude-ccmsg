// <emoji-badge> — 絵文字アイコンの角に件数バッジを付ける Web Component
//
// 使い方:
//   <script type="module" src="./emoji-badge.js"></script>
//   受信箱<emoji-badge count="3" label="受信箱">📬</emoji-badge>を確認
//
// 属性:
//   count   件数（0 以下ならバッジをフェードアウト）
//   max     表示上限（既定 99）。超えたら "99+" などに丸める
//   plus    上限超えの表記: "right"（99+、既定） / "left"（+99） / "none"（99 で止める）
//   corner  バッジの基準の角: "br"（右下、既定） / "tr" / "tl" / "bl"
//   layout  "inline"（既定。行の高さに影響しない） / "block"（flex・grid の子として置くとき）
//   label   読み上げ用の名前。aria-label は "<label> <count>件" になる
//
// 見た目は CSS 変数で調整する（emoji-badge 要素か、その祖先に指定）:
//   --badge-box        箱の一辺（親の font-size に対する倍率、既定 1.25）
//   --badge-glyph      絵文字の大きさ（親の font-size に対する倍率、既定 1.15）
//   --badge-size       バッジの大きさ（親の font-size に対する倍率、既定 0.5）
//   --badge-pad        2 桁以上のときの左右余白（既定 0.2em）
//   --badge-tracking   数字の字間（既定 0em）
//   --badge-x / -y     基準の角からのはみ出し量（既定 0.25em）
//   --badge-bg         背景色（既定 oklch(0.57 0.21 27)）
//   --badge-fg         文字色（未指定なら contrast-color() で白黒自動）
//   --badge-ring       縁の色（既定 oklch(1 0 0)）
//   --badge-ring-w     縁の太さ（既定 0.15em）
//   --badge-dur        幅アニメーションの時間（既定 200ms）
//   --badge-ease       幅アニメーションのイージング（既定 cubic-bezier(.5,2.2,.5,.8)）
//   --badge-fade       出現・消滅のフェード時間（既定 200ms）

export const EMOJI_BADGE_CSS = `
emoji-badge {
  --_box: var(--badge-box, 1.25);
  --_glyph: var(--badge-glyph, 1.15);
  font-size: calc(var(--_glyph) * 1em);
  width: calc(var(--_box) / var(--_glyph) * 1em);
  height: calc(var(--_box) / var(--_glyph) * 1em);
  margin-block: calc(var(--_box) / var(--_glyph) * -0.5em);
  position: relative;
  display: inline-grid;
  place-items: center;
  vertical-align: middle;
  line-height: 1;
  font-family: "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif;
  flex-shrink: 0;
}
emoji-badge[layout="block"] { margin-block: 0; }

emoji-badge::after {
  --_sx: 1;
  --_sy: 1;
  content: attr(data-display);
  position: absolute;
  right: 0;
  bottom: 0;
  translate: calc(var(--badge-x, 0.25em) * var(--_sx)) calc(var(--badge-y, 0.25em) * var(--_sy));
  box-sizing: border-box;
  font-size: calc(var(--badge-size, 0.5) / var(--_glyph) * 1em);
  width: var(--_badge-w, auto);
  min-width: 1.6em;
  height: 1.6em;
  padding: 0 var(--badge-pad, 0.2em);
  letter-spacing: var(--badge-tracking, 0em);
  overflow: hidden;
  border-radius: 999px;
  display: grid;
  place-items: center;
  background: var(--badge-bg, oklch(0.57 0.21 27));
  color: var(--badge-fg, #fff);
  font-family: system-ui, sans-serif;
  font-weight: 700;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  box-shadow: 0 0 0 var(--badge-ring-w, 0.15em) var(--badge-ring, oklch(1 0 0));
  pointer-events: none;
  white-space: nowrap;
  z-index: 1;
  transition:
    width var(--badge-dur, 200ms) var(--badge-ease, cubic-bezier(.5, 2.2, .5, .8)),
    opacity var(--badge-fade, 200ms) ease,
    scale var(--badge-fade, 200ms) ease;
}
@supports (color: contrast-color(red)) {
  emoji-badge::after {
    color: var(--badge-fg, contrast-color(var(--badge-bg, oklch(0.57 0.21 27))));
  }
}
emoji-badge[corner="tr"]::after, emoji-badge[corner="tl"]::after { bottom: auto; top: 0; --_sy: -1; }
emoji-badge[corner="tl"]::after, emoji-badge[corner="bl"]::after { right: auto; left: 0; --_sx: -1; }
emoji-badge:not([data-display])::after { display: none; }
emoji-badge[data-off]::after { opacity: 0; scale: 0.5; }

@media (prefers-reduced-motion: reduce) {
  emoji-badge::after { transition: none; }
}
`;

/** 件数をバッジ表示用の文字列にする */
export function badgeText(n: number, { max = 99, plus = 'right' } = {}) {
  n = Math.trunc(Number(n) || 0);
  if (n <= 0) return '0';
  if (n <= max) return String(n);
  if (plus === 'none') return String(max);
  return plus === 'left' ? `+${max}` : `${max}+`;
}

function injectStyle(doc = document) {
  if (doc.getElementById('emoji-badge-style')) return;
  const style = doc.createElement('style');
  style.id = 'emoji-badge-style';
  style.textContent = EMOJI_BADGE_CSS;
  doc.head.prepend(style); // 利用側の CSS で上書きしやすいよう先頭に入れる
}

const reducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export class EmojiBadge extends HTMLElement {
  static observedAttributes = ['count', 'max', 'plus', 'label'];

  #timer: ReturnType<typeof setTimeout> | 0 = 0;

  get count() { return Math.trunc(Number(this.getAttribute('count')) || 0); }
  set count(v) { this.setAttribute('count', String(Math.trunc(Number(v) || 0))); }

  connectedCallback() {
    injectStyle(this.ownerDocument);
    this.#render(false);
  }

  attributeChangedCallback() {
    if (this.isConnected) this.#render(true);
  }

  #afterWidth() {
    return parseFloat(getComputedStyle(this, '::after').width);
  }

  #render(animate: boolean) {
    const max = Number(this.getAttribute('max')) || 99;
    const plus = this.getAttribute('plus') || 'right';
    const n = this.count;
    const text = badgeText(n, { max, plus });

    const label = this.getAttribute('label');
    if (label) {
      this.setAttribute('role', 'img');
      this.setAttribute('aria-label', n > 0 ? `${label} ${n}件` : label);
    }

    const cur = this.dataset.display;
    const wasOff = this.hasAttribute('data-off') || cur === undefined;

    // 0 → 直前の数字のままフェードアウト（"0" は表示しない）
    if (text === '0') {
      if (cur === undefined) this.dataset.display = '';
      this.toggleAttribute('data-off', true);
      return;
    }

    // 0 → n はフェードイン
    if (wasOff) {
      this.style.removeProperty('--_badge-w');
      this.dataset.display = text;
      // oxlint-disable-next-line no-unused-expressions -- 値を読むことでスタイルを確定させる (部品の原文のまま)
      if (animate) getComputedStyle(this, '::after').opacity; // 消えた状態を確定させる
      this.removeAttribute('data-off');
      return;
    }

    if (cur === text) return;

    if (!animate || reducedMotion()) {
      this.style.removeProperty('--_badge-w');
      this.dataset.display = text;
      return;
    }

    // 幅の変化をアニメーション: 前後の幅を px で測って、その間だけ固定する
    const from = this.#afterWidth();
    this.style.removeProperty('--_badge-w');
    this.dataset.display = text;
    const to = this.#afterWidth();
    if (!isFinite(from) || !isFinite(to) || Math.abs(from - to) < 0.5) return;

    this.style.setProperty('--_badge-w', `${from}px`);
    this.#afterWidth(); // スタイルを一度確定させる
    this.style.setProperty('--_badge-w', `${to}px`);

    clearTimeout(this.#timer);
    const raw = getComputedStyle(this).getPropertyValue('--badge-dur').trim();
    const dur = (raw.endsWith('ms') ? parseFloat(raw) : parseFloat(raw) * 1000) || 200;
    this.#timer = setTimeout(() => this.style.removeProperty('--_badge-w'), dur + 150);
  }
}

if (!customElements.get('emoji-badge')) {
  customElements.define('emoji-badge', EmojiBadge);
}
