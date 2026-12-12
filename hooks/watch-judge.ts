// One registration of the tool `watch` as the module runs it (DR-0077 §3–§6,
// §10, 統括の判断): when its command starts (`restart`, `since`, `until`,
// `every`'s fixed times, `on_error`'s waits), how the messages the watch
// child selected are gathered into notices and sent (`buffer`: `debounce`,
// `throttle`, `queue`), how its failures are counted and told
// (`fail_after`), and when it ends. The watch child runs the command, cuts
// its output into messages and selects those to tell (`match`, W3).
//
// Nothing here touches the engine: the host it is given starts and stops the
// command, adds the texts to the conversation, reports to the daemon and
// keeps time, so the judge is tried against a clock the test moves.
import type { WatchChildEvent } from "@ccmsg/protocol/watch-child";
import {
  isFailedRun,
  WATCH_RETRY_FIRST_MS,
  WATCH_RETRY_MAX_MS,
  type WatchEndReason,
  watchEndText,
  watchFailureText,
  watchFiledNoticeText,
  type WatchNoticeMessage,
  type WatchNoticePiece,
  type WatchNoticeRun,
  watchNoticeFileOf,
  watchNoticeText,
  watchOutputNotice,
  type WatchPlan,
  watchPlanOf,
  type WatchRecord,
  watchRecoveryText,
} from "@ccmsg/protocol/watch";

/** What a judge does through: the module's engine, or a test's stand-in. */
export interface JudgeHost {
  /** Call `fn` with the time then (epoch ms) `ms` from now. */
  after(ms: number, fn: (now: number) => void): { cancel(): void };
  /** Start the command once, its state file written from `record` (the
   * state before this run, §10). */
  start(record: WatchRecord): void;
  /** Stop the command's run. */
  stop(id: string): void;
  /** Tell the watch child the notice whose last group is `group` was
   * closed: it adds the messages after that group no more (W24). */
  sent(id: string, group: number): void;
  /** Add a notice to the conversation and wake it when it stopped (§5,
   * §16): whether the text went in. */
  notify(text: string): Promise<boolean>;
  /** Write the lines of a notice's messages that are too many for the
   * conversation to a new file of the registration's (§5, §19): its path,
   * or why it could not be written. */
  writeNotice(content: string): Promise<{ readonly path: string } | { readonly error: string }>;
  /** Add a text to the conversation without starting a turn (W16). */
  note(text: string): Promise<void>;
  /** Tell the daemon the record as it is now (§17). */
  report(record: WatchRecord): void;
  /** The registration ended for `reason`: forget it and tell the daemon. */
  ended(id: string, reason: WatchEndReason): void;
  /** The session the module runs it in now. */
  sessionId(): string;
}

/** The run on: when it started, and how it ended once it did. A message
 * goes into a notice with the run as it is then (runAsNow). */
interface RunInfo extends WatchNoticeRun {
  startedAt: number;
  code?: number | null;
  signal?: string | null;
  timedOut?: boolean;
}

/** A notice waiting to be sent: the messages it has so far, and the hash
 * of the last selected one among them. */
interface Waiting {
  readonly messages: WatchNoticeMessage[];
  hash: string;
}

/** `run` as it is when a message goes into a notice: a notice says how its
 * run ended only when it had ended then (§5), not when the run ends while
 * the notice waits. */
function runAsNow(run: RunInfo): WatchNoticeRun {
  return { ...run };
}

/** `on_error`'s wait before the next start after `failures` failures in a
 * row: 1 s, doubled per failure, 5 min at most (§3). */
export function retryWaitMs(failures: number): number {
  return Math.min(WATCH_RETRY_FIRST_MS * 2 ** Math.max(0, failures - 1), WATCH_RETRY_MAX_MS);
}

export class WatchJudge {
  #record: WatchRecord;
  /** The hash of the last message selected in a notice that went in. */
  #deliveredHash: string | undefined;
  readonly #plan: WatchPlan;
  readonly #host: JudgeHost;
  #startTimer: { cancel(): void } | undefined;
  #closeTimer: { cancel(): void } | undefined;
  #sendTimer: { cancel(): void } | undefined;
  #untilTimer: { cancel(): void } | undefined;
  /** The run on now: asked to start, until its `exit` (or `start_failed`). */
  #running: RunInfo | undefined;
  /** With `boundary: "run"`, the run's message and its hash, held until the
   * run ends. */
  #pendingRun:
    | { readonly piece: WatchNoticePiece; readonly hash: string; readonly group: number }
    | undefined;
  /** The notices in the debounce wait, the newest `queue` of them. */
  #waiting: Waiting[] = [];
  /** The notice the child is adding to (`extends.after`) and its last group,
   * until the wait ends or its run does. */
  #open: { readonly notice: Waiting; group: number } | undefined;
  /** How many notices came in the debounce wait (`max_count`), kept or
   * not. */
  #arrived = 0;
  #firstPendingAt: number | undefined;
  #lastArrivalAt = 0;
  /** The notices whose wait ended, closed, waiting for the throttle: the
   * newest `queue` of them. */
  #closed: Waiting[] = [];
  #lastSentAt: number | undefined;
  /** The sends begun, each settled once its notice went in and was
   * recorded and reported: a natural end waits for them. */
  #sending: Promise<void> = Promise.resolve();
  /** A send is going in: the closed notices wait for it, as for the
   * throttle (統括の判断 2026-12-11). */
  #busy = false;
  /** With `every`, the index of the last time started (from `firstAt`). */
  #lastSlot = -1;
  #ended = false;
  /** A natural end began (`until`, the end of the last run): it waits for
   * the notices going in, and no other end begins meanwhile. */
  #ending = false;
  /** The texts this registration adds go into the conversation one after
   * another, in the order they were made: each waits for the one before. */
  #told: Promise<void> = Promise.resolve();
  /** It was stopped (`abort`, the Web UI, a move): no notice goes in after
   * that, one waiting for its turn or for its file to be written (W18). */
  #stopped = false;

  constructor(record: WatchRecord, host: JudgeHost) {
    this.#record = record;
    this.#deliveredHash = record.hash;
    this.#plan = watchPlanOf(record.spec, record.registered_at);
    this.#host = host;
  }

  get id(): string {
    return this.#record.id;
  }

  get record(): WatchRecord {
    return this.#record;
  }

  /** The record as the daemon is told it: its `hash` is that of the last
   * message selected in a notice that went in, not of one whose notice has
   * yet to go in (統括の判断 2026-12-11): a reload or a move drops what
   * waits, and the content of it is selected again. */
  get report(): WatchRecord {
    const { hash: _, ...rest } = this.#record;
    return this.#deliveredHash === undefined ? rest : { ...rest, hash: this.#deliveredHash };
  }

  get isEnded(): boolean {
    return this.#ended;
  }

  /** Start judging at `now`: a registration just made, or one the module
   * runs again after it was loaded again (§18), whose record says how its
   * runs went. */
  begin(now: number): void {
    const { untilAt } = this.#plan;
    if (untilAt !== undefined) {
      if (now >= untilAt) {
        this.#untilReached(now);
        return;
      }
      this.#untilTimer = this.#host.after(untilAt - now, (at) => this.#untilReached(at));
    }
    const { restart, firstAt } = this.#plan;
    const last = this.#record.last_run;
    switch (restart.kind) {
      case "never":
        this.#startAt(firstAt, now);
        return;
      case "on_error":
        this.#startAt(
          last?.ended_at !== undefined && isFailedRun(last)
            ? last.ended_at + retryWaitMs(this.#record.failures)
            : firstAt,
          now,
        );
        return;
      case "every": {
        if (now < firstAt) {
          this.#startAt(firstAt, now);
          return;
        }
        const slot = Math.floor((now - firstAt) / restart.everyMs);
        // A run of the current time already started before the reload: the
        // next is the next time's.
        if (last !== undefined && last.started_at >= firstAt + slot * restart.everyMs) {
          this.#lastSlot = slot;
          this.#armNextSlot(now);
          return;
        }
        this.#start(now);
      }
    }
  }

  /** A line of the watch child's about this registration. */
  onEvent(ev: WatchChildEvent): void {
    if (this.#ended) return;
    switch (ev.ev) {
      case "started":
        this.#started(ev.at);
        return;
      case "message":
        this.#message(ev);
        return;
      case "after":
        this.#after(ev);
        return;
      case "after_end":
        this.#afterEnd(ev);
        return;
      case "exit":
        this.#exited(ev.at, {
          code: ev.code,
          signal: ev.signal,
          stoppedByModule: ev.killed_by === "stop",
          timedOut: ev.killed_by === "run_timeout",
          stderrHead: ev.stderr_head,
        });
        return;
      case "start_failed":
        this.#exited(ev.at, {
          code: null,
          signal: null,
          stoppedByModule: false,
          timedOut: false,
          stderrHead: "",
          error: ev.error,
        });
        return;
      case "refused":
        // A start refused while a run of the id is on: the run that is on
        // goes on, and its exit comes.
        return;
    }
  }

  /** Stop judging: the registration was stopped (`abort`, the Web UI). Its
   * run is stopped, and what was gathered for a notice is dropped. */
  abort(reason: WatchEndReason): void {
    if (this.#ended) return;
    this.#stopped = true;
    if (this.#running !== undefined) this.#host.stop(this.#record.id);
    this.#finish(reason);
  }

  // --- starting -----------------------------------------------------------------

  #startAt(at: number, now: number): void {
    if (at <= now) {
      this.#start(now);
      return;
    }
    this.#startTimer?.cancel();
    this.#startTimer = this.#host.after(at - now, (t) => this.#start(t));
  }

  #start(now: number): void {
    if (this.#ended || this.#running !== undefined) return;
    this.#startTimer = undefined;
    const { restart, firstAt } = this.#plan;
    if (restart.kind === "every") {
      this.#lastSlot = Math.max(this.#lastSlot, Math.floor((now - firstAt) / restart.everyMs));
    }
    this.#host.start(this.#record);
    this.#running = { startedAt: now };
    this.#record = {
      ...this.#record,
      runs: this.#record.runs + 1,
      last_run: { started_at: now },
    };
  }

  /** `every`'s next time after the last started: or now, when that time
   * has passed (a run that outlasted it, a sleep): the times missed are one
   * start (§3). */
  #armNextSlot(now: number): void {
    const { restart, firstAt } = this.#plan;
    if (restart.kind !== "every") return;
    const next = firstAt + (this.#lastSlot + 1) * restart.everyMs;
    this.#startAt(next, now);
  }

  #started(at: number): void {
    const running = this.#running;
    if (running === undefined) return;
    running.startedAt = at;
    this.#record = { ...this.#record, last_run: { started_at: at } };
    this.#host.report(this.report);
  }

  // --- output ---------------------------------------------------------------------

  /** A message the child selected (§4). With `boundary: "run"` it waits for
   * the run's end; otherwise its hash is what the next one is compared to,
   * at once (統括の判断 2026-12-10), and it goes into a notice. */
  #message(ev: Extract<WatchChildEvent, { ev: "message" }>): void {
    const run = this.#running;
    if (run === undefined) return;
    const piece: WatchNoticePiece = { at: ev.at, bytes: ev.bytes, body: ev.body };
    if (this.#plan.boundary === "run") {
      this.#pendingRun = { piece, hash: ev.hash, group: ev.group };
      return;
    }
    this.#record = { ...this.#record, hash: ev.hash };
    const ofRun = runAsNow(run);
    const messages: WatchNoticeMessage[] = [
      ...(ev.before ?? []).map((before) => ({
        piece: before,
        run: ofRun,
        extends: "before" as const,
      })),
      { piece, run: ofRun },
    ];
    const open = this.#open;
    if (ev.joins !== undefined && open !== undefined && open.group === ev.joins) {
      // The notice of the group it joins is still in the wait: it goes on
      // as of this group (W24).
      open.notice.messages.push(...messages);
      open.notice.hash = ev.hash;
      open.group = ev.group;
      this.#arrival(ev.at);
      return;
    }
    this.#begin(messages, ev.hash, ev.group, ev.at);
  }

  /** A message the child added after the selected one of `group`: to that
   * group's notice while it is in the wait; dropped once it was closed. */
  #after(ev: Extract<WatchChildEvent, { ev: "after" }>): void {
    const run = this.#running;
    const open = this.#open;
    if (run === undefined || open === undefined || open.group !== ev.group) return;
    open.notice.messages.push({
      piece: { at: ev.at, bytes: ev.bytes, body: ev.body },
      run: runAsNow(run),
      extends: "after",
    });
    this.#arrival(ev.at);
  }

  /** With no debounce wait, the child adds no more after to the notice of
   * `group` (all were added, or the read they were cut in ended): it is
   * closed, and goes (DR-0077 §15). */
  #afterEnd(ev: Extract<WatchChildEvent, { ev: "after_end" }>): void {
    const open = this.#open;
    if (open === undefined || open.group !== ev.group || this.#plan.waitMs > 0) return;
    this.#close(ev.at);
  }

  /** A new notice of `messages` into the wait. The child adds to it while
   * its run is on, when there is an after. */
  #begin(messages: readonly WatchNoticeMessage[], hash: string, group: number, now: number): void {
    const notice: Waiting = { messages: [...messages], hash };
    this.#waiting.push(notice);
    while (this.#waiting.length > this.#plan.queue) this.#waiting.shift();
    this.#open =
      this.#running !== undefined && this.#plan.match.after > 0 ? { notice, group } : undefined;
    this.#arrived++;
    this.#arrival(now);
  }

  /** Something came into the wait: it is put off by `debounce.wait`, and
   * ends at `max_count` notices. */
  #arrival(now: number): void {
    this.#firstPendingAt ??= now;
    this.#lastArrivalAt = now;
    const { maxCount } = this.#plan;
    if (maxCount !== undefined && this.#arrived >= maxCount) {
      this.#close(now);
      return;
    }
    this.#armClose(now);
  }

  /** The end of the debounce wait (§4 `buffer`): `debounce.wait` after the
   * last addition, `max_wait` from the first at most, when set. With no
   * wait, a notice the child adds after to waits for its `after_end` (the
   * after of the read the selected one was cut in), or `max_wait`. */
  #armClose(now: number): void {
    const { waitMs, maxWaitMs } = this.#plan;
    const first = this.#firstPendingAt ?? now;
    const byWait =
      waitMs === 0 && this.#open !== undefined ? undefined : this.#lastArrivalAt + waitMs;
    const byMax = maxWaitMs === undefined ? undefined : first + maxWaitMs;
    const at =
      byWait === undefined ? byMax : byMax === undefined ? byWait : Math.min(byWait, byMax);
    this.#closeTimer?.cancel();
    this.#closeTimer = undefined;
    if (at === undefined) return;
    if (at <= now) {
      this.#close(now);
      return;
    }
    this.#closeTimer = this.#host.after(at - now, (t) => {
      this.#closeTimer = undefined;
      this.#close(t);
    });
  }

  /** The debounce wait ended (`wait`, `max_wait`, `max_count`): its notices
   * are closed, nothing more is added to them (the child is told, W24), and
   * they wait for the throttle with those closed before, the newest
   * `queue` of them. */
  #close(now: number): void {
    this.#closeTimer?.cancel();
    this.#closeTimer = undefined;
    if (this.#waiting.length === 0) return;
    const open = this.#open;
    this.#open = undefined;
    if (open !== undefined) this.#host.sent(this.#record.id, open.group);
    this.#closed = [...this.#closed, ...this.#waiting].slice(-this.#plan.queue);
    this.#waiting = [];
    this.#arrived = 0;
    this.#firstPendingAt = undefined;
    this.#armSend(now);
  }

  /** The time the closed notices go: `throttle` after the last send, and
   * not while a send is going in (it arms this again once done). */
  #armSend(now: number): void {
    if (this.#ended || this.#busy) return;
    if (this.#closed.length === 0 || this.#sendTimer !== undefined) return;
    const at =
      this.#lastSentAt === undefined
        ? now
        : Math.max(now, this.#lastSentAt + this.#plan.throttleMs);
    if (at <= now) {
      void this.#send(now);
      return;
    }
    this.#sendTimer = this.#host.after(at - now, (t) => {
      this.#sendTimer = undefined;
      void this.#send(t);
    });
  }

  /** Send the closed notices: settles once they went in, were recorded and
   * reported, and every send begun before did too. While they go in, the
   * notices closed meanwhile wait (#armSend), and are sent once it is done,
   * the newest `queue` of them. */
  #send(now: number): Promise<void> {
    const notices = this.#closed;
    if (notices.length === 0) return this.#sending;
    this.#closed = [];
    this.#lastSentAt = now;
    this.#busy = true;
    const sending = this.#deliver(notices, now).finally(() => {
      this.#busy = false;
      // The time now is the host's: the next send is armed from it.
      if (!this.#ended && this.#closed.length > 0) this.#host.after(0, (t) => this.#armSend(t));
    });
    this.#sending = Promise.all([this.#sending, sending]).then(() => undefined);
    return this.#sending;
  }

  async #deliver(notices: readonly Waiting[], now: number): Promise<void> {
    const { id, spec } = this.#record;
    // Each notice gathered is a cluster: a selected message, what was added
    // before and after it, and those that joined it (W24).
    const notice = watchOutputNotice(
      id,
      spec.description,
      notices.map((waiting) => waiting.messages),
    );
    // Too many lines for the conversation go into a file, written in the
    // notice's turn: the head alone goes in, naming it.
    const file = watchNoticeFileOf(notice);
    const delivered = await this.#tell(
      file === undefined
        ? watchNoticeText(notice)
        : async () =>
            watchFiledNoticeText(notice, file, await this.#host.writeNotice(file.content)),
    );
    const lastNotice = notices.at(-1);
    if (delivered && lastNotice !== undefined) this.#deliveredHash = lastNotice.hash;
    // Added in order, so a later notice is never recorded before this one;
    // the check keeps the record from going back all the same.
    const last = this.#record.last_notice;
    if (last === undefined || last.at <= now) {
      this.#record = {
        ...this.#record,
        last_notice: { at: now, session_id: this.#host.sessionId(), delivered },
      };
    }
    if (!this.#ended) this.#host.report(this.report);
  }

  /** Send what is gathered now, whatever the waits, and wait for every
   * send begun to go in, be recorded and reported: the registration ends. */
  async #flush(now: number): Promise<void> {
    this.#close(now);
    this.#sendTimer?.cancel();
    this.#sendTimer = undefined;
    await this.#sending;
    await this.#send(now);
  }

  /** Add a notice after the texts made before it: whether it went in. A
   * notice made in its turn (its file written then) is made by `text`. One
   * whose turn comes, or whose file is written, after the registration was
   * stopped does not go in. */
  #tell(text: string | (() => Promise<string>)): Promise<boolean> {
    const told = this.#told.then(() => {
      if (this.#stopped) return false;
      return typeof text === "string"
        ? this.#host.notify(text)
        : text().then((made) => (this.#stopped ? false : this.#host.notify(made)));
    });
    this.#told = told.then(
      () => undefined,
      () => undefined,
    );
    return told;
  }

  /** Add a text that starts no turn, after the texts made before it. */
  #noteText(text: string): Promise<void> {
    const noted = this.#told.then(() => this.#host.note(text));
    this.#told = noted.then(
      () => undefined,
      () => undefined,
    );
    return noted;
  }

  // --- the end of a run -------------------------------------------------------------

  #exited(
    at: number,
    how: {
      code: number | null;
      signal: string | null;
      stoppedByModule: boolean;
      timedOut: boolean;
      stderrHead: string;
      error?: string;
    },
  ): void {
    const run = this.#running;
    // An exit with no run on (the child ended between runs) changes nothing.
    if (run === undefined) return;
    this.#running = undefined;
    // Nothing is added after the run's end (extends.after does not cross
    // runs); its notice waits for its send.
    const open = this.#open;
    this.#open = undefined;
    run.code = how.code;
    run.signal = how.signal;
    if (how.timedOut) run.timedOut = true;
    this.#record = {
      ...this.#record,
      last_run: {
        started_at: run.startedAt,
        ended_at: at,
        code: how.code,
        signal: how.signal,
        ...(how.timedOut ? { timed_out: true } : {}),
        ...(how.error !== undefined ? { error: how.error } : {}),
      },
    };
    // The module stopped it (`until`, an abort), or an end began already:
    // the end is that one's.
    if (how.stoppedByModule || this.#ending) return;
    const last = this.#record.last_run;
    const failed = last !== undefined && isFailedRun(last);
    const pending = this.#pendingRun;
    this.#pendingRun = undefined;
    // With `boundary: "run"`, a failed run's output is neither told nor
    // compared (§4); with "line" and idle its pieces went as they came.
    // A recovery is told before the output of the run that recovered.
    if (!failed && this.#record.fail_noticed > 0) {
      const { id, spec } = this.#record;
      void this.#tell(watchRecoveryText(id, spec.description));
    }
    if (!failed) this.#record = { ...this.#record, failures: 0, fail_noticed: 0 };
    if (pending !== undefined && !failed) {
      this.#record = { ...this.#record, hash: pending.hash };
      this.#begin([{ piece: pending.piece, run: runAsNow(run) }], pending.hash, pending.group, at);
    }
    // With no debounce wait, the notice the child was adding after to
    // waited for them: none come after the run's end.
    if (open !== undefined && this.#plan.waitMs === 0) this.#close(at);
    void this.#afterRun(at, run, failed, how.stderrHead, how.error);
  }

  async #afterRun(
    at: number,
    run: RunInfo,
    failed: boolean,
    stderrHead: string,
    error: string | undefined,
  ): Promise<void> {
    const { restart, failAfter } = this.#plan;
    const { id, spec } = this.#record;
    if (failed) {
      const failures = this.#record.failures + 1;
      this.#record = { ...this.#record, failures };
      const failureText = watchFailureText(
        id,
        spec.description,
        failures,
        { ...run, ...(error !== undefined ? { error } : {}) },
        stderrHead,
      );
      if (restart.kind === "never") {
        // One run only: its failure is told at once (§6, WT-Q10).
        await this.#endNaturally(at, "failed", async () => {
          await this.#tell(failureText);
        });
        return;
      }
      const told = this.#record.fail_noticed;
      if ((failures === failAfter && told === 0) || (failures === 2 * failAfter && told === 1)) {
        this.#record = { ...this.#record, fail_noticed: told + 1 };
        void this.#tell(failureText);
      }
      if (restart.kind === "on_error") {
        this.#startAt(at + retryWaitMs(failures), at);
      } else {
        this.#armNextSlot(at);
      }
      this.#host.report(this.report);
      return;
    }
    switch (restart.kind) {
      case "never":
        await this.#endNaturally(at, "done");
        return;
      case "on_error":
        await this.#endNaturally(at, "succeeded", async () => {
          void this.#noteText(watchEndText(id, spec.description, "succeeded"));
        });
        return;
      case "every":
        this.#armNextSlot(at);
        this.#host.report(this.report);
    }
  }

  // --- the end of the registration ------------------------------------------------

  #untilReached(now: number): void {
    if (this.#ended || this.#ending) return;
    if (this.#running !== undefined) this.#host.stop(this.#record.id);
    const { id, spec } = this.#record;
    void this.#endNaturally(now, "until", async () => {
      void this.#noteText(watchEndText(id, spec.description, "until"));
    });
  }

  /** A natural end for `reason`: the first one begun is the only one. What
   * waits is sent, and once every notice went in (W18), `last` adds what the
   * end says, and the registration ends; unless it was stopped meanwhile
   * (`abort`, the Web UI), whose end it is then. */
  async #endNaturally(
    now: number,
    reason: WatchEndReason,
    last?: () => Promise<void>,
  ): Promise<void> {
    if (this.#ended || this.#ending) return;
    this.#ending = true;
    await this.#flush(now);
    if (this.#ended) return;
    await last?.();
    this.#finish(reason);
  }

  #finish(reason: WatchEndReason): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#startTimer?.cancel();
    this.#closeTimer?.cancel();
    this.#sendTimer?.cancel();
    this.#untilTimer?.cancel();
    this.#waiting = [];
    this.#closed = [];
    this.#open = undefined;
    this.#host.ended(this.#record.id, reason);
  }
}
