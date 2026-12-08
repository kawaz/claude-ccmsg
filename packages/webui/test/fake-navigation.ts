// A stand-in for `window.navigation` (the Navigation API is not in happy-dom),
// with the part setupNavigation uses: `navigate` fired the way the browser
// fires it for a same-document navigation, the URL committed with
// history.pushState / replaceState when no listener took the navigation back,
// `currententrychange` after the commit, and the entries with their ids and
// keys (a replace makes a new id and keeps the key, as in the browser). Every
// navigation is cancelable, a back / forward included (as in Chromium and
// WebKit with a user activation). A navigation to the same path and query
// with another `#fragment` is a hash change. back() / forward() /
// traverseTo() go in a later task, as in the browser; traverse(url) is the
// user's own 戻る / 進む, gone in at once.
import { stubProperty } from "./helpers.ts";

type NavigateOptions = { history?: "auto" | "push" | "replace"; info?: unknown };

export type FakeNavigateEvent = {
  canIntercept: boolean;
  cancelable: boolean;
  downloadRequest: null;
  hashChange: boolean;
  navigationType: NavigationType;
  destination: { url: string };
  info: unknown;
  defaultPrevented: boolean;
  handler?: () => void;
  preventDefault(): void;
  intercept(options: { handler: () => void }): void;
};

export type FakeEntryChangeEvent = { navigationType: NavigationType | null };

type FakeEntry = { id: string; key: string; url: string };

/** An entry as `currentEntry` and `entries()` give it: with its index. */
export type FakeHistoryEntry = FakeEntry & { index: number };

/** A listener of either event: method parameters are bivariant, so one for
 * either event goes in. */
type Listener = { call(event: FakeNavigateEvent | FakeEntryChangeEvent): void }["call"];

export class FakeNavigation {
  private readonly listeners: Array<{ type: string; listener: Listener }> = [];
  private entryList: FakeEntry[];
  private index = 0;
  private nextId = 1;
  /** Each navigation let through, as `<type> <path>`. */
  readonly committed: string[] = [];
  /** How the document was reached (`navigation.activation`). */
  readonly activation: { navigationType: NavigationType } | null;

  constructor(activation: NavigationType | null = null) {
    this.activation = activation === null ? null : { navigationType: activation };
    this.entryList = [this.newEntry(this.path(location.href), "k0")];
  }

  get currentEntry(): FakeHistoryEntry | null {
    const entry = this.entryList[this.index];
    return entry === undefined ? null : { ...entry, index: this.index };
  }

  entries(): FakeHistoryEntry[] {
    return this.entryList.map((entry, index) => ({ ...entry, index }));
  }

  /** 戻る, gone in a later task (as navigation.back() is). */
  back(): void {
    this.traverseLater(this.index - 1);
  }

  /** 進む, gone in a later task. */
  forward(): void {
    this.traverseLater(this.index + 1);
  }

  /** To the entry of `key`, gone in a later task. */
  traverseTo(key: string): void {
    this.traverseLater(this.entryList.findIndex((entry) => entry.key === key));
  }

  private traverseLater(index: number): void {
    const entry = this.entryList[index];
    if (entry === undefined) return;
    setTimeout(() => this.fireTraverse(entry.url, index), 0);
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.push({ type, listener });
  }

  removeEventListener(type: string, listener: Listener): void {
    const at = this.listeners.findIndex((it) => it.type === type && it.listener === listener);
    if (at !== -1) this.listeners.splice(at, 1);
  }

  get canGoBack(): boolean {
    return this.index > 0;
  }

  get canGoForward(): boolean {
    return this.index < this.entryList.length - 1;
  }

  navigate(url: string, options: NavigateOptions = {}): void {
    this.fire(url, options.history === "replace" ? "replace" : "push", options.info);
  }

  /** A back / forward to `url`: the latest entry with that URL. */
  traverse(url: string): void {
    this.fire(url, "traverse", undefined);
  }

  private fireTraverse(url: string, index: number): void {
    this.traverseIndex = index;
    this.fire(url, "traverse", undefined);
    this.traverseIndex = null;
  }

  /** The entry a back() goes to (a traverse by URL finds its own). */
  private traverseIndex: number | null = null;

  private path(url: string): string {
    const parsed = new URL(url, location.href);
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  }

  /** An entry for `path`, its `url` absolute as in the browser. */
  private newEntry(path: string, key: string): FakeEntry {
    const id = `e${String(this.nextId++)}`;
    return { id, key, url: new URL(path, location.href).href };
  }

  private fire(url: string, navigationType: NavigationType, info: unknown): void {
    const destination = new URL(url, location.href);
    const event: FakeNavigateEvent = {
      canIntercept: true,
      cancelable: true,
      downloadRequest: null,
      hashChange:
        destination.pathname === location.pathname &&
        destination.search === location.search &&
        destination.hash !== location.hash,
      navigationType,
      destination: { url: destination.href },
      info,
      defaultPrevented: false,
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      },
      intercept(options) {
        this.handler = options.handler;
      },
    };
    for (const { type, listener } of this.listeners) if (type === "navigate") listener(event);
    if (event.defaultPrevented) return;
    const path = this.path(destination.href);
    if (navigationType === "replace") {
      history.replaceState(null, "", path);
      const key = this.currentEntry?.key ?? `k${String(this.nextId)}`;
      this.entryList[this.index] = this.newEntry(path, key);
    } else if (navigationType === "traverse") {
      history.replaceState(null, "", path);
      const at =
        this.traverseIndex ??
        this.entryList.findLastIndex((entry) => this.path(entry.url) === path);
      if (at === -1) {
        this.entryList = this.entryList.slice(0, this.index + 1);
        this.entryList.push(this.newEntry(path, `k${String(this.nextId)}`));
        this.index = this.entryList.length - 1;
      } else this.index = at;
    } else {
      history.pushState(null, "", path);
      this.entryList = this.entryList.slice(0, this.index + 1);
      this.entryList.push(this.newEntry(path, `k${String(this.nextId)}`));
      this.index = this.entryList.length - 1;
    }
    this.committed.push(`${navigationType} ${path}`);
    const change: FakeEntryChangeEvent = { navigationType };
    for (const { type, listener } of this.listeners) {
      if (type === "currententrychange") listener(change);
    }
    event.handler?.();
  }
}

/** Puts a fresh FakeNavigation in place of `window.navigation`, with the page
 * on `path`; returns it and what puts the original back. */
export function installFakeNavigation(
  path: string,
  activation: NavigationType | null = null,
): { navigation: FakeNavigation; restore: () => void } {
  history.replaceState(null, "", path);
  const navigation = new FakeNavigation(activation);
  const restore = stubProperty(window, "navigation", {
    value: navigation,
    configurable: true,
    writable: true,
  });
  return { navigation, restore };
}
