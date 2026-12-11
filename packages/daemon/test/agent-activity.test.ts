// What the agent tree's state of an agent is (DR-0025 §2): `active` from the
// facts that name it running a turn until AGENT_INACTIVE_AFTER_MS after the
// facts that no longer name it, `active` throughout when a turn starts again
// within that, and `inactive` for an agent no facts named. The clock and the
// timers are the test's, so no test waits.
import { describe, expect, test } from "bun:test";
import { AGENT_INACTIVE_AFTER_MS } from "@ccmsg/protocol";
import { AgentActivity } from "../src/agent-activity.ts";

const SID = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";

interface FakeTimer {
  at: number;
  fn: () => void;
  state: "armed" | "cancelled" | "fired";
}

/** A clock that moves only by `advance`, firing the timers due on the way
 * in the order they are due, each at its own time. */
function fakeClock(): {
  now: () => number;
  after: (ms: number, fn: () => void) => { cancel(): void };
  advance: (ms: number) => void;
  armed: () => number;
} {
  let now = 1_000_000;
  const timers: FakeTimer[] = [];
  return {
    now: () => now,
    after(ms, fn) {
      const timer: FakeTimer = { at: now + ms, fn, state: "armed" };
      timers.push(timer);
      return {
        cancel() {
          if (timer.state === "armed") timer.state = "cancelled";
        },
      };
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = timers
          .filter((t) => t.state === "armed" && t.at <= end)
          .toSorted((a, b) => a.at - b.at)[0];
        if (due === undefined) break;
        now = due.at;
        due.state = "fired";
        due.fn();
      }
      now = end;
    },
    armed: () => timers.filter((t) => t.state === "armed").length,
  };
}

function activity(): {
  clock: ReturnType<typeof fakeClock>;
  agents: AgentActivity;
  pushed: string[];
} {
  const clock = fakeClock();
  const pushed: string[] = [];
  const agents = new AgentActivity({
    now: clock.now,
    after: clock.after,
    wentInactive: (sid) => pushed.push(sid),
  });
  return { clock, agents, pushed };
}

describe("an agent's state from the facts' running agents", () => {
  test("a turn's start makes it active", () => {
    const { agents } = activity();
    expect(agents.stateOf(SID)("a1")).toBe("inactive");
    agents.take(SID, ["a1"]);
    expect(agents.stateOf(SID)("a1")).toBe("active");
  });

  test("right after the turn ends it stays active, and is inactive 3 minutes after", () => {
    const { clock, agents } = activity();
    agents.take(SID, ["a1"]);
    clock.advance(10_000);
    agents.take(SID, []);
    expect(agents.stateOf(SID)("a1")).toBe("active");
    clock.advance(AGENT_INACTIVE_AFTER_MS - 1);
    expect(agents.stateOf(SID)("a1")).toBe("active");
    clock.advance(1);
    expect(agents.stateOf(SID)("a1")).toBe("inactive");
  });

  // A long turn: however long it runs, nothing but its end makes it inactive.
  test("a turn running for longer than 3 minutes stays active", () => {
    const { clock, agents } = activity();
    agents.take(SID, ["a1"]);
    clock.advance(AGENT_INACTIVE_AFTER_MS * 10);
    expect(agents.stateOf(SID)("a1")).toBe("active");
  });

  test("a turn that starts again within 3 minutes keeps it active, counted from the later end", () => {
    const { clock, agents } = activity();
    agents.take(SID, ["a1"]);
    agents.take(SID, []);
    clock.advance(AGENT_INACTIVE_AFTER_MS - 1000);
    agents.take(SID, ["a1"]);
    clock.advance(2000);
    // Past 3 minutes from the first end: the second turn runs.
    expect(agents.stateOf(SID)("a1")).toBe("active");
    clock.advance(30_000);
    agents.take(SID, []);
    clock.advance(AGENT_INACTIVE_AFTER_MS - 1);
    expect(agents.stateOf(SID)("a1")).toBe("active");
    clock.advance(1);
    expect(agents.stateOf(SID)("a1")).toBe("inactive");
  });

  // A turn that starts after the 3 minutes ran out makes it active again.
  test("an inactive agent whose turn starts again is active", () => {
    const { clock, agents } = activity();
    agents.take(SID, ["a1"]);
    agents.take(SID, []);
    clock.advance(AGENT_INACTIVE_AFTER_MS);
    expect(agents.stateOf(SID)("a1")).toBe("inactive");
    agents.take(SID, ["a1"]);
    expect(agents.stateOf(SID)("a1")).toBe("active");
  });

  // The facts are sent whole: an agent they do not name is not running, and
  // one no facts named running is inactive (a daemon started again, a module
  // that read the running agents anew).
  test("an agent no facts named running is inactive", () => {
    const { agents } = activity();
    agents.take(SID, ["a1"]);
    expect(agents.stateOf(SID)("a2")).toBe("inactive");
    expect(agents.stateOf(OTHER)("a1")).toBe("inactive");
  });

  test("a daemon started again knows of no turn that ended", () => {
    const before = activity();
    before.agents.take(SID, ["a1", "a2"]);
    before.agents.take(SID, ["a2"]);
    const after = activity();
    after.agents.take(SID, ["a2"]);
    expect(after.agents.stateOf(SID)("a1")).toBe("inactive");
    expect(after.agents.stateOf(SID)("a2")).toBe("active");
  });

  test("facts that name the same agents again leave the end where it was", () => {
    const { clock, agents } = activity();
    agents.take(SID, ["a1"]);
    agents.take(SID, []);
    clock.advance(AGENT_INACTIVE_AFTER_MS - 1000);
    agents.take(SID, []);
    clock.advance(1000);
    expect(agents.stateOf(SID)("a1")).toBe("inactive");
  });

  test("the sessions are apart", () => {
    const { agents } = activity();
    agents.take(SID, ["a1"]);
    agents.take(OTHER, ["a1"]);
    agents.take(OTHER, []);
    agents.take(SID, []);
    agents.take(OTHER, ["a2"]);
    expect(agents.stateOf(SID)("a1")).toBe("active");
    expect(agents.stateOf(OTHER)("a1")).toBe("active");
    agents.forget(OTHER);
    expect(agents.stateOf(OTHER)("a2")).toBe("inactive");
    expect(agents.stateOf(SID)("a1")).toBe("active");
  });
});

// The 3 minutes running out is no facts and no transcript line: the status is
// pushed for it, once each time an agent becomes inactive.
describe("the push when an agent becomes inactive", () => {
  test("pushed when the 3 minutes run out, and not before", () => {
    const { clock, agents, pushed } = activity();
    agents.take(SID, ["a1", "a2"]);
    agents.take(SID, ["a2"]);
    clock.advance(60_000);
    agents.take(SID, []);
    clock.advance(AGENT_INACTIVE_AFTER_MS - 60_000 - 1);
    expect(pushed).toEqual([]);
    clock.advance(1);
    expect(pushed).toEqual([SID]);
    expect(agents.stateOf(SID)("a1")).toBe("inactive");
    expect(agents.stateOf(SID)("a2")).toBe("active");
    clock.advance(60_000);
    expect(pushed).toEqual([SID, SID]);
    expect(agents.stateOf(SID)("a2")).toBe("inactive");
    expect(clock.armed()).toBe(0);
  });

  test("a turn that starts again within 3 minutes moves the push to its end", () => {
    const { clock, agents, pushed } = activity();
    agents.take(SID, ["a1"]);
    agents.take(SID, []);
    clock.advance(60_000);
    agents.take(SID, ["a1"]);
    clock.advance(AGENT_INACTIVE_AFTER_MS * 2);
    expect(pushed).toEqual([]);
    agents.take(SID, []);
    clock.advance(AGENT_INACTIVE_AFTER_MS);
    expect(pushed).toEqual([SID]);
  });

  test("no timer is left once the session is forgotten or the daemon stops", () => {
    const { clock, agents, pushed } = activity();
    agents.take(SID, ["a1"]);
    agents.take(SID, []);
    agents.take(OTHER, ["a1"]);
    agents.take(OTHER, []);
    agents.forget(SID);
    expect(clock.armed()).toBe(1);
    agents.stop();
    expect(clock.armed()).toBe(0);
    clock.advance(AGENT_INACTIVE_AFTER_MS);
    expect(pushed).toEqual([]);
  });
});
