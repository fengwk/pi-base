import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getCurrentSystemMessage, getSystemMessageText, type SystemMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import piBaseExtension from "../index.js";
import { getContextFilePolicy } from "../src/pi-session.js";
import { reloadRuntimePiBaseSettings } from "../src/runtime-settings.js";
import { registerSystemPromptModelControl, stripModelSystemPromptSection } from "../src/system-prompt-model.js";
import { createToolRegistry } from "./helpers.js";
import { setup } from "./support/offline-session.js";

const generated = "<model>\nYou are powered by the model Fake (id: fake, provider: contract).\n</model>";
const custom = "<model>\nExplicit custom model note\n</model>";
const patch = (model: string | null): SystemMessage => ({ role: "system", content: "", sections: { model }, timestamp: 1 });

it("removes only generated identity patches, retaining the leading system slot, instructions and tool deltas", () => {
  // Intent: suppressing an identity must not move the base prompt or drop another extension's payload.
  const leading = patch(generated);
  const user = { role: "user" as const, content: generated, timestamp: 2 };
  const messages = [
    leading, user, patch(generated), patch(null),
    patch("<model>\nYou are powered by the model Test (mini) (provider: internal (offline)).\n</model>"),
    { ...patch(generated), sections: { model: generated, rules: "keep" } },
    { ...patch(generated), toolsRemoved: [{ name: "example" }] },
    { ...patch(generated), toolsAdded: [{ name: "example", description: "Example", parameters: {} }] },
    { ...patch(generated), content: "Extra system note" },
  ];
  const projected = stripModelSystemPromptSection(messages);
  expect(projected).toEqual([
    { role: "system", content: "", timestamp: 1 }, user,
    { role: "system", content: "", sections: { rules: "keep" }, timestamp: 1 },
    { role: "system", content: "", toolsRemoved: [{ name: "example" }], timestamp: 1 },
    { role: "system", content: "", toolsAdded: [{ name: "example", description: "Example", parameters: {} }], timestamp: 1 },
    { role: "system", content: "Extra system note", timestamp: 1 },
  ]);
  expect(leading.sections?.model).toBe(generated);
  expect(stripModelSystemPromptSection(projected)).toBe(projected);
});

it("uses balanced parentheses so model names containing ). are stripped while appended sentences stay", () => {
  // Intent: names like "Model (v1).2" are still Pi's generated template, whereas a second sentence
  // ending with another parenthesized provider/detail clause belongs to an extension.
  const dottedNameWithId = patch("<model>\nYou are powered by the model Model (v1).2 (id: model-v1.2, provider: acme).\n</model>");
  const dottedNameSameId = patch("<model>\nYou are powered by the model Model (v1). (provider: acme (cloud)).\n</model>");
  const nestedParens = patch("<model>\nYou are powered by the model Foo (bar).1 (id: foo (2026), provider: internal (offline)).\n</model>");
  const stripped = stripModelSystemPromptSection([dottedNameWithId, dottedNameSameId, nestedParens]);
  expect(stripped).toEqual([{ role: "system", content: "", timestamp: 1 }]);

  const secondSentenceProvider = patch("<model>\nYou are powered by the model Fake (provider: contract). Backup (provider: secondary).\n</model>");
  const secondSentenceWithId = patch("<model>\nYou are powered by the model Fake (id: fake, provider: contract). Note (id: n1, provider: ext).\n</model>");
  const unbalanced = patch("<model>\nYou are powered by the model Fake (provider: contract) extra).\n</model>");
  const emptyName = patch("<model>\nYou are powered by the model (provider: contract).\n</model>");
  const customDetail = patch("<model>\nYou are powered by the model Fake (note: custom).\n</model>");
  const customOnly = [secondSentenceProvider, secondSentenceWithId, unbalanced, emptyName, customDetail];
  expect(stripModelSystemPromptSection(customOnly)).toBe(customOnly);
});

it("preserves historical custom identities and their removal across turns", () => {
  // Intent: neither erase earlier overrides nor leave a stale one active when Pi restores its default.
  const customNote = "<model>\nYou are powered by the model of your choice (account: active, provider: user-selected).\n</model>";
  const extended = "<model>\nYou are powered by the model Fake (provider: contract). Deployment: staging (offline).\n</model>";
  const messages = [patch(custom), patch(customNote), patch(extended), patch(null)];
  expect(stripModelSystemPromptSection(messages)).toBe(messages);
  const restored = stripModelSystemPromptSection([patch(custom), patch(generated), patch(generated)]);
  expect(restored).toEqual([patch(custom), patch(null)]);
  const explicit = [patch(generated)];
  expect(stripModelSystemPromptSection(explicit, generated)).toBe(explicit);
});

afterEach(() => reloadRuntimePiBaseSettings());

it("respects project configuration after Pi reload and leaves the saved model switch intact", async () => {
  // Intent: inspect actual outbound messages, not the unfiltered prompt exposed by ctx.getSystemPrompt().
  const { session, requests } = await setup(Array.from({ length: 4 }, () => ({ text: "ok" })), piBaseExtension, "print", { persistedSession: true });
  const cwd = session.sessionManager.getCwd();
  const configure = async (includeModel: boolean) => {
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await writeFile(join(cwd, ".pi/pi-base.json"), JSON.stringify({ systemPrompt: { includeModel } }));
    await session.reload();
  };
  await session.prompt("default");
  expect(getCurrentSystemMessage(requests[0].messages)?.sections?.model).toBe(generated);
  await configure(false);
  await session.prompt("hidden");
  await session.setModel({ ...session.model!, id: "second", name: "second" });
  await session.prompt("switched");
  for (const request of requests.slice(1, 3)) {
    const systems = request.messages.filter(message => message.role === "system");
    expect(systems).toHaveLength(1);
    expect(getSystemMessageText(systems[0])).toContain("<cwd>");
    expect(systems[0].sections?.model).toBeUndefined();
  }
  const saved = SessionManager.open(session.sessionManager.getSessionFile()!).buildSessionContext();
  const original = getCurrentSystemMessage(saved.messages);
  expect(original?.sections?.model).toContain("second (provider: contract)");
  await configure(true);
  await session.prompt("restored");
  expect(getCurrentSystemMessage(requests[3].messages)?.sections?.model).toBe(original?.sections?.model);
});

it.each([
  "Explicit custom model note",
  "You are powered by the model Fake (id: fake, provider: contract).\nDeployment: staging (offline).",
])("keeps a later extension's custom section, its removal and a forced prompt: %s", async note => {
  // Intent: an extension can extend Pi's identity. Its extra instructions must survive historical replay.
  const rendered = `<model>\n${note}\n</model>`;
  const { session, requests } = await setup([{ text: "ok" }, { text: "ok" }, { text: "ok" }], pi => {
    piBaseExtension(pi);
    pi.on("before_agent_start", event => {
      if (event.messageType !== "user") return;
      if (event.prompt === "custom") event.systemPromptOptions.sections.model = note;
      if (event.prompt === "forced") return { systemPrompt: "FORCED SYSTEM PROMPT" };
    });
  }, "print");
  const cwd = session.sessionManager.getCwd();
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(cwd, ".pi/pi-base.json"), JSON.stringify({ systemPrompt: { includeModel: false } }));
  reloadRuntimePiBaseSettings(cwd, getContextFilePolicy({ sessionManager: session.sessionManager })?.agentDir);
  await session.prompt("custom");
  await session.prompt("default");
  await session.prompt("forced");
  expect(getCurrentSystemMessage(requests[0].messages)?.sections?.model).toBe(rendered);
  expect(requests[1].messages[0]).toMatchObject({ sections: { model: rendered } });
  expect(getCurrentSystemMessage(requests[1].messages)?.sections?.model).toBeUndefined();
  const forced = requests[2].messages.filter(message => message.role === "system");
  expect(forced).toHaveLength(1);
  expect(getSystemMessageText(forced[0])).toBe("FORCED SYSTEM PROMPT");
});

it("forwards ExtensionContext to loadSettings when evaluating systemPrompt.includeModel", async () => {
  // Intent: custom SDK agentDir resolution requires context_with_system to pass ctx through to loadSettings.
  const seen: Array<{ cwd: string; ctx: unknown }> = [];
  const registry = createToolRegistry({ cwd: "/tmp/sys-prompt-ctx" });
  registerSystemPromptModelControl(registry.pi as never, (cwd, ctx) => {
    seen.push({ cwd, ctx });
    return { globalPath: "", projectPath: "", settings: { systemPrompt: { includeModel: false } } };
  });
  const ctx = { cwd: "/tmp/sys-prompt-ctx", sessionManager: { getSessionId: () => "sys-ctx" } };
  const result = await registry.emit("context_with_system", { type: "context_with_system", messages: [patch(generated)] }, ctx);
  expect(seen).toEqual([{ cwd: "/tmp/sys-prompt-ctx", ctx: expect.objectContaining({ cwd: "/tmp/sys-prompt-ctx" }) }]);
  expect(result).toEqual({ messages: [{ role: "system", content: "", timestamp: 1 }] });
});
