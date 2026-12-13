import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTempWorkspace } from "./helpers.js";

describe("shell environment", () => {
  it("prepends the configured agent bin directory once while preserving PATH key casing", async () => {
    // Intent: fd/rg child processes depend on this PATH projection; custom agent directories and
    // Windows-style `Path` casing must not drop the caller's PATH or accumulate duplicate entries.
    const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    const originalPathEntries = Object.entries(process.env).filter(([key]) => key.toLowerCase() === "path");
    const clearPathEntries = () => {
      for (const key of Object.keys(process.env)) {
        if (key.toLowerCase() === "path") delete process.env[key];
      }
    };
    const agentDir = await createTempWorkspace();
    const existingBin = join(agentDir, "existing-bin");

    try {
      process.env.PI_CODING_AGENT_DIR = agentDir;
      clearPathEntries();
      process.env.Path = existingBin;

      const { getShellEnv } = await import("../src/internal/pi-coding-agent-utils.js");
      const expectedAgentBin = join(agentDir, "bin");
      const originalPathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path");
      const first = getShellEnv();
      const firstPathKey = Object.keys(first).find((key) => key.toLowerCase() === "path");
      expect(firstPathKey).toBe(originalPathKey);
      expect(first[firstPathKey!]).toBe(`${expectedAgentBin}${delimiter}${existingBin}`);
      expect(process.env[originalPathKey!]).toBe(existingBin);

      process.env[firstPathKey!] = first[firstPathKey!];
      const second = getShellEnv();
      expect(second[firstPathKey!]?.split(delimiter).filter((entry) => entry === expectedAgentBin)).toHaveLength(1);
    } finally {
      clearPathEntries();
      for (const [key, value] of originalPathEntries) process.env[key] = value;
      if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    }
  });
});

describe("managed fd/rg installation", () => {
  it.skipIf(process.platform === "win32")("prefers a compatible alternative and fails closed offline", async () => {
    // A legacy fd must not suppress ignore rules; another PATH binary may already support them.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousPath = process.env.PATH;
    const previousOffline = process.env.PI_OFFLINE;
    const root = await createTempWorkspace();
    const bin = join(root, "commands");
    await mkdir(bin);
    const legacy = join(bin, "fd");
    const alternative = join(bin, "fdfind");
    await writeFile(legacy, "#!/bin/sh\nexit 2\n", { mode: 0o755 });
    await writeFile(alternative, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    process.env.PATH = bin;
    process.env.PI_OFFLINE = "1";
    vi.resetModules();
    try {
      const { ensureFdNoRequireGit } = await import("../src/internal/pi-coding-agent-utils.js");
      await expect(ensureFdNoRequireGit(legacy)).resolves.toBe("fdfind");
      await rm(alternative);
      await expect(ensureFdNoRequireGit(legacy)).resolves.toBeUndefined();
      expect(await readFile(legacy, "utf8")).toBe("#!/bin/sh\nexit 2\n");
      const aborted = new AbortController();
      aborted.abort();
      await expect(ensureFdNoRequireGit(legacy, aborted.signal)).rejects.toThrow("Operation aborted");
      // A caller must also be able to interrupt an already running capability probe.
      const slow = join(bin, "slow-fd");
      await writeFile(slow, "#!/bin/sh\nexec /bin/sleep 20\n", { mode: 0o755 });
      const running = new AbortController();
      const pending = ensureFdNoRequireGit(slow, running.signal);
      setTimeout(() => running.abort(), 25);
      await expect(pending).rejects.toThrow("Operation aborted");
    } finally {
      vi.resetModules();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousOffline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = previousOffline;
    }
  });

  it.skipIf(process.platform !== "linux")("installs a separate compatible fd once without replacing the old binary", async () => {
    // Two callers share the new download; the original fd remains untouched and the cached
    // compatible executable is checked before it is reused.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousPath = process.env.PATH;
    const previousOffline = process.env.PI_OFFLINE;
    const root = await createTempWorkspace();
    const bin = join(root, "commands");
    const payloadDir = join(root, "payload");
    await mkdir(bin);
    await mkdir(payloadDir);
    const legacy = join(bin, "fd");
    const legacyScript = "#!/bin/sh\nexit 2\n";
    await writeFile(legacy, legacyScript, { mode: 0o755 });
    await writeFile(join(bin, "fdfind"), legacyScript, { mode: 0o755 });
    await writeFile(join(payloadDir, "fd"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const archive = join(root, "fd.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", payloadDir, "fd"]);
    const payload = await readFile(archive);
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
    delete process.env.PI_OFFLINE;
    vi.resetModules();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://github.com/sharkdp/fd/releases/tag/v10.3.0" } }))
      .mockResolvedValueOnce(new Response(payload, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { ensureFdNoRequireGit } = await import("../src/internal/pi-coding-agent-utils.js");
      const [first, second] = await Promise.all([ensureFdNoRequireGit(legacy), ensureFdNoRequireGit(legacy)]);
      expect(first).toBe(join(root, "agent", "bin", "fd-pi-base-compat"));
      expect(second).toBe(first);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await expect(ensureFdNoRequireGit(legacy)).resolves.toBe(first);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(await readFile(legacy, "utf8")).toBe(legacyScript);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousOffline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = previousOffline;
    }
  });

  it("selects musl Linux assets and rejects unsupported architectures", async () => {
    // Intent: Linux downloads must run on both musl and glibc systems, while unknown Node
    // architectures must fail closed rather than installing an incompatible binary.
    const { resolveManagedToolAssetName } = await import("../src/internal/pi-coding-agent-utils.js");
    expect(resolveManagedToolAssetName("fd", "10.3.0", "linux", "x64"))
      .toBe("fd-v10.3.0-x86_64-unknown-linux-musl.tar.gz");
    expect(resolveManagedToolAssetName("rg", "14.1.1", "linux", "arm64"))
      .toBe("ripgrep-14.1.1-aarch64-unknown-linux-musl.tar.gz");
    expect(resolveManagedToolAssetName("fd", "10.3.0", "linux", "riscv64")).toBeNull();
    expect(resolveManagedToolAssetName("rg", "14.1.1", "freebsd", "x64")).toBeNull();
  });

  it("does not treat invalid managed-tool paths as installed executables", async () => {
    // Intent: stale or corrupted paths must not short-circuit installation merely because they
    // exist; callers need a non-empty executable file, not a directory or non-executable residue.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousPath = process.env.PATH;
    const previousOffline = process.env.PI_OFFLINE;
    const agentDir = await createTempWorkspace();
    const managedPath = join(agentDir, "bin", process.platform === "win32" ? "rg.exe" : "rg");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PATH = "";
    process.env.PI_OFFLINE = "1";
    await mkdir(join(agentDir, "bin"), { recursive: true });
    await writeFile(managedPath, "not executable", { mode: 0o644 });
    vi.resetModules();

    try {
      const { ensureTool, getToolPath } = await import("../src/internal/pi-coding-agent-utils.js");
      if (process.platform !== "win32") expect(getToolPath("rg")).toBeNull();
      await rm(managedPath, { force: true });
      await mkdir(managedPath);
      expect(getToolPath("rg")).toBeNull();
      await expect(ensureTool("rg", true)).resolves.toBeUndefined();
    } finally {
      vi.resetModules();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousOffline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = previousOffline;
    }
  });

  it("shares one in-flight installation and clears it after failure", async () => {
    // Intent: parallel first-use tool calls must not download/extract the same binary twice, while
    // a failed attempt must still allow a later retry.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousPath = process.env.PATH;
    process.env.PI_CODING_AGENT_DIR = await createTempWorkspace();
    process.env.PATH = "";
    vi.resetModules();

    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const fetchMock = vi.fn(async () => {
      await fetchGate;
      return new Response("failed", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const { ensureTool } = await import("../src/internal/pi-coding-agent-utils.js");
      const first = ensureTool("rg", true);
      const second = ensureTool("rg", true);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      releaseFetch();
      await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
      await expect(ensureTool("rg", true)).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it("lets one waiter abort without cancelling the shared installation", async () => {
    // Intent: callers may stop waiting promptly, but the process-wide install
    // promise must continue for other waiters and must still be shared once.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousPath = process.env.PATH;
    process.env.PI_CODING_AGENT_DIR = await createTempWorkspace();
    process.env.PATH = "";
    vi.resetModules();

    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const fetchMock = vi.fn(async () => {
      await fetchGate;
      return new Response("failed", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const { ensureTool } = await import("../src/internal/pi-coding-agent-utils.js");
      const controller = new AbortController();
      const cancelledWaiter = ensureTool("rg", true, controller.signal);
      const sharedWaiter = ensureTool("rg", true);
      controller.abort();

      await expect(cancelledWaiter).rejects.toThrow("Operation aborted");
      releaseFetch();
      await expect(sharedWaiter).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it("removes partial archives when a managed-tool download stream fails", async () => {
    // Intent: interrupted downloads must not leave a shared archive behind; stale bytes both leak
    // disk space and can collide with another process installing the same tool.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousPath = process.env.PATH;
    const agentDir = await createTempWorkspace();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PATH = "";
    vi.resetModules();

    const brokenBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
        controller.error(new Error("download interrupted"));
      },
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, {
        status: 302,
        headers: { location: "https://github.com/BurntSushi/ripgrep/releases/tag/14.1.1" },
      }))
      .mockResolvedValueOnce(new Response(brokenBody, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    try {
      const { ensureTool } = await import("../src/internal/pi-coding-agent-utils.js");
      await expect(ensureTool("rg", true)).resolves.toBeUndefined();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        "https://github.com/BurntSushi/ripgrep/releases/latest",
        expect.objectContaining({ redirect: "manual" }),
      );
      expect(String(fetchMock.mock.calls[1]?.[0]))
        .toContain("https://github.com/BurntSushi/ripgrep/releases/download/14.1.1/");
      expect(await readdir(join(agentDir, "bin"))).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it("dynamically resolves getBinDir() when PI_CODING_AGENT_DIR changes after import", async () => {
    // Intent: managed tool lookup must reflect the live agent directory rather than freezing TOOLS_DIR at module import.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousPath = process.env.PATH;
    const agentA = await createTempWorkspace();
    const agentB = await createTempWorkspace();
    const binaryName = process.platform === "win32" ? "rg.exe" : "rg";
    const binaryInB = join(agentB, "bin", binaryName);
    await mkdir(join(agentB, "bin"), { recursive: true });
    await writeFile(binaryInB, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    process.env.PI_CODING_AGENT_DIR = agentA;
    process.env.PATH = "";
    vi.resetModules();

    try {
      const { getToolPath } = await import("../src/internal/pi-coding-agent-utils.js");
      expect(getToolPath("rg")).toBeNull();

      process.env.PI_CODING_AGENT_DIR = agentB;
      expect(getToolPath("rg")).toBe(binaryInB);
    } finally {
      vi.resetModules();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it.skipIf(process.platform === "win32")("requires status === 0 when probing system binaries", async () => {
    // Intent: a broken wrapper or shim that spawns without ENOENT but exits non-zero must not be treated as usable.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousPath = process.env.PATH;
    const root = await createTempWorkspace();
    const bin = join(root, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "rg"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
    await writeFile(join(bin, "fd"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await writeFile(join(bin, "fdfind"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    process.env.PATH = bin;
    vi.resetModules();

    try {
      const { getToolPath } = await import("../src/internal/pi-coding-agent-utils.js");
      expect(getToolPath("rg")).toBeNull();
      expect(getToolPath("fd")).toBe("fdfind");
    } finally {
      vi.resetModules();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it("skips GitHub releases/latest lookup for pinned darwin/x64 fd downloads", async () => {
    // Intent: darwin/x64 pins fd to 10.3.0; querying releases/latest first wastes a network round-trip and can fail unnecessarily.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousPath = process.env.PATH;
    const previousOffline = process.env.PI_OFFLINE;
    const platformDesc = Object.getOwnPropertyDescriptor(process, "platform");
    const archDesc = Object.getOwnPropertyDescriptor(process, "arch");
    const agentDir = await createTempWorkspace();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PATH = "";
    delete process.env.PI_OFFLINE;
    vi.resetModules();

    const fetchMock = vi.fn().mockResolvedValue(new Response("download failed", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    Object.defineProperty(process, "arch", { value: "x64", configurable: true });

    try {
      const { ensureTool } = await import("../src/internal/pi-coding-agent-utils.js");
      await expect(ensureTool("fd", true)).resolves.toBeUndefined();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
        "https://github.com/sharkdp/fd/releases/download/v10.3.0/fd-v10.3.0-x86_64-apple-darwin.tar.gz",
      );
    } finally {
      if (platformDesc) Object.defineProperty(process, "platform", platformDesc);
      if (archDesc) Object.defineProperty(process, "arch", archDesc);
      vi.unstubAllGlobals();
      vi.resetModules();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousOffline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = previousOffline;
    }
  });
});
