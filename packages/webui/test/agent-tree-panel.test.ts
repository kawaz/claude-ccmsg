import type {
  AgentTreeNode,
  AgentTreeWorkflowGroup,
  AgentTreeWorkflowPhase,
  SessionStatusSnapshot,
  SessionWorkflowStatus,
} from "@ccmsg/protocol";
import { describe, expect, test } from "bun:test";
import {
  agentNodeHref,
  agentTimelineHrefsByName,
  answersNoTurn,
  countNodeErrors,
  countPhaseErrors,
  countRunErrors,
  dotProps,
  isRunActive,
  runDotProps,
  type NodeStateResolver,
} from "../src/client/components/agent-tree-view.ts";

function node(over: Partial<AgentTreeNode> & Pick<AgentTreeNode, "agent_id">): AgentTreeNode {
  return {
    kind: "subagent",
    spawn_depth: 0,
    state: "inactive",
    children: [],
    ...over,
  };
}

describe("agentNodeHref (workflow member の TL リンク)", () => {
  // workflow 配下の agent へ
  // `agent/sub/<id>` を張ると、transcript は
  // `subagents/workflows/<runId>/agent-<id>.jsonl` にあるため daemon が
  // 解決できず "agent transcript not found" になる。
  test("workflow_member は runId 付きの wf 形になる", () => {
    expect(
      agentNodeHref(
        "c6acf819-3bc6-4055-955b-b49f67f7afe8",
        node({
          agent_id: "aa9b5766228ee68a7",
          kind: "workflow_member",
          workflow_id: "wf_aa34c49a-9f1",
        }),
      ),
    ).toBe(
      "/s/c6acf819-3bc6-4055-955b-b49f67f7afe8/timeline/agent/wf/wf_aa34c49a-9f1/aa9b5766228ee68a7",
    );
  });

  test("workflow_id を持たない subagent は従来通り sub 形", () => {
    expect(agentNodeHref("s1", node({ agent_id: "a123456" }))).toBe(
      "/s/s1/timeline/agent/sub/a123456",
    );
  });

  // teammate は agentId ではなく teammate 名が観測可能な identity (locator.ts)。
  test("teammate は workflow_id の有無に関わらず tm 形", () => {
    expect(agentNodeHref("s1", node({ agent_id: "a123456", teammate_name: "reviewer" }))).toBe(
      "/s/s1/timeline/agent/tm/reviewer",
    );
  });
});

describe("dotProps (state → dot 色語彙の正規化)", () => {
  // 同じく workflow drilldown の state 語彙 (running/done/…) は
  // CSS の status-teammate-dot-* に無く、正規化前は全部が未定義 class に
  // なって running と done が同じ見た目だった。
  test("running と done が別の class になる", () => {
    const running = dotProps("running").class;
    const done = dotProps("done").class;
    expect(running).toBe("status-teammate-dot status-teammate-dot-active");
    expect(done).toBe("status-teammate-dot status-teammate-dot-stopped");
    expect(running).not.toBe(done);
  });

  // fold の spawned は起動の指令で動いている teammate で、active と同じ色と動き
  // (kawaz 2026-11-24)。spawned の色は始まっていない workflow member が使う。
  test("progress と spawned は active、pending は spawned に寄る", () => {
    expect(dotProps("progress").class).toBe("status-teammate-dot status-teammate-dot-active");
    expect(dotProps("spawned").class).toBe("status-teammate-dot status-teammate-dot-active");
    expect(dotProps("pending").class).toBe("status-teammate-dot status-teammate-dot-spawned");
  });

  // error は対応する dot class が CSS に無いので色だけ直接当てる。
  test("error / failed は danger 色", () => {
    for (const state of ["error", "failed"]) {
      expect(dotProps(state)).toEqual({
        class: "status-teammate-dot",
        style: "color: var(--danger)",
      });
    }
  });

  test("CSS に class がある state はそのまま通す", () => {
    for (const state of ["active", "idle", "stopped", "unknown"]) {
      expect(dotProps(state).class).toBe(`status-teammate-dot status-teammate-dot-${state}`);
    }
  });

  // state は open-set。未知語彙が来ても無色 (= 区別不能) に落ちないよう
  // unknown へ寄せる。
  test("未知の state は unknown に寄る", () => {
    expect(dotProps("brand-new-state").class).toBe(
      "status-teammate-dot status-teammate-dot-unknown",
    );
  });
});

// 何を保証するか (DR-0025 §2): run が active かは member の state (daemon が
// イベントで決めたもの) だけで決まり、run の記録の done / total は使わない。
describe("isRunActive (run 行 dot と inactive の判定の共有判定)", () => {
  const phaseOf = (members: AgentTreeNode[]): AgentTreeWorkflowPhase => ({
    index: 1,
    title: "p",
    done: 0,
    total: members.length,
    members,
  });
  const runOf = (over: Partial<AgentTreeWorkflowGroup>): AgentTreeWorkflowGroup => ({
    workflow_id: "wf_a1b2c3d4-e5f",
    done: 2,
    total: 6,
    phases: [],
    unassigned: [],
    ...over,
  });

  test("phase の member に active があれば active (done < total でも done === total でも)", () => {
    const phases = [phaseOf([node({ agent_id: "a1" }), node({ agent_id: "a2", state: "active" })])];
    expect(isRunActive(runOf({ phases }))).toBe(true);
    expect(isRunActive(runOf({ phases, done: 6 }))).toBe(true);
  });

  test("phase の決まっていない member に active があれば active", () => {
    expect(isRunActive(runOf({ unassigned: [node({ agent_id: "a1", state: "active" })] }))).toBe(
      true,
    );
  });

  test("member がすべて inactive なら、done < total でも inactive", () => {
    const phases = [phaseOf([node({ agent_id: "a1" })])];
    expect(isRunActive(runOf({ phases, unassigned: [node({ agent_id: "a2" })] }))).toBe(false);
  });

  test("member の無い run は inactive (total 0 も)", () => {
    expect(isRunActive(runOf({ done: 0, total: 0 }))).toBe(false);
  });
});

// 「ワークスペースの一部がエラーしてても、フォルド全て開くまで
// 分からない」。error は最下層 member 行にしか出ていなかったので、祖先行
// (phase / run / セクション) に伝播させる集計を純関数として検証する。
describe("error の祖先伝播 (畳んだ行から異常が分かる)", () => {
  // 行の組み立てと同じ (workflow drilldown 由来の state → node.state)。node の
  // state は active / inactive だけなので、error は drilldown の state から来る。
  const byDrill = (drill: Record<string, string>): NodeStateResolver => {
    return (n) => drill[n.agent_id] ?? n.state;
  };

  const phase = (index: number, members: AgentTreeNode[]): AgentTreeWorkflowPhase => ({
    index,
    title: `phase ${index}`,
    done: 0,
    total: members.length,
    members,
  });
  const run = (over: Partial<AgentTreeWorkflowGroup> = {}): AgentTreeWorkflowGroup => ({
    workflow_id: "wf_e1deb606-05d",
    done: 3,
    total: 4,
    phases: [],
    unassigned: [],
    ...over,
  });

  test("error / failed を数え、それ以外は数えない", () => {
    const nodes = [
      node({ agent_id: "a1" }),
      node({ agent_id: "a2" }),
      node({ agent_id: "a3", state: "active" }),
      node({ agent_id: "a4" }),
    ];
    const drill = byDrill({ a1: "error", a2: "failed", a3: "running", a4: "done" });
    expect(countNodeErrors(nodes, drill)).toBe(2);
  });

  test("孫以下の error も数える (children を再帰)", () => {
    const nodes = [
      node({
        agent_id: "parent",
        state: "active",
        children: [node({ agent_id: "child" })],
      }),
    ];
    expect(countNodeErrors(nodes, byDrill({ child: "error" }))).toBe(1);
  });

  // node.state は active / inactive だけで error を持たない。集計が node.state
  // だけを見ると 0 件になってしまう。
  test("drilldown 由来の state で判定する", () => {
    const members = [node({ agent_id: "a1" })];
    expect(countPhaseErrors(phase(2, members), byDrill({}))).toBe(0);
    expect(countPhaseErrors(phase(2, members), byDrill({ a1: "error" }))).toBe(1);
  });

  test("run は全 phase と phase 未確定 bucket を合算する", () => {
    const r = run({
      phases: [phase(1, [node({ agent_id: "a1" })]), phase(2, [node({ agent_id: "a2" })])],
      unassigned: [node({ agent_id: "a3" })],
    });
    expect(countRunErrors(r, byDrill({ a1: "done", a2: "error", a3: "error" }))).toBe(2);
  });

  test("error が無ければ 0 (バッジ非表示の条件)", () => {
    expect(
      countRunErrors(
        run({ phases: [phase(1, [node({ agent_id: "a1" })])] }),
        byDrill({ a1: "done" }),
      ),
    ).toBe(0);
  });
});

describe("runDotProps (active と error の 2 軸を両方読ませる)", () => {
  const live = {
    workflow_id: "wf_x",
    done: 3,
    total: 4,
    phases: [],
    unassigned: [node({ agent_id: "a1", state: "active" })],
  };
  const finished = {
    workflow_id: "wf_x",
    done: 3,
    total: 4,
    phases: [],
    unassigned: [node({ agent_id: "a1" })],
  };

  test("error 無しは active / inactive の色分けのみ", () => {
    expect(runDotProps(live, 0)).toEqual(dotProps("running"));
    expect(runDotProps(finished, 0)).toEqual(dotProps("done"));
  });

  // active の緑を error 色で塗り潰すと「動いているのか止まったのか」が読めなく
  // なるので、active の色 + halo で両方出す。
  test("active + error は active の色を保ったまま halo を足す", () => {
    const props = runDotProps(live, 1);
    expect(props.class).toContain("status-teammate-dot-active");
    expect(props.class).toContain("status-teammate-dot-error-halo");
  });

  test("inactive の run の error は danger 色そのもの", () => {
    expect(runDotProps(finished, 1)).toEqual(dotProps("error"));
  });
});

describe("agentTimelineHrefsByName (Timeline の 🤖 カードの名前のリンク、DR-0025 §6)", () => {
  // 何を保証するか: workflow の agent は掘り下げの label で TL へリンクし、
  // pause / resume で同じ run の Workflow の結果が 2 つあっても (同じ agent が
  // 2 回並んでも) リンクは残る。別の agent が同じ label を持つ時と、teammate
  // の名前と重なる label はリンクにしない。
  const SID = "11111111-2222-4333-8444-555555555555";
  const RUN = "wf_00112233-abc";
  function workflow(
    taskId: string,
    runId: string,
    agents: { agent_id: string; label: string }[],
    startedAt = "2026-11-11T00:00:00.000Z",
  ): SessionWorkflowStatus {
    return {
      task_id: taskId,
      name: "flow",
      status: "completed",
      started_at: startedAt,
      run_id: runId,
      agents: agents.map((a) => ({ ...a, state: "done" })),
    };
  }
  function snapshotOf(
    workflows: SessionWorkflowStatus[],
    teammates: string[] = [],
  ): SessionStatusSnapshot {
    return {
      todos: [],
      background: [],
      workflows,
      teammates: teammates.map((name) => ({ name, spawned: true, state: "idle" })),
    };
  }

  test("pause / resume で同じ run が 2 つの項目を持っても、その run の agent のリンクは残る", () => {
    const agents = [
      { agent_id: "a1111111", label: "reader" },
      { agent_id: "a2222222", label: "writer" },
    ];
    const hrefs = agentTimelineHrefsByName(
      SID,
      snapshotOf([
        workflow("w-first", RUN, agents),
        workflow("w-resumed", RUN, agents, "2026-11-11T01:00:00.000Z"),
      ]),
    );
    expect(hrefs.get("reader")).toBe(`/s/${SID}/timeline/agent/wf/${RUN}/a1111111`);
    expect(hrefs.get("writer")).toBe(`/s/${SID}/timeline/agent/wf/${RUN}/a2222222`);
  });

  test("別の agent が同じ label を持つ時はリンクにしない (同じ run の中でも、別の run でも)", () => {
    const within = agentTimelineHrefsByName(
      SID,
      snapshotOf([
        workflow("w1", RUN, [
          { agent_id: "a1111111", label: "reader" },
          { agent_id: "a2222222", label: "reader" },
        ]),
      ]),
    );
    expect(within.has("reader")).toBe(false);
    const across = agentTimelineHrefsByName(
      SID,
      snapshotOf([
        workflow("w1", RUN, [{ agent_id: "a1111111", label: "reader" }]),
        workflow("w2", "wf_99887766-def", [{ agent_id: "a3333333", label: "reader" }]),
      ]),
    );
    expect(across.has("reader")).toBe(false);
  });

  test("teammate は名前でリンクし、それと重なる workflow の label はリンクにしない", () => {
    const hrefs = agentTimelineHrefsByName(
      SID,
      snapshotOf([workflow("w1", RUN, [{ agent_id: "a1111111", label: "worker" }])], ["worker"]),
    );
    expect(hrefs.get("worker")).toBe(`/s/${SID}/timeline/agent/tm/worker`);
  });
});

// Whether the thread a Timeline shows answers no turn now, for the mark at the
// end of the Timeline (how long ago its last turn ended, DR-0054 §4). The mark
// is shown only on a word that the thread is not running: a wrong "not
// running" would show "3分" under a thread that is answering, so every case
// where nothing says is false, never a guess (no "the last row is old, so it
// must have ended").
//
// Where the word comes from, by the thread:
//
// | thread                  | not running when                                        |
// |-------------------------|---------------------------------------------------------|
// | main (agent null)       | the module's `turn.state` is `idle`                      |
// | subagent (agentId)      | the module's `subagents` list is there and lacks the id  |
// | teammate (name)         | the same, by the id the agent tree gives the name        |
// | workflow (runId+agentId)| the run's record says `done` / `error`, and the module   |
// |                         | does not list the id                                     |
//
// The module's list holds the loops that run a turn now in the session's
// process: subagents, and in-process teammates (whose turns carry their agent
// id). A subagent that ended and a teammate waiting for work are not in it.
// A workflow's agents are not shown to be in it, so for them the list's
// silence says nothing and the run's record decides.
describe("answersNoTurn (the mark at the end of a Timeline)", () => {
  const BASE: SessionStatusSnapshot = { todos: [], workflows: [], background: [] };
  const WF_RUN = "wf_11223344-abc";

  function runOf(states: Record<string, string>): SessionWorkflowStatus {
    return {
      task_id: "t1",
      name: "wf",
      status: "running",
      started_at: "2026-11-17T00:00:00Z",
      run_id: WF_RUN,
      agents: Object.entries(states).map(([agent_id, state]) => ({ agent_id, state })),
    };
  }

  // Nothing in: no thread is known to be anything.
  test("is false without a status, for any thread", () => {
    expect(answersNoTurn(undefined, null)).toBe(false);
    expect(answersNoTurn(undefined, { agentId: "a1" })).toBe(false);
  });

  // The main thread: only the module's `idle`. `responding` runs a turn, and
  // a session without the module has no `turn` at all.
  test("the main thread: the module's idle only", () => {
    expect(answersNoTurn({ ...BASE, turn: { state: "idle", since: "t" } }, null)).toBe(true);
    expect(answersNoTurn({ ...BASE, turn: { state: "responding", since: "t" } }, null)).toBe(false);
    expect(answersNoTurn(BASE, null)).toBe(false);
  });

  // A subagent: out of the module's list is not running; in it is; no list
  // (no module, or not said yet) is unknown. The main thread's `turn` is not
  // the subagent's: an idle main thread says nothing of it.
  test("a subagent: out of the module's list of running loops", () => {
    const agent = { agentId: "a1" };
    expect(answersNoTurn({ ...BASE, subagents: [] }, agent)).toBe(true);
    expect(answersNoTurn({ ...BASE, subagents: [{ id: "a2" }] }, agent)).toBe(true);
    expect(answersNoTurn({ ...BASE, subagents: [{ id: "a1" }] }, agent)).toBe(false);
    expect(answersNoTurn({ ...BASE, turn: { state: "idle", since: "t" } }, agent)).toBe(false);
  });

  // A teammate's Timeline names it by its name; the module lists it by its
  // agent id, which the agent tree's teammate node gives. Without the node
  // (the tree not in, or no such teammate) the id is unknown, and so is
  // whether it runs.
  test("a teammate: by the id the agent tree gives its name", () => {
    const agent = { teammate: "worker" };
    const tree = {
      agents: [node({ agent_id: "aworker-1", kind: "teammate", teammate_name: "worker" })],
      workflows: [],
    };
    expect(answersNoTurn({ ...BASE, agent_tree: tree, subagents: [] }, agent)).toBe(true);
    expect(
      answersNoTurn({ ...BASE, agent_tree: tree, subagents: [{ id: "aworker-1" }] }, agent),
    ).toBe(false);
    expect(answersNoTurn({ ...BASE, subagents: [] }, agent)).toBe(false);
    expect(answersNoTurn({ ...BASE, agent_tree: tree, subagents: [] }, { teammate: "other" })).toBe(
      false,
    );
  });

  // A workflow's agent: the run's record decides. `done` and `error` have
  // ended (with or without the module); `running` / `progress`, an agent the
  // run does not list, and a run not in the status are unknown or running.
  // The module listing it running (a message woke it) wins over the record.
  test("a workflow's agent: the run's record says it ended", () => {
    const agent = { runId: WF_RUN, agentId: "a1" };
    expect(answersNoTurn({ ...BASE, workflows: [runOf({ a1: "done" })] }, agent)).toBe(true);
    expect(answersNoTurn({ ...BASE, workflows: [runOf({ a1: "error" })] }, agent)).toBe(true);
    expect(answersNoTurn({ ...BASE, workflows: [runOf({ a1: "running" })] }, agent)).toBe(false);
    expect(answersNoTurn({ ...BASE, workflows: [runOf({ a1: "progress" })] }, agent)).toBe(false);
    expect(answersNoTurn({ ...BASE, workflows: [runOf({ a2: "done" })] }, agent)).toBe(false);
    expect(answersNoTurn({ ...BASE, subagents: [] }, agent)).toBe(false);
    expect(
      answersNoTurn(
        { ...BASE, workflows: [runOf({ a1: "done" })], subagents: [{ id: "a1" }] },
        agent,
      ),
    ).toBe(false);
  });
});

// 何を保証するか (DR-0020 Addendum 2026-11-06): 区画の中は model の見出しで分ける。
