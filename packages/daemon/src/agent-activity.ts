// Whether each agent of a session is active, for the agent tree (DR-0025
// §2). An agent is active from the start of a turn until
// AGENT_INACTIVE_AFTER_MS after the turn ended, and a turn that starts within
// that keeps it active; subagents of any depth, teammates and a workflow's
// members alike. What says a turn runs is the session's hooks module alone:
// its facts name the agents running a turn now (`subagents`), sent whole on
// each change. The daemon notes, on its own clock, when an agent left that
// list as it takes the facts. Memory only: a daemon started again knows of no
// turn that ended, and an agent the module does not name running is inactive.
import { AGENT_INACTIVE_AFTER_MS, type AgentTreeNodeState } from "@ccmsg/protocol";

export interface AgentActivityDeps {
  now(): number;
  after(ms: number, fn: () => void): { cancel(): void };
  /** An agent of `sid` became inactive, which no facts or transcript line
   * says: the session's status is pushed for it. */
  wentInactive(sid: string): void;
}

/** One session's agents as the facts last named them. */
interface SessionAgents {
  /** The agents running a turn now. */
  running: ReadonlySet<string>;
  /** The agents whose turn ended less than AGENT_INACTIVE_AFTER_MS ago, and
   * when the daemon took the facts that no longer named them. */
  ended: Map<string, number>;
  /** Fires when the earliest of `ended` runs out. */
  timer?: { cancel(): void };
}

/** Each agent's state in a session, for the agent ids of its tree. */
export type AgentStateOf = (agentId: string) => AgentTreeNodeState;

/** Every agent inactive: a session no facts have named agents of. */
export const NO_ACTIVE_AGENT: AgentStateOf = () => "inactive";

export class AgentActivity {
  readonly #deps: AgentActivityDeps;
  readonly #bySid = new Map<string, SessionAgents>();

  constructor(deps: AgentActivityDeps) {
    this.#deps = deps;
  }

  /** The agents of `sid` running a turn now, as the facts just taken name
   * them: one named before and not now ended its turn now. */
  take(sid: string, running: readonly string[]): void {
    const now = this.#deps.now();
    const held = this.#bySid.get(sid);
    held?.timer?.cancel();
    const next = new Set(running);
    const ended = new Map<string, number>();
    for (const [id, at] of held?.ended ?? []) {
      if (!next.has(id) && isWithin(at, now)) ended.set(id, at);
    }
    for (const id of held?.running ?? []) {
      if (!next.has(id)) ended.set(id, now);
    }
    const agents: SessionAgents = { running: next, ended };
    this.#bySid.set(sid, agents);
    this.#schedule(sid, agents);
  }

  /** Each agent's state in `sid` now. */
  stateOf(sid: string): AgentStateOf {
    const agents = this.#bySid.get(sid);
    if (agents === undefined) return NO_ACTIVE_AGENT;
    const now = this.#deps.now();
    return (agentId) =>
      agents.running.has(agentId) || isWithin(agents.ended.get(agentId), now)
        ? "active"
        : "inactive";
  }

  /** Drop `sid` (the session ended). */
  forget(sid: string): void {
    this.#bySid.get(sid)?.timer?.cancel();
    this.#bySid.delete(sid);
  }

  /** Drop every session (the daemon is stopping): a timer left armed keeps
   * the process alive. */
  stop(): void {
    for (const agents of this.#bySid.values()) agents.timer?.cancel();
    this.#bySid.clear();
  }

  /** Arm the timer for the earliest turn end of `agents` to run out. */
  #schedule(sid: string, agents: SessionAgents): void {
    agents.timer = undefined;
    if (agents.ended.size === 0) return;
    const earliest = Math.min(...agents.ended.values());
    const wait = Math.max(0, earliest + AGENT_INACTIVE_AFTER_MS - this.#deps.now());
    agents.timer = this.#deps.after(wait, () => {
      if (this.#bySid.get(sid) !== agents) return;
      const now = this.#deps.now();
      for (const [id, at] of agents.ended) {
        if (!isWithin(at, now)) agents.ended.delete(id);
      }
      this.#schedule(sid, agents);
      this.#deps.wentInactive(sid);
    });
  }
}

/** Whether a turn that ended at `at` keeps its agent active at `now`. */
function isWithin(at: number | undefined, now: number): boolean {
  return at !== undefined && now - at < AGENT_INACTIVE_AFTER_MS;
}
