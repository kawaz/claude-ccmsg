// One registration of the tool `watch` as the module runs it (DR-0077 §3–§6,
// §10, 統括の判断): when its command starts (`restart`, `since`, `until`,
// `every`'s fixed times, `on_error`'s waits), which pieces of its output are
// told (`notify`) and how they are gathered into a notice (`debounce`,
// `throttle`, `queue`), how its failures are counted and told
// (`fail_after`), and when it ends. The watch child runs the command and cuts
// its output (W3); this decides.
//
// Nothing here touches the engine: the host it is given starts and stops the
// command, adds the texts to the conversation, reports to the daemon and
// keeps time, so the judge is tried against a clock the test moves.
import type { WatchChildEvent } from "@ccmsg/protocol/watch-child";
import {
  EMPTY_PIECE_HASH,
  isFailedRun,
  WATCH_DEBOUNCE_MAX_MS,
  WATCH_RETRY_FIRST_MS,
  WATCH_RETRY_MAX_MS,
  type WatchEndReason,
  watchEndText,
  watchFailureText,
  type WatchNoticePiece,
  type WatchNoticeRun,
  watchOutputText,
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
  /** Add a notice to the conversation and wake it when it stopped (§5,
   * §16): whether the text went in. */
  notify(text: string): Promise<boolean>;
  /** Add a text to the conversation without starting a turn (W16). */
  note(text: string): Promise<void>;
  /** Tell the daemon the record as it is now (§17). */
  report(record: WatchRecord): void;
  /** The registration ended for `reason`: forget it and tell the daemon. */
  ended(id: string, reason: WatchEndReason): void;
  /** The session the module runs it in now. */
  sessionId(): string;
}

/** A run of the command as its notices tell of it: when it started, and how
 * it ended once it did (a notice sent after its run ended says so). */
interface RunInfo extends WatchNoticeRun {
  startedAt: number;
  code?: number | null;
  signal?: string | null;
  timedOut?: boolean;
}

interface Queued {
  readonly piece: WatchNoticePiece;
  readonly run: RunInfo;
}

/** `on_error`'s wait before the next start after `failures` failures in a
 * row: 1 s, doubled per failure, 5 min at most (§3). */
export function retryWaitMs(failures: number): number {
  return Math.min(WATCH_RETRY_FIRST_MS * 2 ** Math.max(0, failures - 1), WATCH_RETRY_MAX_MS);
}

export class WatchJudge {
  #record: WatchRecord;
  readonly #plan: WatchPlan;
  readonly #host: JudgeHost;
  #startTimer: { cancel(): void } | undefined;
  #sendTimer: { cancel(): void } | undefined;
  #untilTimer: { cancel(): void } | undefined;
  /** The run on now: asked to start, until its `exit` (or `start_failed`). */
  #running: RunInfo | undefined;
  /** With `boundary: "run"`, the run's piece and its hash, held until the
   * run ends. */
  #pendingRun: { readonly piece: WatchNoticePiece; readonly hash: string } | undefined;
  #queue: Queued[] = [];
  #firstPendingAt: number | undefined;
  #lastArrivalAt = 0;
  #lastSentAt: number | undefined;
  /** With `every`, the index of the last time started (from `firstAt`). */
  #lastSlot = -1;
  #ended = false;
  /** The texts this registration adds go into the conversation one after
   * another, in the order they were made: each waits for the one before. */
  #told: Promise<void> = Promise.resolve();

  constructor(record: WatchRecord, host: JudgeHost) {
    this.#record = record;
    this.#plan = watchPlanOf(record.spec, record.registered_at);
    this.#host = host;
  }

  get id(): string {
    return this.#record.id;
  }

  get record(): WatchRecord {
    return this.#record;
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
        this.#message({ at: ev.at, bytes: ev.bytes, body: ev.body }, ev.hash, ev.at);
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
    this.#host.report(this.#record);
  }

  // --- output ---------------------------------------------------------------------

  #message(piece: WatchNoticePiece, hash: string, now: number): void {
    const run = this.#running;
    if (run === undefined) return;
    if (this.#plan.boundary === "run") {
      this.#pendingRun = { piece, hash };
      return;
    }
    this.#judge(piece, hash, run, now);
  }

  /** Whether a piece is told (§4): "changed" against the last piece
   * compared, "nonempty" when it is not empty once trimmed. */
  #judge(piece: WatchNoticePiece, hash: string, run: RunInfo, now: number): void {
    if (this.#plan.notify === "changed") {
      if (hash === this.#record.hash) return;
      this.#record = { ...this.#record, hash };
    } else if (hash === EMPTY_PIECE_HASH) {
      return;
    }
    this.#queue.push({ piece, run });
    while (this.#queue.length > this.#plan.queue) this.#queue.shift();
    this.#firstPendingAt ??= now;
    this.#lastArrivalAt = now;
    this.#armSend(now);
  }

  /** The time the gathered pieces go: when `debounce` has passed since the
   * last came (60 s from the first at most), and `throttle` since the last
   * notice. */
  #armSend(now: number): void {
    const { debounceMs, throttleMs } = this.#plan;
    const first = this.#firstPendingAt ?? now;
    const debounceAt =
      debounceMs > 0
        ? Math.min(this.#lastArrivalAt + debounceMs, first + WATCH_DEBOUNCE_MAX_MS)
        : this.#lastArrivalAt;
    const throttleAt = this.#lastSentAt === undefined ? debounceAt : this.#lastSentAt + throttleMs;
    const at = Math.max(debounceAt, throttleAt);
    this.#sendTimer?.cancel();
    this.#sendTimer = undefined;
    if (at <= now) {
      void this.#send(now);
      return;
    }
    this.#sendTimer = this.#host.after(at - now, (t) => {
      this.#sendTimer = undefined;
      void this.#send(t);
    });
  }

  async #send(now: number): Promise<void> {
    const items = this.#queue;
    if (items.length === 0) return;
    this.#queue = [];
    this.#firstPendingAt = undefined;
    this.#lastSentAt = now;
    const { id, spec } = this.#record;
    const delivered = await this.#tell(watchOutputText(id, spec.description, items));
    // Added in order, so a later notice is never recorded before this one;
    // the check keeps the record from going back all the same.
    const last = this.#record.last_notice;
    if (last === undefined || last.at <= now) {
      this.#record = {
        ...this.#record,
        last_notice: { at: now, session_id: this.#host.sessionId(), delivered },
      };
    }
    if (!this.#ended) this.#host.report(this.#record);
  }

  /** Send what is gathered now, whatever the waits: the registration ends. */
  async #flush(now: number): Promise<void> {
    this.#sendTimer?.cancel();
    this.#sendTimer = undefined;
    await this.#send(now);
  }

  /** Add a notice after the texts made before it: whether it went in. */
  #tell(text: string): Promise<boolean> {
    const told = this.#told.then(() => this.#host.notify(text));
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
    // The module stopped it (`until`, an abort): the end is the stopper's.
    if (how.stoppedByModule) return;
    const last = this.#record.last_run;
    const failed = last !== undefined && isFailedRun(last);
    const pending = this.#pendingRun;
    this.#pendingRun = undefined;
    // With `boundary: "run"`, a failed run's output is neither told nor
    // compared (§4); with "line" and idle its pieces went as they came.
    // A recovery is told before the output of the run that recovered.
    if (!failed && this.#record.fail_noticed > 0) {
      const { id, spec } = this.#record;
      void this.#tell(watchRecoveryText(id, spec.description, run.startedAt));
    }
    if (!failed) this.#record = { ...this.#record, failures: 0, fail_noticed: 0 };
    if (pending !== undefined && !failed) this.#judge(pending.piece, pending.hash, run, at);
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
        await this.#flush(at);
        await this.#tell(failureText);
        this.#finish("failed");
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
      this.#host.report(this.#record);
      return;
    }
    switch (restart.kind) {
      case "never":
        await this.#flush(at);
        this.#finish("done");
        return;
      case "on_error":
        await this.#flush(at);
        void this.#noteText(watchEndText(id, spec.description, "succeeded"));
        this.#finish("succeeded");
        return;
      case "every":
        this.#armNextSlot(at);
        this.#host.report(this.#record);
    }
  }

  // --- the end of the registration ------------------------------------------------

  #untilReached(now: number): void {
    if (this.#ended) return;
    if (this.#running !== undefined) this.#host.stop(this.#record.id);
    void this.#flush(now).then(() => {
      if (this.#ended) return;
      void this.#noteText(watchEndText(this.#record.id, this.#record.spec.description, "until"));
      this.#finish("until");
    });
  }

  #finish(reason: WatchEndReason): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#startTimer?.cancel();
    this.#sendTimer?.cancel();
    this.#untilTimer?.cancel();
    this.#queue = [];
    this.#host.ended(this.#record.id, reason);
  }
}
