import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getCurrentTools, getSystemMessageText } from "@earendil-works/pi-ai";
import { createAgentSession, CustomEditor, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ContextEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  observeAgentSettled,
  observePiSessions,
  onCompactionInterrupt,
  onIdleEditorEscape,
  onSessionAbort,
  setRequestPromptProjection,
} from "../src/pi-session.js";
import { customEntries, draft, gate, lastMessages, setup } from "./support/offline-session.js";

observePiSessions();

// Pins the Pi host behaviors that docs/background-jobs-design.zh-CN.md builds on. Each test names
// the design section that depends on it: if one fails after a Pi upgrade, revisit that section
// before upgrading. A local provider keeps every run offline and deterministic.

describe("Pi boundary contract for background jobs", () => {
  it("turn_end entries reach the next request of the same run, after the tool results (§7.1, §6.3)", async () => {
    // Receipts and steers are written at the step boundary. They must be persisted, follow the
    // tool results (never split a tool call from its result), and be visible to the very next request.
    const h = await setup([{ toolCall: "noop" }, { text: "done" }], (pi) => {
      let sent = false;
      pi.on("turn_end", () => {
        if (sent) return undefined;
        sent = true;
        return { entries: [draft("probe-receipt", "RECEIPT-1")], continue: true };
      });
    });

    await h.session.prompt("go");

    expect(h.requests).toHaveLength(2);
    const [beforeLast, last] = lastMessages(h.requests[1], 2);
    expect(beforeLast.role).toBe("toolResult");
    expect(last.role).toBe("user");
    expect(last.text).toContain("RECEIPT-1");
    const branchTypes = h.session.sessionManager.getBranch().map((entry) =>
      entry.type === "message" ? entry.message.role : entry.type);
    expect(branchTypes.indexOf("custom_message")).toBeGreaterThan(branchTypes.indexOf("toolResult"));
  });

  it("continue: true on a final turn without tool calls requests exactly one more response (§7.1)", async () => {
    // A receipt that arrives during the last step must still be handled in the same run.
    const h = await setup([{ text: "first" }, { text: "second" }], (pi) => {
      let sent = false;
      pi.on("turn_end", () => {
        if (sent) return undefined;
        sent = true;
        return { entries: [draft("probe-receipt", "LATE-RECEIPT")], continue: true };
      });
    });

    await h.session.prompt("go");

    expect(h.requests).toHaveLength(2);
    expect(lastMessages(h.requests[1], 1)[0].text).toContain("LATE-RECEIPT");
  });

  it("agent_before_settle can hold a run open, then append entries and continue; ctx.signal is undefined there (§6, §7.2)", async () => {
    // Subagents and print/json sessions wait for their jobs here instead of ending the run.
    const release = gate();
    let calls = 0;
    let signalInHandler: AbortSignal | undefined | "not called" = "not called";
    const h = await setup([{ text: "waiting" }, { text: "processed" }], (pi) => {
      pi.on("agent_before_settle", async (_event, ctx) => {
        calls += 1;
        if (calls > 1) return undefined;
        signalInHandler = ctx.signal;
        await release.wait;
        return { entries: [draft("probe-receipt", "BG-RESULT")], continue: true };
      });
    });

    const run = h.session.prompt("go");
    await expect.poll(() => calls).toBe(1);
    expect(signalInHandler).toBeUndefined();
    expect(h.session.isIdle).toBe(false);
    expect(h.requests).toHaveLength(1);

    release.open();
    await run;

    expect(h.requests).toHaveLength(2);
    expect(lastMessages(h.requests[1], 1)[0].text).toContain("BG-RESULT");
  });

  it("session.abort() cannot interrupt a held agent_before_settle; entries still commit and the run ends (§7.4)", async () => {
    // This is why RPC must not hold the run, and why jobs are stopped before a session is aborted.
    const release = gate();
    let calls = 0;
    const h = await setup([{ text: "waiting" }, { text: "must not be requested" }], (pi) => {
      pi.on("agent_before_settle", async () => {
        calls += 1;
        if (calls > 1) return undefined;
        await release.wait;
        return { entries: [draft("probe-receipt", "STOPPED-RECEIPT")], continue: true };
      });
    });

    const run = h.session.prompt("go");
    await expect.poll(() => calls).toBe(1);
    let aborted = false;
    const abort = h.session.abort().then(() => { aborted = true; });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(aborted).toBe(false);

    release.open();
    await abort;
    await run;

    expect(h.requests).toHaveLength(1);
    expect(customEntries(h.session, "probe-receipt")).toHaveLength(1);
  });

  it("wrapping session.agent.finishTurn ends the run after the current step; the next prompt starts a run with a new system prompt (§6.3 type switch)", async () => {
    // A steer that switches the subagent type ends the run at the step boundary, then starts a new
    // run so before_agent_start can apply the new role prompt.
    let settles = 0;
    let starts = 0;
    const h = await setup([{ toolCall: "noop" }, { text: "after switch" }], (pi) => {
      pi.on("agent_before_settle", () => { settles += 1; });
      pi.on("before_agent_start", () => {
        starts += 1;
        return starts === 2 ? { systemPrompt: "SWITCHED ROLE PROMPT" } : undefined;
      });
    });
    const installed = h.session.agent.finishTurn;
    let endAfterThisStep = true;
    h.session.agent.finishTurn = async (turn, signal) => {
      const decision = (await installed?.(turn, signal)) ?? undefined;
      if (!endAfterThisStep) return decision;
      endAfterThisStep = false;
      return { action: "end" };
    };

    await h.session.prompt("go");

    expect(h.requests).toHaveLength(1);
    expect(h.session.messages.at(-1)?.role).toBe("toolResult");
    expect(settles).toBe(1);

    await h.session.prompt("New input from the delegating agent: switch");

    expect(h.requests).toHaveLength(2);
    const [toolResult, steer] = lastMessages(h.requests[1], 2);
    expect(toolResult.role).toBe("toolResult");
    expect(steer.text).toContain("New input from the delegating agent: switch");
    const system = h.requests[1].messages.filter((message) => message.role === "system").map(getSystemMessageText).join("\n");
    expect(system).toContain("SWITCHED ROLE PROMPT");
  });

  it.each([false, true])("can still withdraw after a later turn_end extension runs (withdraw=%s)", async (withdraw) => {
    // Intent: a draft returned to Pi is not yet a committed entry; wait for the original handler.
    const reached = gate(), release = gate();
    const h = await setup([{ toolCall: "noop" }, { text: "done" }], (pi) => {
      pi.on("turn_end", async (event) => {
        if (event.turnIndex !== 0) return;
        reached.open();
        await release.wait;
        return { entries: [...event.entries, draft("other", "OTHER-INPUT")] };
      });
    }, "print", { persistedSession: true });
    const { agent, sessionManager } = h.session;
    const original = agent.finishTurn!;
    const input = new AbortController();
    let pending = true;
    agent.finishTurn = async (turn, signal) => {
      const result = (await original.call(agent, turn, signal)) ?? undefined;
      if (pending && !input.signal.aborted) {
        pending = false;
        sessionManager.appendCustomMessageEntry("probe", "LATE-INPUT", true);
        h.session.refreshContext();
        return { action: "continue" };
      }
      return result;
    };
    const run = h.session.prompt("initial");
    await reached.wait;
    if (withdraw) input.abort();
    release.open();
    await run;
    const history = SessionManager.open(sessionManager.getSessionFile()!).getBranch();
    expect(history.filter((entry) => entry.type === "custom_message" && entry.customType === "probe"))
      .toHaveLength(withdraw ? 0 : 1);
    expect(h.requests).toHaveLength(2);
    const text = JSON.stringify(h.requests[1]);
    expect(text).toContain("OTHER-INPUT");
    expect(text.split("LATE-INPUT")).toHaveLength(withdraw ? 1 : 2);
    if (!withdraw) expect(text.indexOf("OTHER-INPUT")).toBeLessThan(text.indexOf("LATE-INPUT"));
  });

  it.each([false, true])("can commit after the new system patch but before first request (withdraw=%s)", async (withdraw) => {
    // Intent: rotating roles must not expose a placeholder, a withdrawn steer or user-before-system ordering.
    const reached = gate(), release = gate();
    let reentering = false;
    const h = await setup([{ text: "first" }, { text: "after" }], (pi) => {
      pi.on("before_agent_start", (event) => { event.systemPromptOptions.customPrompt = reentering ? "NEW ROLE" : "OLD ROLE"; });
      pi.on("turn_start", async () => { if (reentering) { reached.open(); await release.wait; } });
    }, "print", { persistedSession: true });
    const { agent, sessionManager } = h.session;
    await h.session.prompt("initial");
    reentering = true;
    h.session.setActiveToolsByName(["noop"]);
    const prompt = agent.prompt, prepare = agent.prepareRequest!;
    const input = new AbortController();
    agent.prompt = function (messages) {
      agent.prompt = prompt;
      if (!Array.isArray(messages)) throw new Error("Expected prepared messages");
      const rest = messages.filter((m) => m.role !== "custom" || m.customType !== "internal-token");
      expect(rest).toHaveLength(messages.length - 1);
      return agent.prompt(rest);
    };
    agent.prepareRequest = function (request, signal) {
      agent.prepareRequest = prepare;
      if (input.signal.aborted) {
        agent.abort();
        throw new Error("Operation aborted");
      }
      sessionManager.appendCustomMessageEntry("probe", "COMMITTED-INPUT", true);
      h.session.refreshContext();
      return prepare.call(agent, request, signal);
    };
    const run = h.session.sendCustomMessage({ customType: "internal-token", content: "", display: false }, { triggerTurn: true });
    await reached.wait;
    if (withdraw) input.abort();
    release.open();
    await run;
    expect(h.requests).toHaveLength(withdraw ? 1 : 2);
    const history = SessionManager.open(sessionManager.getSessionFile()!).getBranch();
    expect(history.filter((e) => e.type === "custom_message").map((e) => e.customType)).toEqual(withdraw ? [] : ["probe"]);
    if (withdraw) return;
    const messages = h.requests[1].messages;
    expect(getCurrentTools(messages).map((tool) => tool.name)).toEqual(["noop"]);
    expect(JSON.stringify(messages)).toContain("NEW ROLE");
    expect(JSON.stringify(messages.at(-1))).toContain("COMMITTED-INPUT");
    expect(JSON.stringify(messages).split("COMMITTED-INPUT")).toHaveLength(2);
  });

  it("waitForIdle covers cancelled navigation and manual compaction outside agent runs", async () => {
    // Intent: neither transition guarantees an agent_settled event for an idle outbox.
    const reached = gate(), release = gate(), compact = gate();
    const h = await setup([{ text: "a" }, { text: "b" }, { text: "summary", wait: compact.wait }], (pi) => {
      pi.on("session_before_tree", async () => { reached.open(); await release.wait; return { cancel: true }; });
    }, "tui");
    await h.session.prompt("one");
    const target = h.session.sessionManager.getLeafId()!;
    await h.session.prompt("two");
    const navigation = h.session.navigateTree(target);
    await reached.wait;
    const idle = h.session.waitForIdle();
    release.open();
    await Promise.all([navigation, idle]);
    expect(h.session.isIdle).toBe(true);
    const summarizing = h.session.compact();
    try {
      await expect.poll(() => h.requests.length).toBe(3);
      expect(h.session.isIdle).toBe(false);
    } finally {
      const resumed = h.session.waitForIdle();
      compact.open();
      await Promise.all([resumed, summarizing]);
    }
    expect(h.session.isIdle).toBe(true);
  });

  it("pi.sendMessage starts a run while idle with triggerTurn, and only appends without it (§7.1)", async () => {
    // TUI/RPC main sessions are woken by a receipt; receipts that must not wake are only appended.
    const h = await setup([{ text: "first" }, { text: "woken" }]);
    await h.session.prompt("go");

    h.pi.sendMessage({ customType: "probe-receipt", content: "WAKE", display: true }, { triggerTurn: true });
    await expect.poll(() => h.requests.length).toBe(2);
    await expect.poll(() => h.session.isIdle).toBe(true);
    expect(lastMessages(h.requests[1], 1)[0].text).toContain("WAKE");

    h.pi.sendMessage({ customType: "probe-quiet", content: "QUIET", display: true }, { triggerTurn: false });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.requests).toHaveLength(2);
    expect(customEntries(h.session, "probe-quiet")).toHaveLength(1);
  });

  it("a before_agent_start message is persisted and follows the starting user message (§9.2)", async () => {
    // Lost-job reminders are injected this way and act as end records afterwards.
    let starts = 0;
    const h = await setup([{ text: "ok" }], (pi) => {
      pi.on("before_agent_start", () => {
        starts += 1;
        if (starts > 1) return undefined;
        return {
          message: { customType: "probe-reminder", content: "REMINDER", display: true, details: { endedJobIds: ["jb_x"] } },
        };
      });
    });

    await h.session.prompt("go");

    const [user, reminder] = lastMessages(h.requests[0], 2);
    expect(user.text).toContain("go");
    expect(reminder.text).toContain("REMINDER");
    expect(customEntries(h.session, "probe-reminder")).toEqual([
      expect.objectContaining({ details: { endedJobIds: ["jb_x"] } }),
    ]);
  });

  it("a session_shutdown handler can still append to the outgoing session (§8.2)", async () => {
    // Session-closed receipts are written into the old session during session_shutdown.
    const h = await setup([], (pi) => {
      pi.on("session_shutdown", () => {
        pi.sendMessage({ customType: "probe-closed", content: "CLOSED", display: true }, { triggerTurn: false });
      });
    });

    await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });

    expect(customEntries(h.session, "probe-closed")).toHaveLength(1);
  });

  it("aborting a running turn reports aborted: true in agent_settled (§8.3 Esc)", async () => {
    // This flag can pause root wake-ups, but cannot identify who interrupted the run.
    const settled: boolean[] = [];
    const h = await setup([{ block: true }], (pi) => {
      pi.on("agent_settled", (event) => { settled.push(event.aborted); });
    });

    const run = h.session.prompt("go");
    await expect.poll(() => h.requests.length).toBe(1);
    await h.session.abort();
    await run;

    expect(settled).toEqual([true]);
  });

  it("a nested executeTool call gets the id `<calling id>/<n>` (§5.2 nested calls)", async () => {
    // Background shell jobs are rejected and task runs synchronously inside nested calls.
    let innerId: string | undefined;
    let outerId: string | undefined;
    const h = await setup([{ toolCall: "outer" }, { text: "done" }], (pi) => {
      pi.registerTool({
        name: "inner", label: "inner", description: "Records its call id.", parameters: Type.Object({}),
        execute: async (toolCallId) => {
          innerId = toolCallId;
          return { content: [{ type: "text", text: "inner ok" }], details: {} };
        },
      });
      pi.registerTool({
        name: "outer", label: "outer", description: "Calls inner.", parameters: Type.Object({}),
        execute: async (toolCallId, _params, _signal, _onUpdate, ctx) => {
          outerId = toolCallId;
          await ctx.executeTool("inner", {});
          return { content: [{ type: "text", text: "outer ok" }], details: {} };
        },
      });
    });

    await h.session.prompt("go");

    expect(outerId).toBeDefined();
    expect(innerId).toBe(`${outerId}/1`);
    expect(h.requests).toHaveLength(2);
  });

  it("a context handler can place a message right after the compaction summary (§9.3)", async () => {
    // The compaction reminder is stored as a custom entry and projected after the summary on every request.
    let snapshot: string | undefined;
    const h = await setup([{ text: "one" }, { text: "two" }, { text: "SUMMARY-TEXT" }, { text: "after" }], (pi) => {
      pi.on("session_compact", () => {
        snapshot = "SNAPSHOT-REMINDER";
        pi.appendEntry("probe-snapshot", { text: snapshot });
      });
      pi.on("context", (event: ContextEvent) => {
        const index = event.messages.findIndex((message) => message.role === "compactionSummary");
        if (index < 0 || !snapshot) return undefined;
        const reminder: ContextEvent["messages"][number] = {
          role: "custom", customType: "probe-snapshot", content: snapshot, display: false, timestamp: Date.now(),
        };
        const messages = [...event.messages];
        messages.splice(index + 1, 0, reminder);
        return { messages };
      });
    });

    await h.session.prompt("first");
    await h.session.prompt("second");
    await h.session.compact();
    await h.session.prompt("third");

    const request = h.requests.at(-1)!;
    const texts = request.messages.map((message) => JSON.stringify(message));
    const summaryIndex = texts.findIndex((text) => text.includes("SUMMARY-TEXT"));
    expect(summaryIndex).toBeGreaterThanOrEqual(0);
    expect(texts[summaryIndex + 1]).toContain("SNAPSHOT-REMINDER");
  });

  it("outer _emitAgentSettled() covers all deferred actions even when waitForIdle() resolves between them, and propagates errors", async () => {
    // Intent: pin the Pi deferred settlement chain boundary used by B2: waitForIdle() can resolve after
    // an earlier deferred action while outer _emitAgentSettled() stays pending until every action completes or rejects.
    const events: string[] = [];
    let queued = false;
    let observer!: ReturnType<typeof observeAgentSettled>;
    let outerFrame!: NonNullable<ReturnType<NonNullable<typeof observer>["current"]>>;
    const h = await setup([{ text: "first" }, { text: "ext1" }, { text: "ext2" }], (pi) => {
      pi.on("session_start", (_event, ctx) => {
        observer = observeAgentSettled(ctx);
      });
      pi.on("agent_settled", () => {
        if (queued) {
          events.push("inner_settled");
          return;
        }
        queued = true;
        outerFrame = observer!.current()!;
        expect(outerFrame).toBeDefined();
        void outerFrame.done.then((outcome) => events.push(`outer_done:${outcome.ok}`));
        void h.session.sendCustomMessage({ customType: "ext-1", content: "ONE", display: false }, { triggerTurn: true });
        void h.session.sendCustomMessage({ customType: "ext-2", content: "TWO", display: false }, { triggerTurn: true });
      });
    });

    const run = h.session.prompt("go");
    await expect.poll(() => events.includes("inner_settled")).toBe(true);
    // waitForIdle() can resolve between ext-1 and ext-2; outer_done must only happen after all runs finish.
    await run;
    await outerFrame.done;
    observer!.dispose();

    expect(h.requests).toHaveLength(3);
    expect(events.at(-1)).toBe("outer_done:true");
  });

  it("pi-session observers support interleaved unwrapping, nested settlement tokens, error propagation, and unsupported hosts", async () => {
    // Intent: validate B1/B2 pi-session helper safety: no await before abort notify, interleaved wrapper
    // pass-through, exact sync/async error propagation, nested settlement isolation, and missing-method degradation.
    let sessionCtx!: Parameters<typeof onSessionAbort>[0];
    const h = await setup([], (pi) => {
      pi.on("session_start", (_event, ctx) => { sessionCtx = { sessionManager: ctx.sessionManager }; });
    });

    // 1. onSessionAbort notifies synchronously without waiting for original abort(), and handles interleaved unwrapping.
    const abortGate = gate();
    const origAbort = h.session.abort;
    let origAbortCalls = 0;
    h.session.abort = () => {
      origAbortCalls += 1;
      return abortGate.wait;
    };
    const abortEvents: string[] = [];
    const offAbort1 = onSessionAbort(sessionCtx, () => abortEvents.push("a1"))!;
    const offAbort2 = onSessionAbort(sessionCtx, () => abortEvents.push("a2"))!;
    expect(offAbort1).toBeDefined();
    expect(offAbort2).toBeDefined();

    // Unwrap inner (a1) while outer (a2) still wraps it: a1 becomes pass-through, a2 stays active.
    offAbort1();
    const pendingAbort = h.session.abort();
    expect(origAbortCalls).toBe(1);
    expect(abortEvents).toEqual(["a2"]);
    abortGate.open();
    await pendingAbort;

    // Sync throw still notifies and propagates exact error.
    const syncAbortErr = new Error("sync abort boom");
    offAbort2();
    h.session.abort = () => { throw syncAbortErr; };
    let notifiedOnThrow = false;
    const offAbort3 = onSessionAbort(sessionCtx, () => { notifiedOnThrow = true; })!;
    expect(() => h.session.abort()).toThrow(syncAbortErr);
    expect(notifiedOnThrow).toBe(true);
    offAbort3();
    h.session.abort = origAbort;

    // 2. onCompactionInterrupt interleaved unwrapping and clean prototype property deletion.
    const hadOwnCompactBefore = Object.hasOwn(h.session, "compact");
    const offCompact1 = onCompactionInterrupt(sessionCtx, () => {})!;
    const offCompact2 = onCompactionInterrupt(sessionCtx, () => {})!;
    offCompact2();
    offCompact1();
    expect(Object.hasOwn(h.session, "compact")).toBe(hadOwnCompactBefore);

    // 3. observeAgentSettled: nested frames, sync/async error propagation, interleaved unwrap, unsupported host.
    const settledHost = h.session as unknown as { _emitAgentSettled?: () => unknown };
    const savedEmit = settledHost._emitAgentSettled;
    const innerGate = gate();
    const outerGate = gate();
    let depth = 0;
    let outerToken: symbol | undefined;
    let innerToken: symbol | undefined;
    let activeAfterInner: symbol | undefined;
    let seenByObserver1 = false;
    let seenByObserver2 = false;
    let fifoCalls = 0;
    settledHost._emitAgentSettled = () => {
      fifoCalls += 1;
      seenByObserver1 = observer1.current() !== undefined;
      seenByObserver2 = observer2.current() !== undefined;
    };
    const observer1 = observeAgentSettled(sessionCtx)!;
    const observer2 = observeAgentSettled(sessionCtx)!;
    expect(observer1).toBeDefined();
    expect(observer2).toBeDefined();
    // Unwrap observer1 while observer2 is still installed (interleaved FIFO): observer1 passes through, observer2 stays live.
    observer1.dispose();
    expect(observer1.current()).toBeUndefined();
    settledHost._emitAgentSettled!();
    expect(fifoCalls).toBe(1);
    expect(seenByObserver1).toBe(false);
    expect(seenByObserver2).toBe(true);
    observer2.dispose();
    // Both disposed: calling through remaining pass-through wrapper still invokes original without activating either observer.
    seenByObserver1 = seenByObserver2 = false;
    settledHost._emitAgentSettled!();
    expect(fifoCalls).toBe(2);
    expect(seenByObserver1).toBe(false);
    expect(seenByObserver2).toBe(false);

    // Clean LIFO unwrap restores prototype lookup with no own property left behind.
    delete settledHost._emitAgentSettled;
    const lifo1 = observeAgentSettled(sessionCtx)!;
    const lifo2 = observeAgentSettled(sessionCtx)!;
    lifo2.dispose();
    lifo1.dispose();
    expect(Object.hasOwn(h.session, "_emitAgentSettled")).toBe(false);

    // Test nested settlement stack & exact async rejection propagation.
    const asyncBoom = new Error("outer settled boom");
    settledHost._emitAgentSettled = async function () {
      const level = ++depth;
      if (level === 1) {
        outerToken = nestedObserver.current()?.token;
        await settledHost._emitAgentSettled!();
        activeAfterInner = nestedObserver.current()?.token;
        await outerGate.wait;
        throw asyncBoom;
      }
      innerToken = nestedObserver.current()?.token;
      await innerGate.wait;
    };
    const nestedObserver = observeAgentSettled(sessionCtx)!;
    const outerCall = settledHost._emitAgentSettled!() as Promise<void>;
    await expect.poll(() => innerToken !== undefined).toBe(true);
    const outerFrame = nestedObserver.current();
    expect(outerToken).toBeDefined();
    expect(innerToken).toBeDefined();
    expect(innerToken).not.toBe(outerToken);
    expect(outerFrame?.token).toBe(innerToken);

    let outerDoneResolved = false;
    const firstFrameOutcome = (async () => {
      innerGate.open();
      await expect.poll(() => activeAfterInner === outerToken).toBe(true);
      const currentOuter = nestedObserver.current()!;
      expect(currentOuter.token).toBe(outerToken);
      const outcomePromise = currentOuter.done.then((outcome) => {
        outerDoneResolved = true;
        expect(outcome).toEqual({ ok: false, error: asyncBoom });
      });
      expect(outerDoneResolved).toBe(false);
      outerGate.open();
      await outcomePromise;
    })();
    await expect(outerCall).rejects.toBe(asyncBoom);
    await firstFrameOutcome;
    expect(nestedObserver.current()).toBeUndefined();
    nestedObserver.dispose();

    // Test sync throw propagation and sync non-promise return.
    const syncBoom = new Error("sync settled boom");
    settledHost._emitAgentSettled = () => { throw syncBoom; };
    const syncObserver = observeAgentSettled(sessionCtx)!;
    expect(() => settledHost._emitAgentSettled!()).toThrow(syncBoom);
    expect(syncObserver.current()).toBeUndefined();
    syncObserver.dispose();

    settledHost._emitAgentSettled = () => "sync-ok";
    const plainObserver = observeAgentSettled(sessionCtx)!;
    expect(settledHost._emitAgentSettled!()).toBe("sync-ok");
    expect(plainObserver.current()).toBeUndefined();
    plainObserver.dispose();

    // Test graceful degradation when _emitAgentSettled is missing on an unsupported Pi host.
    const proto = Object.getPrototypeOf(h.session) as { _emitAgentSettled?: unknown };
    const protoEmit = proto._emitAgentSettled;
    try {
      delete settledHost._emitAgentSettled;
      proto._emitAgentSettled = undefined;
      expect(observeAgentSettled(sessionCtx)).toBeUndefined();
    } finally {
      proto._emitAgentSettled = protoEmit;
      if (savedEmit && Object.hasOwn(h.session, "_emitAgentSettled")) settledHost._emitAgentSettled = savedEmit;
      else delete settledHost._emitAgentSettled;
    }

    // Keep unused import warning away if vi is only used for spies elsewhere.
    expect(vi.isMockFunction(h.session.abort)).toBe(false);
  });

  it("clears stale requestPromptProjection after _prepareRun fails so it cannot leak into later requests", async () => {
    // Intent: when Pi's _prepareRun throws after before_agent_start (so agent_settled never fires),
    // pi-session must drop the failed run's projection before any later transformContext or prompt runs.
    let staleProjectionCalls = 0;
    let triggerFailure = true;
    const h = await setup([{ text: "recovered" }], (pi) => {
      pi.on("before_agent_start", (event, ctx) => {
        if (!triggerFailure) return;
        setRequestPromptProjection(ctx, (messages) => {
          staleProjectionCalls += 1;
          return messages;
        });
        // Real Pi _preparePromptAndToolLoadout rejects invalid section names inside _prepareRun.
        event.systemPromptOptions.sections["INVALID!"] = "boom";
      });
    });

    await expect(h.session.prompt("fail-prepare")).rejects.toThrow("Invalid system prompt section name");
    expect(h.requests).toHaveLength(0);

    // Direct transformContext call after the failed prepare must not run the stale projection.
    await h.session.agent.transformContext?.([], undefined);
    expect(staleProjectionCalls).toBe(0);

    // Subsequent run that installs no projection must also not see the stale projection.
    triggerFailure = false;
    await h.session.prompt("next-turn");
    expect(h.requests).toHaveLength(1);
    expect(staleProjectionCalls).toBe(0);
  });

  it("unwraps transformContext safely with outer wrappers and deactivates old bindings on session replacement", async () => {
    // Intent: clearing a projection or replacing the bound AgentSession for a SessionManager must
    // never clobber an outer wrapper, must turn inner wrappers into pass-throughs, and must isolate
    // late callbacks on the outgoing session instance.
    let sessionCtx!: Parameters<typeof setRequestPromptProjection>[0];
    const h = await setup([], (pi) => {
      pi.on("session_start", (_event, ctx) => { sessionCtx = { sessionManager: ctx.sessionManager }; });
    });

    const originalTransform = h.session.agent.transformContext;
    let projCalls = 0;
    setRequestPromptProjection(sessionCtx, (messages) => {
      projCalls += 1;
      return messages;
    });
    expect(h.session.agent.transformContext).not.toBe(originalTransform);

    // 1. Clean restore when no outer wrapper sits above ours.
    setRequestPromptProjection(sessionCtx);
    expect(h.session.agent.transformContext).toBe(originalTransform);

    // 2. Interleaved unwrapping: outer wrapper installed on top of our projection wrapper.
    setRequestPromptProjection(sessionCtx, (messages) => {
      projCalls += 1;
      return messages;
    });
    const innerWrapper = h.session.agent.transformContext!;
    let outerCalls = 0;
    const outerWrapper: typeof innerWrapper = async (messages, signal) => {
      outerCalls += 1;
      return innerWrapper(messages, signal);
    };
    h.session.agent.transformContext = outerWrapper;

    // Clearing our projection must NOT overwrite outerWrapper; inner becomes pass-through.
    setRequestPromptProjection(sessionCtx);
    expect(h.session.agent.transformContext).toBe(outerWrapper);
    await h.session.agent.transformContext([], undefined);
    expect(outerCalls).toBe(1);
    expect(projCalls).toBe(0);

    // Once outer restores innerWrapper, clearing again cleanly restores originalTransform.
    h.session.agent.transformContext = innerWrapper;
    setRequestPromptProjection(sessionCtx);
    expect(h.session.agent.transformContext).toBe(originalTransform);

    // 3. Interleaved non-LIFO unwrapping for onCompactionInterrupt.
    const origCompact = h.session.compact;
    const compactEvents: string[] = [];
    h.session.compact = (async () => ({ summary: "ok", firstKeptEntryId: "1", tokensBefore: 1 })) as typeof h.session.compact;
    const fakeStreaming = vi.spyOn(h.session, "isStreaming", "get").mockReturnValue(true);
    try {
      const offC1 = onCompactionInterrupt(sessionCtx, () => compactEvents.push("c1"))!;
      const offC2 = onCompactionInterrupt(sessionCtx, () => compactEvents.push("c2"))!;
      offC1();
      await h.session.compact();
      expect(compactEvents).toEqual(["c2"]);
      offC2();
      await h.session.compact();
      expect(compactEvents).toEqual(["c2"]);
    } finally {
      fakeStreaming.mockRestore();
      h.session.compact = origCompact;
    }

    // 4. Session replacement on the same SessionManager deactivates the old binding and isolates old callbacks.
    let oldProjCalls = 0;
    setRequestPromptProjection(sessionCtx, (messages) => {
      oldProjCalls += 1;
      return messages;
    });
    const oldWrapped = h.session.agent.transformContext!;
    let oldOuterCalls = 0;
    const oldOuter: typeof oldWrapped = async (messages, signal) => {
      oldOuterCalls += 1;
      return oldWrapped(messages, signal);
    };
    h.session.agent.transformContext = oldOuter;

    const cwd = h.session.sessionManager.getCwd();
    const agentDir = join(dirname(cwd), "agent");
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noContextFiles: true, noSkills: true, noPromptTemplates: true, noExtensions: true,
    });
    await resourceLoader.reload();
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"), modelsPath: null,
      modelsStorePath: join(agentDir, "models-store.json"), allowModelNetwork: false,
    });
    const replacement = await createAgentSession({
      cwd, agentDir, settingsManager, resourceLoader, modelRuntime, sessionManager: h.session.sessionManager,
    });
    try {
      await replacement.session.bindExtensions({});

      // Old session's outer wrapper stays intact, while inner projection is deactivated pass-through.
      expect(h.session.agent.transformContext).toBe(oldOuter);
      await h.session.agent.transformContext([], undefined);
      expect(oldOuterCalls).toBe(1);
      expect(oldProjCalls).toBe(0);

      // New projection targets only the replacement session.
      let newProjCalls = 0;
      setRequestPromptProjection(sessionCtx, (messages) => {
        newProjCalls += 1;
        return messages;
      });
      await replacement.session.agent.transformContext?.([], undefined);
      expect(newProjCalls).toBe(1);
      expect(oldProjCalls).toBe(0);
    } finally {
      replacement.session.dispose();
    }
  });

  it("onIdleEditorEscape gives exclusive same-tick ownership and restores CustomEditor", async () => {
    const originalHandleInput = CustomEditor.prototype.handleInput;
    const makeInput = () => {
      let emit: (data: string) => unknown = () => {};
      const ui = {
        onTerminalInput: (handler: (data: string) => unknown) => {
          emit = handler;
          return () => {};
        },
      };
      return { ui, emit: (data: string) => { void emit(data); } };
    };
    const makeEditor = () => {
      const state = { focused: true, autocomplete: false, text: "", nativeEscapes: 0, textReads: 0 };
      const editor = Object.create(CustomEditor.prototype, {
        focused: { get: () => state.focused },
        onExtensionShortcut: { value: undefined },
        keybindings: { value: { matches: (data: string, id: string) => data === "\x1b" && id === "app.interrupt" } },
        onEscape: { value: () => { state.nativeEscapes++; } },
        actionHandlers: { value: new Map() },
        isShowingAutocomplete: { value: () => state.autocomplete },
        getText: { value: () => { state.textReads++; return state.text; } },
      }) as CustomEditor;
      return { editor, state };
    };
    const a = makeInput(), b = makeInput();
    const ea = makeEditor(), eb = makeEditor();
    const calls: string[] = [];
    const offA = onIdleEditorEscape({ ui: a.ui } as never, () => calls.push("a"))!;
    const offB = onIdleEditorEscape({ ui: b.ui } as never, () => calls.push("b"))!;
    try {
      // Same tick: A's Esc closes its panel (editor never sees it), then B gets and handles Esc.
      // Latest Esc exclusively belongs to B; even a late editor call from A must not consume or notify.
      a.emit("\x1b");
      b.emit("\x1b");
      eb.editor.handleInput("\x1b");
      ea.editor.handleInput("\x1b");
      expect(calls).toEqual(["b"]);

      // One terminal Esc is consumed once; a second handleInput in the same tick cannot reuse it.
      b.emit("\x1b");
      eb.editor.handleInput("\x1b");
      eb.editor.handleInput("\x1b");
      expect(calls).toEqual(["b", "b"]);

      // Any next input (including non-Esc) clears an unconsumed Esc before another editor handles it.
      a.emit("\x1b");
      b.emit("ordinary key");
      eb.editor.handleInput("\x1b");
      expect(calls).toEqual(["b", "b"]);

      // Non-Esc keys skip getText() entirely; editor-filtered Esc cases also keep native behavior.
      const readsBefore = ea.state.textReads;
      const parentProto = Object.getPrototypeOf(CustomEditor.prototype) as { handleInput: (data: string) => void };
      const parentHandle = parentProto.handleInput;
      parentProto.handleInput = vi.fn();
      try {
        a.emit("ordinary key");
        ea.editor.handleInput("ordinary key");
      } finally {
        parentProto.handleInput = parentHandle;
      }
      expect(ea.state.textReads).toBe(readsBefore);
      ea.state.focused = false;
      a.emit("\x1b");
      ea.editor.handleInput("\x1b"); // unfocused editor never consumes its own pending token
      ea.state.focused = true; ea.state.text = "!";
      a.emit("\x1b");
      ea.editor.handleInput("\x1b");
      ea.state.text = ""; ea.state.autocomplete = true;
      a.emit("\x1b");
      ea.editor.handleInput("\x1b");
      expect(calls).toEqual(["b", "b"]);

      await Promise.resolve(); // end-of-tick expiry clears unconsumed tokens
      eb.state.focused = true; eb.state.autocomplete = false;
      eb.editor.handleInput("\x1b");
      expect(calls).toEqual(["b", "b"]);
    } finally {
      offA();
      expect(CustomEditor.prototype.handleInput).not.toBe(originalHandleInput);
      offB();
      expect(CustomEditor.prototype.handleInput).toBe(originalHandleInput);
    }
  });

  it("marks only compact's internal initial abort as duringCompact and restores on sync throw", async () => {
    let sessionCtx!: Parameters<typeof onSessionAbort>[0];
    const h = await setup([], (pi) => {
      pi.on("session_start", (_event, ctx) => { sessionCtx = { sessionManager: ctx.sessionManager }; });
    });
    const infos: boolean[] = [];
    const offAbort = onSessionAbort(sessionCtx, info => infos.push(info.duringCompact))!;
    try {
      const offCompact = onCompactionInterrupt(sessionCtx, () => {})!;
      try {
        await h.session.compact().catch(() => undefined);
      } finally {
        offCompact();
      }
      await h.session.abort();
      expect(infos).toEqual([true, false]);

      const originalCompact = h.session.compact;
      h.session.compact = function (this: typeof h.session) {
        void this.abort();
        throw new Error("sync compact failure");
      } as typeof h.session.compact;
      const offThrowingCompact = onCompactionInterrupt(sessionCtx, () => {})!;
      try {
        expect(() => h.session.compact()).toThrow("sync compact failure");
      } finally {
        offThrowingCompact();
        h.session.compact = originalCompact;
      }
      await h.session.abort();
      expect(infos.slice(2)).toEqual([true, false]);
    } finally {
      offAbort();
    }
  });
});
