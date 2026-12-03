import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Use an isolated home and agent directory so tests never read real user rules or settings.
const agentDir = mkdtempSync(join(tmpdir(), "pi-base-test-agent-"));
const home = join(agentDir, "home");
mkdirSync(home);
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_BASE_GLOBAL_SETTINGS_PATH = join(agentDir, "pi-base.json");
afterAll(() => rmSync(agentDir, { recursive: true, force: true }));
