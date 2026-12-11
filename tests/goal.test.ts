// Intent: goal continuations persist the system_reminder control tag expected by Pi.
import { describe, expect, it } from "vitest";
import { filterGoalContextMessages, registerGoalSupport, UPDATE_GOAL_TOOL_NAME } from "../src/goal/index.js";
import { buildGoalBudgetLimitPrompt } from "../src/goal/prompts.js";
import { GOAL_STATE_ENTRY_TYPE, parseTokenBudget, tokenDeltaFromUsage, type GoalState } from "../src/goal/state.js";
import { createToolRegistry } from "./helpers.js";

function assistantMessage(
  stopReason: "pending" | "stop" | "length" | "toolUse" | "error" | "aborted",
  usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number } = {},
) {
  return {
    role: "assistant" as const,
    content: [],
    api: "openai-responses",
    provider: "test",
    model: "test-model",
    stopReason,
    usage: {
      input: usage.input ?? 0,
      output: usage.output ?? 0,
      cacheRead: usage.cacheRead ?? 0,
      cacheWrite: usage.cacheWrite ?? 0,
      totalTokens: usage.totalTokens ?? 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: Date.now(),
  };
}

function latestGoal(registry: ReturnType<typeof createToolRegistry>): GoalState | null {
  const entry = registry.getEntries()
    .filter((item) => item.customType === GOAL_STATE_ENTRY_TYPE)
    .at(-1);
  return entry?.data?.goal ?? null;
}

async function finishAgentRun(
  registry: ReturnType<typeof createToolRegistry>,
  message = assistantMessage("stop"),
): Promise<void> {
  await registry.emit("agent_start", { type: "agent_start" });
  await registry.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() });
  await registry.emit("turn_end", { type: "turn_end", turnIndex: 0, message, toolResults: [] });
  await registry.emit("agent_end", { type: "agent_end", messages: [message] });
  await registry.emit("agent_settled", { type: "agent_settled" });
}

describe("goal support", () => {
  it("rejects command budgets that round below one token", () => {
    // Intent: a positive decimal must not create an unrestorable zero-budget goal after rounding.
    expect(parseTokenBudget("--tokens 0.4 Inspect the repository")).toMatchObject({
      tokenBudget: null,
      error: "Token budget must be at least 1 token.",
    });
    expect(parseTokenBudget("--tokens 0.6 Inspect the repository")).toEqual({
      objective: "Inspect the repository",
      tokenBudget: 1,
    });
  });

  it.each([
    ["Inspect the repository --tokens", "--tokens requires a value"],
    ["--tokens= Inspect the repository", "--tokens requires a value"],
    ["--tokens 50k Inspect the repository --tokens=2m", "--tokens may only be specified once"],
    ["--tokens --tokens=50k Inspect the repository", "--tokens may only be specified once"],
  ])("rejects invalid goal command %s without changing state or starting a turn", async (args, error) => {
    // Auto-confirm replacement so an invalid budget reaching the goal setter cannot be masked.
    const registry = createToolRegistry({ ui: { confirm: () => true } });
    const handle = registerGoalSupport(registry.pi as never);
    const runInvalid = () => registry.runCommand("goal", args);

    await runInvalid();
    expect(handle.active).toBe(false);
    expect(registry.getEntries()).toHaveLength(0);
    expect(registry.getMessageSends()).toHaveLength(0);
    expect(registry.getNotifications().at(-1)).toMatchObject({ message: expect.stringContaining(error) });

    await registry.runCommand("goal", "Original objective --tokens 10k");
    const entries = registry.getEntries();
    const sends = registry.getMessageSends();
    await runInvalid();
    expect(registry.getEntries()).toEqual(entries);
    expect(registry.getMessageSends()).toEqual(sends);
    expect(registry.getNotifications().at(-1)).toMatchObject({ message: expect.stringContaining(error) });
  });

  it("exposes the current active lifecycle state through its handle", async () => {
    // Intent: external lifecycle consumers can observe whether goal mode will continue without
    // mutating or duplicating the goal state machine.
    const registry = createToolRegistry();
    const handle = registerGoalSupport(registry.pi as never);

    expect(handle.active).toBe(false);
    await registry.runCommand("goal", "Keep working");
    expect(handle.active).toBe(true);
    await registry.runCommand("goal", "pause");
    expect(handle.active).toBe(false);
  });

  it("steers a user-set goal or starts it immediately while idle", async () => {
    // Intent: one goal-set message gives streaming and idle users equivalent behavior: Pi steers
    // a running agent, or starts a new goal-set turn when no agent is running.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);

    await registry.runCommand("goal", "Ship the verified feature");
    expect(registry.getMessageSends()).toHaveLength(1);
    expect(registry.getMessageSends()[0]).toMatchObject({
      message: { details: { kind: "goal_set" } },
      options: { triggerTurn: true, deliverAs: "steer" },
    });

    await finishAgentRun(registry, assistantMessage("stop", {
      input: 10,
      output: 5,
      cacheRead: 1_000,
      cacheWrite: 2,
      totalTokens: 1_017,
    }));

    expect(registry.getMessageSends()).toHaveLength(2);
    expect(registry.getMessageSends()[1]).toMatchObject({
      message: { details: { kind: "continuation" } },
      options: { triggerTurn: true },
    });
    expect(latestGoal(registry)).toMatchObject({ status: "active", tokensUsed: 17 });
  });

  it("defers automatic continuation while the session owns unfinished jobs", async () => {
    // Intent: a goal must not compete with active background jobs, and the last receipt run
    // gets the ordinary settled-time continuation decision once no jobs remain.
    let unfinishedJobs = true;
    const checkedSessions: string[] = [];
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never, {
      hasUnfinishedJobs: (sessionId) => {
        checkedSessions.push(sessionId);
        return unfinishedJobs;
      },
    });
    await registry.runCommand("goal", "Wait for the background work");

    await finishAgentRun(registry);
    expect(registry.getMessageSends().filter((send) => send.message.details?.kind === "continuation")).toHaveLength(0);

    unfinishedJobs = false;
    await finishAgentRun(registry);
    expect(registry.getMessageSends().filter((send) => send.message.details?.kind === "continuation")).toHaveLength(1);
    expect(checkedSessions).toEqual(["test-session", "test-session"]);
  });

  it("steers a user-set goal without scheduling continuation during an active run", async () => {
    // Intent: the active agent receives the new objective immediately instead of waiting for a
    // future continuation, while no duplicate triggerTurn is launched mid-run.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);

    await registry.runCommand("goal", "Redirect the active work", { isIdle: () => false });

    expect(registry.getMessageSends()).toEqual([
      expect.objectContaining({
        message: expect.objectContaining({ details: expect.objectContaining({ kind: "goal_set" }) }),
        options: { triggerTurn: true, deliverAs: "steer" },
      }),
    ]);
  });

  it("edits a non-active goal without restarting agent work", async () => {
    // Intent: editing a paused goal must preserve its stop state rather than injecting a goal-set
    // message that would accidentally trigger a run despite the user's pause.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Initial objective");
    await registry.runCommand("goal", "pause");
    const sendsBeforeEdit = registry.getMessageSends().length;

    await registry.runCommand("goal", "edit Updated objective");

    expect(latestGoal(registry)).toMatchObject({ objective: "Updated objective", status: "paused" });
    expect(registry.getMessageSends()).toHaveLength(sendsBeforeEdit);
  });

  it("steers an active edit without replacing the goal state", async () => {
    // Intent: active edits must take effect immediately, while preserving the goal identity and
    // accounting that distinguish edit from /goal replacement.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Initial objective");
    const initial = latestGoal(registry);
    const sendsBeforeEdit = registry.getMessageSends().length;

    await registry.runCommand("goal", "edit Updated objective");

    expect(latestGoal(registry)).toMatchObject({ id: initial?.id, objective: "Updated objective", status: "active" });
    expect(registry.getMessageSends()).toHaveLength(sendsBeforeEdit + 1);
    expect(registry.getMessageSends().at(-1)).toMatchObject({
      message: { details: { kind: "goal_set" } },
      options: { triggerTurn: true, deliverAs: "steer" },
    });
  });

  it("pauses on an aborted assistant and does not continue after agent_settled", async () => {
    // Intent: an Esc interruption is persisted as paused before the idle continuation decision,
    // proving that no queued goal message can restart the loop.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Keep working until verified");
    const sendsBeforeAbort = registry.getMessageSends().length;

    await finishAgentRun(registry, assistantMessage("aborted"));

    expect(latestGoal(registry)?.status).toBe("paused");
    expect(registry.getMessageSends()).toHaveLength(sendsBeforeAbort);
    expect(registry.getNotifications().at(-1)?.message).toContain("interrupted");
  });

  it("does not continue a manually paused goal after its current run settles", async () => {
    // Intent: a pause issued while the agent is running remains terminal for automatic
    // continuation even when the in-flight turn finishes normally.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Pause without another continuation");
    await registry.emit("agent_start", { type: "agent_start" });
    await registry.runCommand("goal", "pause", { isIdle: () => false });

    const message = assistantMessage("stop");
    await registry.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() });
    await registry.emit("turn_end", { type: "turn_end", turnIndex: 0, message, toolResults: [] });
    await registry.emit("agent_end", { type: "agent_end", messages: [message] });
    await registry.emit("agent_settled", { type: "agent_settled" });

    expect(latestGoal(registry)?.status).toBe("paused");
    expect(registry.getMessageSends().filter((send) => send.message.details?.kind === "continuation")).toHaveLength(0);
  });

  it("does not block a replacement goal for an error from the superseded run", async () => {
    // Intent: the final stop reason belongs to the goal that owned the run at agent_start, not a
    // replacement created while that run was still streaming.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Original objective");
    await registry.emit("agent_start", { type: "agent_start" });

    await registry.runCommand("goal", "Replacement objective", { isIdle: () => false });
    const failed = assistantMessage("error");
    await registry.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() });
    await registry.emit("turn_end", { type: "turn_end", turnIndex: 0, message: failed, toolResults: [] });
    await registry.emit("agent_end", { type: "agent_end", messages: [failed] });
    await registry.emit("agent_settled", { type: "agent_settled" });

    expect(latestGoal(registry)).toMatchObject({ objective: "Replacement objective", status: "active" });
    expect(registry.getMessageSends().at(-1)?.message.details?.kind).toBe("continuation");
  });

  it("starts budget accounting with the first turn that begins under the new goal", async () => {
    // Intent: create_goal may run halfway through an ordinary turn. That pre-goal turn must not
    // consume a budget intended for subsequent autonomous goal work.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.emit("agent_start", { type: "agent_start" });
    await registry.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() });

    await registry.getTool("create_goal").execute(
      "call",
      { objective: "Start accounting after this turn", tokenBudget: 100 },
      undefined,
      undefined,
      { isIdle: () => false },
    );
    expect(registry.getMessageSends()).toHaveLength(0);
    const creationTurn = assistantMessage("stop", { input: 60, output: 40 });
    await registry.emit("turn_end", { type: "turn_end", turnIndex: 0, message: creationTurn, toolResults: [] });
    await registry.emit("agent_end", { type: "agent_end", messages: [creationTurn] });
    await registry.emit("agent_settled", { type: "agent_settled" });

    expect(latestGoal(registry)).toMatchObject({ status: "active", tokensUsed: 0 });
    expect(registry.getMessageSends().at(-1)?.options).toEqual({ triggerTurn: true });
  });

  it("uses non-cached input plus output for the budget and does not continue after settling", async () => {
    // Intent: cached context must not consume the goal budget repeatedly; the crossing turn queues
    // one immediate steering message rather than a post-agent follow-up.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "--tokens 30 Finish within budget");
    await registry.emit("agent_start", { type: "agent_start" });

    const first = assistantMessage("toolUse", { input: 10, output: 5, cacheRead: 2_000 });
    await registry.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() });
    await registry.emit("turn_end", { type: "turn_end", turnIndex: 0, message: first, toolResults: [] });
    expect(latestGoal(registry)).toMatchObject({ status: "active", tokensUsed: 15 });

    const second = assistantMessage("stop", { input: 10, output: 10, cacheRead: 2_000 });
    await registry.emit("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() });
    await registry.emit("turn_end", { type: "turn_end", turnIndex: 1, message: second, toolResults: [] });
    await registry.emit("agent_end", { type: "agent_end", messages: [first, second] });
    await registry.emit("agent_settled", { type: "agent_settled" });

    expect(latestGoal(registry)).toMatchObject({ status: "budget_limited", tokensUsed: 35 });
    const budgetSend = registry.getMessageSends().find((send) => send.message.details?.kind === "budget_limit");
    expect(budgetSend?.options).toEqual({ deliverAs: "steer" });
    expect(registry.getMessageSends().filter((send) => send.message.details?.kind === "continuation")).toHaveLength(0);
  });

  it("repeats the budget soft-stop steer every five post-budget tool turns", async () => {
    // Intent: budget exhaustion is advisory during an already-running agent, matching the
    // subagent max-turn pattern without scheduling a post-settled continuation.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "--tokens 1 Finish within the budget");
    await registry.emit("agent_start", { type: "agent_start" });

    const crossing = assistantMessage("toolUse", { output: 1 });
    await registry.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() });
    await registry.emit("turn_end", { type: "turn_end", turnIndex: 0, message: crossing, toolResults: [] });
    expect(registry.getMessageSends().filter((send) => send.message.details?.kind === "budget_limit")).toHaveLength(1);

    for (let turnIndex = 1; turnIndex <= 5; turnIndex++) {
      const message = assistantMessage("toolUse");
      await registry.emit("turn_start", { type: "turn_start", turnIndex, timestamp: Date.now() });
      await registry.emit("turn_end", { type: "turn_end", turnIndex, message, toolResults: [] });
      const expectedBudgetReminders = turnIndex === 5 ? 2 : 1;
      expect(registry.getMessageSends().filter((send) => send.message.details?.kind === "budget_limit"))
        .toHaveLength(expectedBudgetReminders);
    }

    await registry.emit("agent_end", { type: "agent_end", messages: [] });
    await registry.emit("agent_settled", { type: "agent_settled" });

    expect(latestGoal(registry)?.status).toBe("budget_limited");
    expect(registry.getMessageSends().filter((send) => send.message.details?.kind === "continuation")).toHaveLength(0);
  });

  it("only permits completion during a budget-limited wrap-up", async () => {
    // Intent: exhaustion is not itself a blocker, so the soft-stop window may close the goal only
    // when evidence proves completion; otherwise its persisted status remains budget_limited.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "--tokens 1 Finish within the budget");
    await registry.emit("agent_start", { type: "agent_start" });
    const crossing = assistantMessage("stop", { output: 1 });
    await registry.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() });
    await registry.emit("turn_end", { type: "turn_end", turnIndex: 0, message: crossing, toolResults: [] });

    const updateGoal = registry.getTool("update_goal");
    const context = { hasUI: false, isIdle: () => true };
    const blocked = await updateGoal.execute(
      "call",
      { status: "blocked", reason: "The budget was exhausted." },
      undefined,
      undefined,
      context,
    );

    expect(blocked).toMatchObject({ isError: true });
    expect(blocked.content[0]?.text).toContain("budget-limited goal can only be marked complete");
    expect(latestGoal(registry)?.status).toBe("budget_limited");

    const completed = await updateGoal.execute(
      "call",
      { status: "complete", reason: "All explicit requirements are verified." },
      undefined,
      undefined,
      context,
    );
    expect(completed).not.toMatchObject({ isError: true });
    expect(latestGoal(registry)?.status).toBe("complete");
    expect(registry.getActiveTools()).not.toContain(UPDATE_GOAL_TOOL_NAME);
  });

  it("treats a budget exhaustion as budget_limited rather than completion or blocked", () => {
    // Intent: budget exhaustion permits one final summary but cannot independently justify a
    // terminal goal decision or another autonomous continuation.
    const prompt = buildGoalBudgetLimitPrompt({
      version: 1,
      id: "goal",
      objective: "Complete the requested work",
      status: "budget_limited",
      tokenBudget: 30,
      tokensUsed: 35,
      timeUsedSeconds: 10,
      createdAt: 0,
      updatedAt: 0,
    });

    expect(prompt).toContain("budget_limited");
    expect(prompt).toContain("Budget exhaustion is neither completion nor a blocker.");
    expect(prompt).toContain("leave it budget_limited after the wrap-up");
    expect(prompt).toContain("genuinely complete");
  });

  it("waits for the final settled result before blocking an errored goal", async () => {
    // Intent: overflow recovery can emit an intermediate error/agent_end; only agent_settled proves
    // retries are exhausted, so a successful retry must keep the goal active.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Recover and continue");

    const failed = assistantMessage("error");
    await registry.emit("agent_start", { type: "agent_start" });
    await registry.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() });
    await registry.emit("turn_end", { type: "turn_end", turnIndex: 0, message: failed, toolResults: [] });
    await registry.emit("agent_end", { type: "agent_end", messages: [failed] });

    const recovered = assistantMessage("stop");
    await registry.emit("agent_start", { type: "agent_start" });
    await registry.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() });
    await registry.emit("turn_end", { type: "turn_end", turnIndex: 0, message: recovered, toolResults: [] });
    await registry.emit("agent_end", { type: "agent_end", messages: [recovered] });
    await registry.emit("agent_settled", { type: "agent_settled" });

    expect(latestGoal(registry)?.status).toBe("active");
    expect(registry.getMessageSends().at(-1)?.message.details?.kind).toBe("continuation");
  });

  it("pauses without continuation when overflow compaction never completes", async () => {
    // Intent: a failed overflow compaction leaves the existing context unusable. The goal must not
    // inject a new continuation prompt until the user reduces context or changes to a larger model.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Recover only after compaction succeeds");
    const sendsBeforeFailure = registry.getMessageSends().length;

    await registry.emit("agent_start", { type: "agent_start" });
    await registry.emit("session_before_compact", {
      type: "session_before_compact",
      reason: "overflow",
      willRetry: true,
    });
    await registry.emit("agent_settled", { type: "agent_settled" });

    expect(latestGoal(registry)?.status).toBe("paused");
    expect(registry.getMessageSends()).toHaveLength(sendsBeforeFailure);
    expect(registry.getNotifications().at(-1)?.message).toContain("Goal paused because context-overflow recovery failed");
  });

  it("continues only after overflow compaction completes and the retry settles normally", async () => {
    // Intent: core owns the compact-and-retry sequence. A goal checkpoint is allowed only after
    // session_compact confirms recovery and the retried agent run finishes without an error.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Continue after a recovered overflow");
    const sendsBeforeRecovery = registry.getMessageSends().length;

    await registry.emit("agent_start", { type: "agent_start" });
    await registry.emit("session_before_compact", {
      type: "session_before_compact",
      reason: "overflow",
      willRetry: true,
    });
    await registry.emit("session_compact", {
      type: "session_compact",
      reason: "overflow",
      willRetry: true,
    });
    await registry.emit("agent_end", { type: "agent_end", messages: [assistantMessage("stop")] });
    await registry.emit("agent_settled", { type: "agent_settled" });

    expect(latestGoal(registry)?.status).toBe("active");
    expect(registry.getMessageSends()).toHaveLength(sendsBeforeRecovery + 1);
    expect(registry.getMessageSends().at(-1)?.message.details?.kind).toBe("continuation");
  });

  it("pauses when the one overflow retry also exceeds the context window", async () => {
    // Intent: Pi permits one compact-and-retry attempt. A second context overflow is a capacity
    // fault, not an objective blocker, so it must pause rather than enter the generic error path.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Recover from context overflow");
    const sendsBeforeFailure = registry.getMessageSends().length;

    await registry.emit("agent_start", { type: "agent_start" });
    await registry.emit("session_before_compact", {
      type: "session_before_compact",
      reason: "overflow",
      willRetry: true,
    });
    await registry.emit("session_compact", {
      type: "session_compact",
      reason: "overflow",
      willRetry: true,
    });
    await registry.emit("agent_start", { type: "agent_start" });
    const retriedOverflow = {
      ...assistantMessage("error"),
      errorMessage: "Your input exceeds the context window of this model.",
    };
    await registry.emit("agent_end", { type: "agent_end", messages: [retriedOverflow] });
    await registry.emit("agent_settled", { type: "agent_settled" });

    expect(latestGoal(registry)?.status).toBe("paused");
    expect(registry.getMessageSends()).toHaveLength(sendsBeforeFailure);
    expect(registry.getNotifications().at(-1)?.message).toContain("Goal paused because context-overflow recovery failed");
  });

  it("uses the final agent_end assistant status when no turn_end is observed", async () => {
    // Intent: lifecycle errors must suppress continuation even if a provider/runtime path omits a
    // turn_end event; agent_end is the authoritative terminal message for that agent run.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Do not continue after an unreported final error");
    const sendsBeforeFailure = registry.getMessageSends().length;

    await registry.emit("agent_start", { type: "agent_start" });
    await registry.emit("agent_end", { type: "agent_end", messages: [assistantMessage("error")] });
    await registry.emit("agent_settled", { type: "agent_settled" });

    expect(latestGoal(registry)?.status).toBe("blocked");
    expect(registry.getMessageSends()).toHaveLength(sendsBeforeFailure);
    expect(registry.getNotifications().at(-1)?.message).toContain("final agent run ended with an error");
  });

  it("blocks the goal when a final agent error ends a goal-owned run", async () => {
    // Intent: system-generated terminal transitions do not need a model-provided reason, but they
    // must still stop continuation after retries are exhausted.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Recover from final errors");

    await finishAgentRun(registry, assistantMessage("error"));

    expect(latestGoal(registry)).toMatchObject({ status: "blocked" });
    expect(latestGoal(registry)).not.toHaveProperty("reason");
  });

  it("filters aborted/error assistants before request estimation and keeps only current goal control", async () => {
    // Intent: the filtered array matches provider replay semantics, covering the compacted-session
    // case where a huge aborted tool call otherwise clamps the next output budget to 1/16 tokens.
    const registry = createToolRegistry();
    const handle = registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Keep the context clean");
    const currentControl = registry.getMessages().at(-1);
    const goal = handle.getGoal();
    expect(goal).not.toBeNull();

    const olderControl = { ...currentControl, timestamp: 1 };
    const latestControl = { ...currentControl, timestamp: 2 };
    const aborted = {
      ...assistantMessage("aborted"),
      content: [{ type: "toolCall", id: "call", name: "write", arguments: { content: "x".repeat(100_000) } }],
    };
    const normal = assistantMessage("stop");
    const messages = [
      { role: "user", content: "start", timestamp: 0 },
      olderControl,
      aborted,
      latestControl,
      normal,
    ];

    const filtered = filterGoalContextMessages(messages, goal, null);
    expect(filtered).toEqual([messages[0], latestControl, normal]);
    const hooked = await registry.emit("context", { type: "context", messages });
    expect(hooked.messages).toEqual([messages[0], latestControl, normal]);
    expect(filterGoalContextMessages(messages, { ...goal!, status: "paused" }, null)).toEqual([messages[0], normal]);
  });

  it("ignores custom state entries owned by other extensions", async () => {
    // Intent: goal state has one explicit entry type; unrelated historical extension state cannot
    // activate a goal or cause an error when a session is resumed.
    const registry = createToolRegistry();
    registry.pi.appendEntry("other-extension-state", { goal: { status: "active" } });
    const handle = registerGoalSupport(registry.pi as never);

    await registry.emit("session_start", { type: "session_start", reason: "resume" });

    expect(handle.getGoal()).toBeNull();
    expect(registry.getMessageSends()).toHaveLength(0);
  });

  it("removes goal tools and does not restore goal state in unsupported sessions", async () => {
    // Intent: pi-base loads into headless subagent sessions too, but goal ownership and its
    // autonomous continuation loop must remain exclusively with the primary session.
    const registry = createToolRegistry();
    registry.pi.setActiveTools(["read", "create_goal", "get_goal", "update_goal"]);
    const handle = registerGoalSupport(registry.pi as never, { isSessionSupported: () => false });

    await registry.emit("session_start", { type: "session_start", reason: "startup" });

    expect(registry.getActiveTools()).toEqual(["read"]);
    expect(handle.getInjectedToolNames(false)).toEqual([]);
    expect(latestGoal(registry)).toBeNull();
    expect(registry.getMessageSends()).toHaveLength(0);
  });

  it("injects a visible full goal contract into every user-triggered run", async () => {
    // Intent: automatic and user-triggered turns use the same custom-message mechanism, so users
    // can expand the exact durable objective and evidence audit that reaches the model.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Verify every named artifact");

    const result = await registry.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "continue",
      systemPrompt: "base prompt",
      systemPromptOptions: {},
    });

    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({
      customType: "pi-base-goal-control",
      display: true,
    });
    expect(result.messages[0].content).toContain("Verify every named artifact");
    expect(result.messages[0].content).toContain("Completion audit:");
    expect(result.messages[0].content).toContain("<system_reminder>");
    expect(result.messages[0].content).toContain("not a new user request");
    expect(result.messages[0].content).toContain("detailed reason");
    expect(result.messages[0].content).toContain("genuinely complete");
    expect(result.messages[0].content).toContain("Do not turn an unspecified edge case");
    expect(result.messages[0].content).not.toContain("manufacture more work");
    expect(result.messages[0].content).not.toContain("search for extra work");
    expect(result.messages[0].content).toContain("</system_reminder>");
    expect(registry.getMessages()[0]?.content).toContain("Verify every named artifact");
    expect(registry.getMessages()[0]?.content).toContain("Blocked audit:");
  });

  it("skips re-injection when a run starts from this goal's own control message", async () => {
    // Intent: Pi 1.2.0 runs an idle triggerTurn control message through before_agent_start as a
    // "custom" event. The starting goal_set/continuation message already carries the full guidance
    // for this exact goal, so the hook must return no second message and avoid duplication.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Ship the verified feature");
    const goal = latestGoal(registry)!;

    const goalSet = await registry.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "custom",
      message: {
        customType: "pi-base-goal-control",
        content: "goal set guidance",
        display: true,
        details: { kind: "goal_set", goal },
      },
      systemPrompt: "base prompt",
      systemPromptOptions: {},
    });
    expect(goalSet.messages).toEqual([]);

    const continuation = await registry.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "custom",
      message: {
        customType: "pi-base-goal-control",
        content: "continuation guidance",
        display: true,
        details: { kind: "continuation", goal },
      },
      systemPrompt: "base prompt",
      systemPromptOptions: {},
    });
    expect(continuation.messages).toEqual([]);
  });

  it("still injects guidance for unrelated, stale, and malformed custom starts", async () => {
    // Intent: the skip must match only this goal's own control details. An unrelated customType, a
    // control message left by a replaced goal, and malformed details must all still receive the
    // visible continuation contract so a stale message can never suppress the current goal.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Ship the verified feature");
    const goal = latestGoal(registry)!;
    const start = { type: "before_agent_start", messageType: "custom" as const, systemPrompt: "base prompt", systemPromptOptions: {} };

    const unrelated = await registry.emit("before_agent_start", {
      ...start,
      message: { customType: "other-extension", content: "hello", display: true, details: { kind: "continuation", goal } },
    });
    expect(unrelated.messages).toHaveLength(1);
    expect(unrelated.messages[0]).toMatchObject({ customType: "pi-base-goal-control", details: { kind: "continuation" } });
    expect(unrelated.messages[0].content).toContain("Ship the verified feature");

    const stale = await registry.emit("before_agent_start", {
      ...start,
      message: {
        customType: "pi-base-goal-control",
        content: "stale",
        display: true,
        details: { kind: "continuation", goal: { ...goal, id: "previous-goal" } },
      },
    });
    expect(stale.messages).toHaveLength(1);

    const malformed = await registry.emit("before_agent_start", {
      ...start,
      message: { customType: "pi-base-goal-control", content: "bad", display: true, details: { kind: "continuation" } },
    });
    expect(malformed.messages).toHaveLength(1);
  });

  it("injects nothing before a run when no goal is active", async () => {
    // Intent: guidance is goal-scoped; a user run without a current active goal must not receive
    // any goal control message.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);

    const result = await registry.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "hello",
      systemPrompt: "base prompt",
      systemPromptOptions: {},
    });

    expect(result.messages).toEqual([]);
  });

  it("returns goal guidance before the structured get_goal payload", async () => {
    // Intent: get_goal turns retrieved state into an actionable completion/progress check rather
    // than opaque JSON that could encourage an unconstrained continuation.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Verify the final result");

    const result = await registry.getTool("get_goal").execute("call", {});
    const text = result.content[0]?.text ?? "";

    expect(text).toContain("This is the current goal.");
    expect(text).toContain("current goal status and evidence satisfy its tool policy");
    expect(text).toContain('"objective": "Verify the final result"');
    expect(text).not.toContain('"reason"');
    for (const toolName of ["get_goal", "create_goal", "update_goal"]) {
      const tool = registry.getTool(toolName);
      expect(tool.promptSnippet).toBeUndefined();
      expect(tool.promptGuidelines).toBeUndefined();
      expect(tool.description).toContain("goal");
    }
    expect(registry.getTool("update_goal").description).toContain("reason");
  });

  it("requires a nonblank reason without persisting it for terminal status updates", async () => {
    // Intent: reason constrains the model's terminal decision in the current tool call, but is
    // intentionally not promoted into durable goal state or result JSON.
    const registry = createToolRegistry();
    registerGoalSupport(registry.pi as never);
    await registry.runCommand("goal", "Verify the final result");
    const updateGoal = registry.getTool("update_goal");
    const context = { hasUI: false, isIdle: () => true };

    expect(updateGoal.parameters.required).toContain("reason");

    const missing = await updateGoal.execute("call", { status: "complete" }, undefined, undefined, context);
    expect(missing).toMatchObject({ isError: true });

    const blank = await updateGoal.execute("call", { status: "complete", reason: "  " }, undefined, undefined, context);
    expect(blank).toMatchObject({ isError: true });
    expect(blank.content[0]?.text).toContain("reason is required");
    expect(latestGoal(registry)).toMatchObject({ status: "active" });
    expect(latestGoal(registry)).not.toHaveProperty("reason");

    const completed = await updateGoal.execute(
      "call",
      { status: "complete", reason: "All named checks passed: npm test and npm run typecheck." },
      undefined,
      undefined,
      context,
    );
    expect(completed).not.toMatchObject({ isError: true });
    expect(latestGoal(registry)).toMatchObject({ status: "complete" });
    expect(latestGoal(registry)).not.toHaveProperty("reason");
    expect(completed.content[0]?.text).not.toContain('"reason"');
  });

  it("computes the Codex-style token delta directly", () => {
    expect(tokenDeltaFromUsage({ input: 40, output: 10, cacheRead: 500, cacheWrite: 5, totalTokens: 555 })).toBe(55);
  });
});
