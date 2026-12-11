// Whether every Claude Code process of a session has ended (DR-0080 §1), as
// the Status of a session a tab follows carries it (`process_ended`): the
// latest round of the agents poll that read every config dir the daemon
// serves whole has the dir the session's transcript really is in (its
// realpath) among them, lists no process of the session in any dir, and no
// run of the session's hooks module is live. The daemon need not have seen a
// process of it before (a session already stopped when the daemon started is
// ended after its first such round). A round that did not read every served
// dir whole changes nothing; a transcript outside the served dirs is never
// judged. A connection of the session closing is not its process ending. A
// round listing a process of it again (a restart, a resume of the same id),
// or a run of it named, takes the end out.
//
// Each round is handed to the daemon as the poller hands it (takeAgentsRound),
// so no poll timer and no `sessions/` file is involved; the transcript the
// Status is read from is a real file under the daemon's HOME. Where pushes
// race the answer or each other, the order is set by the test (a judgment
// that hands a round over as it is made, an unsubscribe before the push
// lands), never by waiting.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { readDaemonFrame, type AgentInfo } from "@ccmsg/protocol";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";
import {
  handleRequest,
  removeConn,
  takeAgentsRound,
  type Conn,
  type Daemon,
} from "../src/server.ts";
import { unsubscribeSessionStatus } from "../src/session-status.ts";
import { namedHandingRun, stubDaemon } from "./drive-request.ts";
import { servedReply } from "./helpers.ts";
import { type StandIn, startStandIn } from "./module-run.ts";

const SID = "e4d00000-0000-4000-8000-000000000001";

const tmpDir = perTestTmpDir();
const standIns: StandIn[] = [];
afterEach(async () => {
  for (const standIn of standIns.splice(0)) await standIn.stop();
});

interface Setup {
  daemon: Daemon;
  /** The config dir under HOME the transcript is found through
   * (`.claude-a`), served. */
  dirA: string;
  /** Another config dir under HOME (`.claude-b`), served. */
  dirB: string;
  /** A config dir outside HOME, not served. */
  dirC: string;
}

/** A daemon serving `.claude-a` and `.claude-b` under its HOME, with SID's
 * transcript in `.claude-a/projects/`. With `projectsElsewhere`,
 * `.claude-a/projects` is a symlink to the `projects/` of a dir the daemon
 * does not serve, which holds the transcript. */
function setup(options: { projectsElsewhere?: boolean } = {}): Setup {
  const base = fs.realpathSync(tmpDir("ccmsg-process-ended-"));
  const dirA = path.join(base, "home", ".claude-a");
  const dirB = path.join(base, "home", ".claude-b");
  const dirC = path.join(base, "elsewhere");
  fs.mkdirSync(path.join(dirB, "projects"), { recursive: true });
  fs.mkdirSync(dirA, { recursive: true });
  const projects = path.join(options.projectsElsewhere ? dirC : dirA, "projects");
  if (options.projectsElsewhere) {
    fs.mkdirSync(projects, { recursive: true });
    fs.symlinkSync(projects, path.join(dirA, "projects"));
  }
  const transcript = path.join(projects, "-p", `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(
    transcript,
    `${JSON.stringify({
      type: "user",
      uuid: "e4d00000-0000-4000-8000-0000000000a1",
      parentUuid: null,
      isSidechain: false,
      sessionId: SID,
      cwd: base,
      timestamp: "2026-12-11T00:00:00.000Z",
      message: { role: "user", content: "hi" },
    })}\n`,
  );
  const daemon = stubDaemon({ sessions: new Map() }, base);
  daemon.env = { ...daemon.env, CCMSG_CLAUDE_CONFIG_DIRS: `${dirA}:${dirB}` };
  return { daemon, dirA, dirB, dirC };
}

function row(pid: number, configDir: string): AgentInfo {
  return {
    pid,
    cwd: "/nonexistent/ccmsg-process-ended-cwd",
    kind: "interactive",
    startedAt: pid,
    sessionId: SID,
    config_dir: configDir,
  };
}

interface Followed {
  conn: Conn;
  /** `process_ended` of the subscribe's answer. */
  answer: boolean;
  /** `process_ended` of each `ev:"session_status"` pushed since, in order. */
  pushes: boolean[];
  /** Every line written to the connection, in order: `answer:<ended>` or
   * `push:<ended>`. */
  lines: string[];
}

/** Follow SID's Status on a user connection, and wait for the answer and the
 * pushes it set going. */
async function follow(daemon: Daemon): Promise<Followed> {
  const answered = Promise.withResolvers<void>();
  const followed: Followed = {
    conn: {
      identity: { role: "user" },
      subscribed: false,
      write(line) {
        const frame = readDaemonFrame(line.trimEnd());
        if (frame.kind === "invalid") {
          answered.reject(new Error(`outside the wire: ${line}`));
          return;
        }
        if (frame.kind === "event") {
          if (frame.event.ev === "session_status") {
            const ended = frame.event.process_ended === true;
            followed.pushes.push(ended);
            followed.lines.push(`push:${String(ended)}`);
          }
          return;
        }
        try {
          const ended =
            servedReply("session_status_subscribe", line.trimEnd()).process_ended === true;
          followed.answer = ended;
          followed.lines.push(`answer:${String(ended)}`);
          answered.resolve();
        } catch (e: unknown) {
          answered.reject(e);
        }
      },
    },
    answer: false,
    pushes: [],
    lines: [],
  };
  daemon.connections.add(followed.conn);
  handleRequest(
    daemon,
    followed.conn,
    JSON.stringify({ op: "session_status_subscribe", sid: SID, request_id: "q1" }),
  );
  await answered.promise;
  await settled(daemon);
  return followed;
}

/** Wait until SID's queued pushes have all landed (a push may queue another
 * behind it). */
async function settled(daemon: Daemon): Promise<void> {
  for (;;) {
    const chain = daemon.sessionStatus.subscriptions.get(SID)?.pushChain;
    if (chain === undefined) return;
    await chain;
    if (daemon.sessionStatus.subscriptions.get(SID)?.pushChain === chain) return;
  }
}

function hand(daemon: Daemon, agents: AgentInfo[], answeredDirs: string[]): Promise<void> {
  return takeAgentsRound(daemon, { begunAt: Date.now(), agents, answeredDirs });
}

/** Hand the daemon a round that read `answeredDirs` whole and listed
 * `agents`, and wait for the pushes it set going. */
async function round(daemon: Daemon, agents: AgentInfo[], answeredDirs: string[]): Promise<void> {
  await hand(daemon, agents, answeredDirs);
  await settled(daemon);
}

describe("process_ended: rounds", () => {
  test("the end of the session's only process is pushed", async () => {
    const { daemon, dirA, dirB } = setup();
    await round(daemon, [row(101, dirA)], [dirA, dirB]);
    const followed = await follow(daemon);
    expect(followed.answer).toBe(false);
    await round(daemon, [], [dirA, dirB]);
    expect(followed.pushes).toEqual([true]);
  });

  test("with two processes, the end of one is no end; the end of the second is", async () => {
    const { daemon, dirA, dirB } = setup();
    await round(daemon, [row(101, dirA), row(102, dirA)], [dirA, dirB]);
    const followed = await follow(daemon);
    await round(daemon, [row(102, dirA)], [dirA, dirB]);
    expect(followed.pushes).toEqual([]);
    await round(daemon, [], [dirA, dirB]);
    expect(followed.pushes).toEqual([true]);
  });

  test("a new process of the same session id (a restart, a resume) takes the end out", async () => {
    const { daemon, dirA, dirB } = setup();
    await round(daemon, [], [dirA, dirB]);
    const followed = await follow(daemon);
    expect(followed.answer).toBe(true);
    await round(daemon, [row(202, dirA)], [dirA, dirB]);
    expect(followed.pushes).toEqual([false]);
  });

  // A daemon started after the session stopped has never listed a process of
  // it: its first round that reads every served dir whole is what tells.
  test("a session no round has listed is ended by the first round that reads every served dir whole", async () => {
    const { daemon, dirA, dirB } = setup();
    const followed = await follow(daemon);
    expect(followed.answer).toBe(false);
    await round(daemon, [], [dirA, dirB]);
    expect(followed.pushes).toEqual([true]);
  });

  // A round that did not read a served dir whole leaves nothing to judge by:
  // no end is shown while it is so, and one shown goes.
  test("a round that did not read the transcript's dir whole shows no end", async () => {
    const { daemon, dirA, dirB } = setup();
    await round(daemon, [row(101, dirA)], [dirA, dirB]);
    const followed = await follow(daemon);
    // The dir did not read whole: its rows are left out, and it is not among
    // the dirs that answered.
    await round(daemon, [], [dirB]);
    expect(followed.pushes).toEqual([]);
    await round(daemon, [], [dirA, dirB]);
    await round(daemon, [], [dirB]);
    expect(followed.pushes).toEqual([true, false]);
  });

  // The end is shown, then a process of the same id starts with no hooks
  // module, recorded in a dir that does not read: what runs is not known, so
  // the end goes, and stays gone while the dir does not read.
  test("an end shown goes when another served dir stops reading, and stays gone", async () => {
    const { daemon, dirA, dirB } = setup();
    await round(daemon, [], [dirA, dirB]);
    const followed = await follow(daemon);
    expect(followed.answer).toBe(true);
    await round(daemon, [], [dirA]);
    await round(daemon, [], [dirA]);
    expect(followed.pushes).toEqual([false]);
    await round(daemon, [row(303, dirB)], [dirA, dirB]);
    expect(followed.pushes).toEqual([false]);
  });

  // The session's process is recorded in another served dir than its
  // transcript's: when that dir does not read, the round lists no process of
  // it, and says nothing of whether one runs.
  test("a round that did not read another served dir, where the process is, changes nothing", async () => {
    const { daemon, dirA, dirB } = setup();
    await round(daemon, [row(101, dirB)], [dirA, dirB]);
    const followed = await follow(daemon);
    expect(followed.answer).toBe(false);
    await round(daemon, [], [dirA]);
    expect(followed.pushes).toEqual([]);
    await round(daemon, [], [dirA, dirB]);
    expect(followed.pushes).toEqual([true]);
  });

  // A dir read only for the sessions that announced it lists no other
  // session of it.
  test("a transcript in a dir the daemon does not serve is not judged", async () => {
    const { daemon, dirA, dirB } = setup();
    daemon.env = { ...daemon.env, CCMSG_CLAUDE_CONFIG_DIRS: dirB };
    const followed = await follow(daemon);
    await round(daemon, [], [dirA, dirB]);
    expect(followed.answer).toBe(false);
    expect(followed.pushes).toEqual([]);
  });

  // `.claude-a/projects` leads to another dir's `projects/`: the transcript
  // is in that dir, which the daemon does not serve, so whether its process
  // runs is not known from the served dirs.
  test("a transcript reached through a projects/ symlink to an unserved dir is not judged", async () => {
    const { daemon, dirA, dirB } = setup({ projectsElsewhere: true });
    const followed = await follow(daemon);
    await round(daemon, [], [dirA, dirB]);
    expect(followed.answer).toBe(false);
    expect(followed.pushes).toEqual([]);
  });
});

// `.claude-a/projects` leads to the `projects/` of a served dir outside
// HOME, which holds the transcript, and is then moved to the `projects/` of
// an unserved dir: the next round reads where the transcript is anew.
test("process_ended: a projects/ symlink moved after the subscribe is read anew at the next round", async () => {
  const { daemon, dirA, dirB, dirC } = setup({ projectsElsewhere: true });
  const base = path.dirname(dirC);
  const dirS = path.join(base, "served-elsewhere");
  fs.cpSync(path.join(dirC, "projects"), path.join(dirS, "projects"), { recursive: true });
  const link = path.join(dirA, "projects");
  fs.rmSync(link);
  fs.symlinkSync(path.join(dirS, "projects"), link);
  daemon.env = { ...daemon.env, CCMSG_CLAUDE_CONFIG_DIRS: `${dirA}:${dirB}:${dirS}` };
  const all = [dirA, dirB, dirS];
  await round(daemon, [], all);
  const followed = await follow(daemon);
  expect(followed.answer).toBe(true);
  fs.rmSync(link);
  fs.symlinkSync(path.join(dirC, "projects"), link);
  await round(daemon, [], all);
  expect(followed.pushes).toEqual([false]);
});

describe("process_ended: the session's hooks module", () => {
  // The session runs with another CLAUDE_CONFIG_DIR than the served ones (its
  // process recorded in dirC), so no round lists it; its module's live run
  // tells that its process runs.
  test("a live run of the session's module, with no process listed, is no end", async () => {
    const { daemon, dirA, dirB, dirC } = setup();
    const standIn = await startStandIn();
    standIns.push(standIn);
    await namedHandingRun(daemon, SID, standIn, { configDir: dirC });
    const followed = await follow(daemon);
    await round(daemon, [], [dirA, dirB]);
    expect(followed.answer).toBe(false);
    // What the module's naming sets going (its facts) may push the Status;
    // none of it says the process has ended.
    expect(followed.pushes.every((ended) => !ended)).toBe(true);
  });

  test("a run of the session's module named takes the end out at once", async () => {
    const { daemon, dirA, dirB, dirC } = setup();
    await round(daemon, [], [dirA, dirB]);
    const followed = await follow(daemon);
    expect(followed.answer).toBe(true);
    const standIn = await startStandIn();
    standIns.push(standIn);
    await namedHandingRun(daemon, SID, standIn, { configDir: dirC });
    await settled(daemon);
    expect(followed.pushes.length).toBeGreaterThan(0);
    expect(followed.pushes.every((ended) => !ended)).toBe(true);
  });

  // The pipe of the session's hooks module closing (a module read again, a
  // relay process gone) is not the process ending: nothing is pushed for it,
  // and a round that still lists the process says it runs.
  test("the session's module connection closing is no end", async () => {
    const { daemon, dirA, dirB } = setup();
    const standIn = await startStandIn();
    standIns.push(standIn);
    const live = row(standIn.harnessPid, dirA);
    await round(daemon, [live], [dirA, dirB]);
    const run = await namedHandingRun(daemon, SID, standIn, { configDir: dirA });
    const followed = await follow(daemon);
    removeConn(daemon, run.conn);
    await settled(daemon);
    await round(daemon, [live], [dirA, dirB]);
    expect(followed.answer).toBe(false);
    expect(followed.pushes.every((ended) => !ended)).toBe(true);
  });

  // With the process outside the served dirs, the run's closing alone pushes
  // nothing; the next round, which finds no evidence of the process, does.
  test("with no process listed, a run's closing pushes nothing until the next round", async () => {
    const { daemon, dirA, dirB, dirC } = setup();
    const standIn = await startStandIn();
    standIns.push(standIn);
    await round(daemon, [], [dirA, dirB]);
    const run = await namedHandingRun(daemon, SID, standIn, { configDir: dirC });
    const followed = await follow(daemon);
    removeConn(daemon, run.conn);
    await settled(daemon);
    expect(followed.pushes.every((ended) => !ended)).toBe(true);
    await round(daemon, [], [dirA, dirB]);
    expect(followed.pushes.at(-1)).toBe(true);
  });
});

describe("process_ended: subscriptions", () => {
  // The round lands after the answer judged the session and before the answer
  // is written: the answer says what the judgment said, and a push after it
  // says the round's.
  test("a round landing while the subscribe's answer is on its way is pushed after the answer", async () => {
    const { daemon, dirA, dirB } = setup();
    await round(daemon, [row(101, dirA)], [dirA, dirB]);
    const judge = daemon.sessionStatus.processEnded;
    if (judge === undefined) throw new Error("the daemon's Status judges no process end");
    let handed = false;
    daemon.sessionStatus.processEnded = (sid, configDir) => {
      const ended = judge(sid, configDir);
      if (!handed) {
        handed = true;
        void hand(daemon, [], [dirA, dirB]);
      }
      return ended;
    };
    const followed = await follow(daemon);
    expect(handed).toBe(true);
    expect(followed.lines[0]).toBe("answer:false");
    expect(followed.lines.at(-1)).toBe("push:true");
  });

  test("two connections following the session each get the push once", async () => {
    const { daemon, dirA, dirB } = setup();
    await round(daemon, [row(101, dirA)], [dirA, dirB]);
    const first = await follow(daemon);
    const second = await follow(daemon);
    await round(daemon, [], [dirA, dirB]);
    expect(first.pushes).toEqual([true]);
    expect(second.pushes).toEqual([true]);
  });

  // The push is queued by the round, and the connection unsubscribes before
  // it lands: it is not written to.
  test("a connection that unsubscribed before the push landed gets none", async () => {
    const { daemon, dirA, dirB } = setup();
    await round(daemon, [row(101, dirA)], [dirA, dirB]);
    const leaving = await follow(daemon);
    const staying = await follow(daemon);
    const handed = hand(daemon, [], [dirA, dirB]);
    unsubscribeSessionStatus(daemon.sessionStatus, SID, leaving.conn);
    await handed;
    await settled(daemon);
    expect(leaving.pushes).toEqual([]);
    expect(staying.pushes).toEqual([true]);
  });

  test("after every connection unsubscribed, a round pushes nothing", async () => {
    const { daemon, dirA, dirB } = setup();
    await round(daemon, [row(101, dirA)], [dirA, dirB]);
    const followed = await follow(daemon);
    unsubscribeSessionStatus(daemon.sessionStatus, SID, followed.conn);
    expect(daemon.sessionStatus.subscriptions.has(SID)).toBe(false);
    await round(daemon, [], [dirA, dirB]);
    expect(followed.pushes).toEqual([]);
  });
});
