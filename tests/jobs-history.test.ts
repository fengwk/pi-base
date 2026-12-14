// Intent: lost-job provenance is structured evidence, not text; legacy session records stay readable and read-only.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AgentSessionRuntime, createAgentSessionFromServices, createAgentSessionServices, initTheme,
  type AgentSession, type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import piBase from "../index.js";
import { newJobId } from "../src/jobs/ids.js";
import { JOB_END_ENTRY, JOB_REMINDER_MESSAGE, JOB_RESULT_MESSAGE } from "../src/jobs/records.js";
import { jobRegistry } from "../src/jobs/registry.js";
import { cleanups, customEntries, setup, type Harness } from "./support/offline-session.js";

initTheme("dark", false);

function appendStart(session: AgentSession, id: string, summary = "echo not inherited") {
  session.sessionManager.appendMessage({
    role: "toolResult", toolName: "shell", toolCallId: `start-${id}`, timestamp: Date.now(), isError: false,
    content: [{ type: "text", text: "started" }],
    details: { job: { id, kind: "shell", summary, outputPath: `/tmp/${id}.log` } },
  } as never);
}

function appendLegacyCancel(session: AgentSession, id: string) {
  session.sessionManager.appendMessage({
    role: "toolResult", toolName: "jobs", toolCallId: `cancel-${id}`, timestamp: Date.now(), isError: false,
    content: [{ type: "text", text: `- ${id}: cancelled. Shutdown confirmed. No separate result.` }],
    details: { endedJobIds: [id], outcomes: { [id]: "cancelled" } },
  } as never);
}

function appendLegacyReminder(session: AgentSession, id: string) {
  session.sessionManager.appendCustomMessageEntry(
    JOB_REMINDER_MESSAGE,
    `<system_reminder>\nThis conversation was forked from another session.\nJobs:\n- ${id} shell, not inherited: \`echo not inherited\`\n</system_reminder>`,
    true,
    { endedJobIds: [id] },
  );
}

function appendForkReminder(session: AgentSession, id: string) {
  session.sessionManager.appendCustomMessageEntry(
    JOB_REMINDER_MESSAGE,
    `<system_reminder>\nThis conversation was forked from another session.\nJobs:\n- ${id} shell, not inherited: \`echo not inherited\`\n</system_reminder>`,
    true,
    { endedJobIds: [id], provenance: "fork" },
  );
}

async function reopen(session: AgentSession): Promise<void> {
  const file = session.sessionManager.getSessionFile();
  if (!file) throw new Error("Test session is not persisted.");
  session.sessionManager.setSessionFile(file);
  await session.reload();
}

async function forkAt(h: Harness, entryId: string): Promise<AgentSession> {
  const { modelRuntime, resourceLoader, settingsManager, sessionManager } = h.session;
  const cwd = sessionManager.getCwd(), agentDir = join(cwd, "..", "agent");
  const runtime = new AgentSessionRuntime(h.session, {
    cwd, agentDir, modelRuntime, resourceLoader, settingsManager, diagnostics: [],
  }, async ({ sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime,
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noContextFiles: true, extensionFactories: [{
        name: "probe", factory: (pi) => piBase(pi),
      }] },
    });
    const result = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: h.session.model });
    return { ...result, services, diagnostics: services.diagnostics };
  });
  runtime.setRebindSession((session) => session.bindExtensions({ mode: "tui" }));
  cleanups.push(() => runtime.dispose());
  const forked = await runtime.fork(entryId, { position: "at" });
  if (forked.cancelled) throw new Error("Test fork was cancelled.");
  return runtime.session;
}

function toolResult(session: AgentSession, toolName: string) {
  return session.messages.find((message) => message.role === "toolResult" && message.toolName === toolName) as
    | { content: unknown; details?: unknown; isError?: boolean }
    | undefined;
}

function resultText(result: { content: unknown } | undefined): string {
  if (!result) return "";
  return typeof result.content === "string"
    ? result.content
    : Array.isArray(result.content)
      ? result.content.map((part) => part && typeof part === "object" && "text" in part ? String(part.text) : "").join("\n")
      : JSON.stringify(result.content);
}

function startEntry(session: AgentSession, id: string): SessionEntry {
  const entry = session.sessionManager.getBranch().find((candidate) => {
    if (candidate.type !== "message" || candidate.message.role !== "toolResult") return false;
    const details = candidate.message.details as { job?: { id?: string } } | undefined;
    return details?.job?.id === id;
  });
  if (!entry) throw new Error("Test start record missing.");
  return entry;
}

const waitSteps = (id: string) => [
  { text: "seed" },
  { toolCall: "job_wait" as const, args: { ids: [id] } },
  { text: "waited" },
];

const cancelSteps = (id: string) => [
  { text: "seed" },
  { toolCall: "job_wait" as const, args: { ids: [id] } },
  { text: "waited" },
  { toolCall: "job_cancel" as const, args: { ids: [id] } },
  { text: "cancelled" },
];

describe("job history provenance", () => {
  it("does not infer a fork from a command summary", async () => {
    // Intent: the reminder is untracked, so the same words inside its job summary must not make job_wait claim a fork.
    const id = newJobId();
    const h = await setup([{ toolCall: "job_wait", args: { ids: [id] } }, { text: "waited" }], piBase, "tui");
    appendStart(h.session, id);
    await h.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
    await h.session.prompt("check");
    const text = resultText(toolResult(h.session, "job_wait"));
    expect(text).toContain("untracked");
    expect(text).not.toContain("not inherited");
  });

  it("keeps an ordinary lost job untracked after a real save and reopen", async () => {
    // Intent: a persisted lost start without a fork file stays untracked even when its summary contains the fork wording.
    const id = newJobId();
    const h = await setup(waitSteps(id), piBase, "tui", { persistedSession: true });
    await h.session.prompt("seed");
    appendStart(h.session, id);
    await reopen(h.session);
    await h.session.prompt("wait");
    expect(resultText(toolResult(h.session, "job_wait"))).toContain("untracked");
    expect(h.session.sessionManager.getBranch().filter((entry) =>
      entry.type === "custom_message" && entry.customType === JOB_REMINDER_MESSAGE).at(-1)).toMatchObject({
      details: { endedJobIds: [id], provenance: "untracked" },
    });
  });

  it("records a real fork structurally and reports it as not inherited", async () => {
    // Intent: the fork artifact and the fork session start are the evidence; the command summary must not decide it.
    const id = newJobId();
    const h = await setup(waitSteps(id), piBase, "tui", { persistedSession: true });
    await h.session.prompt("seed");
    appendStart(h.session, id);
    const forked = await forkAt(h, startEntry(h.session, id).id);
    await forked.prompt("wait");
    const text = resultText(toolResult(forked, "job_wait"));
    expect(text).toContain("not inherited");
    expect(text).not.toContain("untracked");
    expect(forked.sessionManager.getBranch().filter((entry) =>
      entry.type === "custom_message" && entry.customType === JOB_REMINDER_MESSAGE).at(-1)).toMatchObject({
      details: { endedJobIds: [id], provenance: "fork" },
    });
  });

  it.each([
    ["legacy-only", (session: AgentSession, id: string) => appendLegacyReminder(session, id)],
    ["mixed with structured fork", (session: AgentSession, id: string) => {
      appendLegacyReminder(session, id);
      appendForkReminder(session, id);
    }],
  ])("treats %s evidence as untracked", async (_name, seed) => {
    // Intent: old reminders have no provenance; contradictory structured evidence must not be promoted to a fork.
    const id = newJobId();
    const h = await setup(waitSteps(id), piBase, "tui", { persistedSession: true });
    await h.session.prompt("seed");
    appendStart(h.session, id);
    seed(h.session, id);
    await reopen(h.session);
    await h.session.prompt("wait");
    const text = resultText(toolResult(h.session, "job_wait"));
    expect(text).toContain("untracked");
    expect(text).not.toContain("not inherited");
  });

  it("keeps a legacy jobs cancellation read-only across wait and cancel after a real save and reopen", async () => {
    // Intent: the pre-split jobs tool recorded only ended IDs and outcomes; reopening must report that fact without acting.
    const id = newJobId();
    const h = await setup(cancelSteps(id), piBase, "tui", { persistedSession: true });
    await h.session.prompt("seed");
    appendStart(h.session, id);
    appendLegacyCancel(h.session, id);
    const file = h.session.sessionManager.getSessionFile();
    expect(file).toBeDefined();
    expect(await readFile(file!, "utf8")).toContain('"toolName":"jobs"');
    await reopen(h.session);

    const before = h.session.sessionManager.getBranch();
    await h.session.prompt("wait");
    const waitText = resultText(toolResult(h.session, "job_wait"));
    expect(waitText).toContain("cancelled");
    expect(waitText).toContain("recorded in this session");
    expect(waitText).not.toContain("Wait requested");

    await h.session.prompt("cancel");
    const cancel = toolResult(h.session, "job_cancel");
    expect(resultText(cancel)).toContain("already cancelled");
    expect(cancel?.details).toMatchObject({ endedJobIds: [] });

    const after = h.session.sessionManager.getBranch();
    expect(after.filter((entry) => entry.type === "custom" && entry.customType === JOB_END_ENTRY)).toHaveLength(0);
    expect(after.filter((entry) => entry.type === "custom_message" && entry.customType === JOB_RESULT_MESSAGE)).toHaveLength(0);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(jobRegistry.owned(h.session.sessionManager.getSessionId())).toEqual([]);
    expect(customEntries(h.session, JOB_REMINDER_MESSAGE)).toEqual([]);
  });
});
