import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";

// The real loader must execute two different copies of the modules, not Vitest's module graph.
const cwd = process.cwd();
const modules = fileURLToPath(new URL("../../src/jobs/", import.meta.url));
const owner = "nested-worker";
const path = join(cwd, "probe.ts");
await writeFile(path, `import {jobRegistry} from ${JSON.stringify(join(modules, "registry.ts"))};
  import {startDetachedShell,stopDetached} from ${JSON.stringify(join(modules, "shell-jobs.ts"))};
  export default () => { globalThis.shellProbe = {jobRegistry,startDetachedShell,stopDetached}; };`);
const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, additionalExtensionPaths: [path], noSkills: true, noContextFiles: true });
async function load() {
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  return globalThis.shellProbe;
}
const initial = await load();
const registry = initial.jobRegistry;
registry.add({ id: "old", kind: "subagent", sessionId: "parent", ownerSessionId: "root", rootSessionId: "root", startedAt: Date.now(),
  state: "running", agentType: "test", turns: 0, toolCount: 0, summary: "test" });
const nested = registry.reserve("parent", "root", owner);
const opening = initial.startDetachedShell({ cwd, ownerSessionId: owner, rootSessionId: "root", shellPath: "/bin/sh", command: "exec sleep 30" });
nested.release();
registry.removeForRoot("root");
const replacement = registry.reserve("new", "new", owner);
try {
  const { details } = await opening;
  const { id, pid } = details.job;
  registry.removeForRoot("root");
  const current = await load();
  assert.notEqual(current.jobRegistry, registry);
  for (const session of [owner, "parent", "root"]) assert.deepEqual(current.jobRegistry.detachedVisibleTo(session).map(p => p.id), [id]);
  for (const session of ["fork", "new"]) assert.deepEqual(current.jobRegistry.detachedVisibleTo(session), []);
  assert.deepEqual(current.jobRegistry.detachedForJob("old").map(p => p.id), [id]);
  assert.equal(process.kill(pid, 0), true);
  await current.stopDetached(id);
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
  assert.equal(registry.getDetached(id), undefined);
} finally {
  replacement.release();
  for (const { id } of registry.detachedVisibleTo(owner)) await initial.stopDetached(id);
}
console.log("reloaded and stopped");
