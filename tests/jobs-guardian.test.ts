// Intent: a real abrupt parent death must close the guardian protocol pipe and make the guardian terminate the registered process group.
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

describe("process group guardian", () => {
  it.skipIf(process.platform === "win32")("cleans up a registered group after its registering Node process is SIGKILLed", async () => {
    // Intent: this exercises EOF cleanup across actual OS processes rather than mocking the guardian's shell protocol.
    const cwd = await mkdtemp(join(tmpdir(), "guardian-"));
    const guardianUrl = pathToFileURL(`${process.cwd()}/src/jobs/guardian.ts`).href;
    const source = `
      import { spawn } from "node:child_process";
      const { registerProcessGroup } = await import(${JSON.stringify(guardianUrl)});
      const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      registerProcessGroup(process.pid);
      process.stdout.write("ready\\n");
      void sleeper;
    `;
    const parent = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", source], {
      cwd, detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pid = parent.pid;
    expect(pid).toBeDefined();

    let output = "";
    parent.stdout?.setEncoding("utf8");
    parent.stdout?.on("data", (chunk: string) => { output += chunk; });
    let stderr = "";
    parent.stderr?.setEncoding("utf8");
    parent.stderr?.on("data", (chunk: string) => { stderr += chunk; });

    const startedBy = Date.now();
    try {
      while (!output.includes("ready\n")) {
        if (parent.exitCode !== null || parent.signalCode !== null) {
          throw new Error(`guardian harness exited early (${parent.exitCode ?? parent.signalCode}): ${stderr}`);
        }
        if (Date.now() - startedBy > 3_000) throw new Error(`timed out waiting for harness: ${stderr}`);
        await delay(20);
      }

      parent.kill("SIGKILL");
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for harness SIGKILL")), 1_000);
        parent.once("close", () => { clearTimeout(timer); resolve(); });
      });

      const cleanupStarted = Date.now();
      let groupStillExists = true;
      while (Date.now() - cleanupStarted < 4_800) {
        try {
          process.kill(-pid!, 0);
          groupStillExists = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            groupStillExists = false;
            break;
          }
          throw error;
        }
        await delay(50);
      }
      expect(groupStillExists, `process group ${pid} was still alive after guardian cleanup`).toBe(false);
    } finally {
      // Intent: prevent a failed assertion or startup error from leaving a real process group behind.
      try { process.kill(-pid!, "SIGKILL"); } catch { /* group already gone */ }
      if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
      await rm(cwd, { recursive: true, force: true });
    }
  }, 8_000);
});
