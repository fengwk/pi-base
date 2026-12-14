import { execFile, spawnSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { createTempWorkspace } from "./helpers.js";

const execFileAsync = promisify(execFile);
const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;
const hasMagick = spawnSync("magick", ["-version"], { stdio: "ignore" }).status === 0;
const cliPath = resolve("skills/image-understanding/scripts/image-understanding-cli");
const skillDocPath = resolve("skills/image-understanding/SKILL.md");

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const TINY_GIF = Buffer.from("R0lGODlhAQABAPAAAP///wAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==", "base64");

function loadCliPythonSnippet(): string {
  return `import importlib.util
from importlib.machinery import SourceFileLoader
import os
import sys

sys.dont_write_bytecode = True
cli_path = os.environ["PI_BASE_IMAGE_CLI"]
spec = importlib.util.spec_from_loader(
    "image_understanding_cli",
    SourceFileLoader("image_understanding_cli", cli_path),
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
`;
}

async function runPython(code: string, env: NodeJS.ProcessEnv = {}) {
  const root = await createTempWorkspace();
  const scriptPath = join(root, "harness.py");
  await writeFile(scriptPath, `${loadCliPythonSnippet()}\n${code}`, "utf8");
  const result = spawnSync("python3", [scriptPath], {
    encoding: "utf8",
    env: {
      ...process.env,
      PI_BASE_IMAGE_CLI: cliPath,
      ...env,
    },
    timeout: 15_000,
  });
  return { root, result };
}

describe("image-understanding CLI", () => {
  it.skipIf(process.platform === "win32" || !hasPython3)("preserves mixed-case image URLs and keeps the MiniMax API key out of arguments", async () => {
    // Intent: credentials are inherited through the environment; passing them as --api-key would
    // expose the secret to process listings and other local process inspectors.
    const root = await createTempWorkspace();
    const capturePath = join(root, "capture.json");
    const imagePath = join(root, "image.png");
    // Intent: scheme matching is case-insensitive, but the remote path and query are not.
    const imageURL = "HtTpS://example.test/Image.png?Version=AbC";
    await writeFile(imagePath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
    const cli = resolve("skills/image-understanding/scripts/image-understanding-cli");
    const harnessPath = join(root, "harness.py");
    await writeFile(
      harnessPath,
      `import importlib.util
from importlib.machinery import SourceFileLoader
import json
import os
import sys

sys.dont_write_bytecode = True
cli_path = os.environ["PI_BASE_IMAGE_CLI"]
spec = importlib.util.spec_from_loader(
    "image_understanding_cli",
    SourceFileLoader("image_understanding_cli", cli_path),
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

sys.argv = [cli_path, "--prompt", "inspect", "--image", os.environ["PI_BASE_IMAGE"], "--image", os.environ["PI_BASE_IMAGE_URL"]]

def fake_call_api(payload, api_key):
    with open(os.environ["PI_BASE_CAPTURE"], "w", encoding="utf-8") as output:
        json.dump({
            "argv": sys.argv[1:],
            "apiKey": api_key,
            "payload": payload,
        }, output)
    return {"content": [{"type": "text", "text": "ok"}]}

module.call_api = fake_call_api
raise SystemExit(module.main())
`,
    );
    const apiKey = "test-secret-not-for-argv";

    await execFileAsync("python3", [harnessPath], {
      env: {
        ...process.env,
        MINIMAX_API_KEY: apiKey,
        PI_BASE_IMAGE_CLI: cli,
        PI_BASE_IMAGE: imagePath,
        PI_BASE_IMAGE_URL: imageURL,
        PI_BASE_CAPTURE: capturePath,
      },
    });

    const captured = JSON.parse(await readFile(capturePath, "utf8")) as {
      argv: string[];
      apiKey?: string;
      payload: {
        model: string;
        messages: Array<{
          role: string;
          content: Array<{
            type: string;
            text?: string;
            source?: { type: string; media_type?: string; data?: string; url?: string };
          }>;
        }>;
      };
    };
    expect(captured.apiKey).toBe(apiKey);
    expect(captured.argv).toEqual(["--prompt", "inspect", "--image", imagePath, "--image", imageURL]);
    expect(captured.argv).not.toContain("--api-key");
    expect(captured.argv).not.toContain(apiKey);
    expect(captured.payload.model).toBe("MiniMax-M3");
    expect(captured.payload.messages).toEqual([{
      role: "user",
      content: [
        { type: "text", text: "inspect" },
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: expect.any(String),
          },
        },
        { type: "image", source: { type: "url", url: imageURL } },
      ],
    }]);
    expect(captured.payload.messages[0]?.content[1]?.source?.data).not.toBe("");
  });

  it.skipIf(process.platform === "win32" || !hasPython3 || !hasMagick)(
    "converts multi-frame TIFF/ICO using the first frame with unique temp outputs while preserving native GIF and URLs",
    async () => {
      // Intent: reproduce H10 — ImageMagick without [0] emits numbered files and fails to find the
      // expected single PNG, and colliding basenames would overwrite each other in tmpdir.
      const root = await createTempWorkspace();
      const dirA = join(root, "a");
      const dirB = join(root, "b");
      await mkdir(dirA);
      await mkdir(dirB);
      const tiffA = join(dirA, "frame.tiff");
      const tiffB = join(dirB, "frame.tiff");
      const icoPath = join(root, "icon.ico");
      const gifPath = join(root, "anim.gif");
      const capturePath = join(root, "capture.json");

      // Generate real two-frame TIFFs (different first-frame colors) and a two-frame ICO.
      await execFileAsync("magick", ["-size", "2x2", "xc:red", "-size", "2x2", "xc:green", tiffA]);
      await execFileAsync("magick", ["-size", "2x2", "xc:blue", "-size", "2x2", "xc:yellow", tiffB]);
      await execFileAsync("magick", ["-size", "16x16", "xc:red", "-size", "32x32", "xc:blue", icoPath]);
      await writeFile(gifPath, TINY_GIF);

      const { result } = await runPython(
        `import json
sys.argv = [
    cli_path, "--prompt", "compare",
    "--image", os.environ["IMG_TIFF_A"],
    "--image", os.environ["IMG_TIFF_B"],
    "--image", os.environ["IMG_ICO"],
    "--image", os.environ["IMG_GIF"],
    "--image", "https://example.test/raw.gif",
    "--json",
]
def fake_call_api(payload, api_key):
    with open(os.environ["CAPTURE"], "w", encoding="utf-8") as fh:
        json.dump(payload, fh)
    return {"id": "msg_1", "content": [{"type": "text", "text": "converted ok"}]}
module.call_api = fake_call_api
raise SystemExit(module.main())
`,
        {
          MINIMAX_API_KEY: "test-key",
          IMG_TIFF_A: tiffA,
          IMG_TIFF_B: tiffB,
          IMG_ICO: icoPath,
          IMG_GIF: gifPath,
          CAPTURE: capturePath,
        },
      );

      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        id: "msg_1",
        content: [{ type: "text", text: "converted ok" }],
      });
      const payload = JSON.parse(await readFile(capturePath, "utf8"));
      const blocks = payload.messages[0].content.slice(1);
      expect(blocks).toHaveLength(5);
      // Both same-basename multi-frame TIFFs converted to distinct valid PNGs.
      expect(blocks[0].source.media_type).toBe("image/png");
      expect(blocks[1].source.media_type).toBe("image/png");
      expect(blocks[0].source.data).not.toBe(blocks[1].source.data);
      // Multi-frame ICO converted to PNG.
      expect(blocks[2].source.media_type).toBe("image/png");
      expect(Buffer.from(blocks[2].source.data, "base64").subarray(0, 4).toString("hex")).toBe("89504e47");
      // Native GIF and URL are never rewritten.
      expect(blocks[3].source).toEqual({
        type: "base64",
        media_type: "image/gif",
        data: TINY_GIF.toString("base64"),
      });
      expect(blocks[4].source).toEqual({
        type: "url",
        url: "https://example.test/raw.gif",
      });
    },
  );

  it.skipIf(process.platform === "win32" || !hasPython3)(
    "closes Pillow image handles via context management",
    async () => {
      // Intent: Pillow conversion must use a context manager so image file descriptors are closed reliably.
      const root = await createTempWorkspace();
      const fakePilDir = join(root, "fake-pil");
      await mkdir(join(fakePilDir, "PIL"), { recursive: true });
      const logPath = join(root, "pil-log.json");
      const bmpPath = join(root, "sample.bmp");
      await writeFile(bmpPath, Buffer.from("BM"));
      await writeFile(
        join(fakePilDir, "PIL", "__init__.py"),
        `from . import Image\n`,
        "utf8",
      );
      await writeFile(
        join(fakePilDir, "PIL", "Image.py"),
        `import builtins, json, os

events = []

def _flush():
    with builtins.open(os.environ["PIL_LOG"], "w", encoding="utf-8") as fh:
        json.dump(events, fh)

class FakeImage:
    def __init__(self, kind):
        self.kind = kind
    def __enter__(self):
        events.append(f"enter:{self.kind}")
        _flush()
        return self
    def __exit__(self, exc_type, exc, tb):
        events.append(f"exit:{self.kind}")
        _flush()
        return False
    def load(self):
        events.append("load")
        _flush()
    def convert(self, mode):
        events.append(f"convert:{mode}")
        _flush()
        return FakeImage("converted")
    def save(self, out, fmt):
        with builtins.open(out, "wb") as fh:
            fh.write(b"\\x89PNG\\r\\n\\x1a\\nfake")
        events.append(f"save:{fmt}")
        _flush()

def open(path):
    events.append("open")
    _flush()
    return FakeImage("opened")
`,
        "utf8",
      );

      const { result } = await runPython(
        `sys.argv = [cli_path, "--prompt", "hi", "--image", os.environ["BMP_PATH"]]
module.call_api = lambda payload, key: {"content": [{"type": "text", "text": "pil ok"}]}
raise SystemExit(module.main())
`,
        {
          MINIMAX_API_KEY: "test-key",
          PYTHONPATH: fakePilDir,
          PIL_LOG: logPath,
          BMP_PATH: bmpPath,
        },
      );

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("pil ok");
      const events = JSON.parse(await readFile(logPath, "utf8")) as string[];
      expect(events).toContain("enter:opened");
      expect(events).toContain("exit:opened");
    },
  );

  it.skipIf(process.platform === "win32" || !hasPython3)(
    "exits cleanly without tracebacks on missing converter, corrupt input, conversion timeout, and missing converter output",
    async () => {
      // Intent: local conversion errors must fail concisely with non-zero exit codes rather than raw tracebacks.
      const root = await createTempWorkspace();
      const fakeBin = join(root, "bin");
      await mkdir(fakeBin);
      const corruptTiff = join(root, "corrupt.tiff");
      await writeFile(corruptTiff, "not a real tiff image");

      // 1. Hide both Pillow and external converters, regardless of the host installation.
      const noConverter = await runPython(
        `import shutil
sys.modules["PIL"] = None
shutil.which = lambda _name: None
sys.argv = [cli_path, "--prompt", "hi", "--image", os.environ["CORRUPT"]]
raise SystemExit(module.main())
`,
        { MINIMAX_API_KEY: "secret-api-key-123", CORRUPT: corruptTiff },
      );
      expect(noConverter.result.status).toBe(1);
      expect(noConverter.result.stderr).toContain("no converter available");
      expect(noConverter.result.stderr).not.toContain("Traceback");
      expect(noConverter.result.stderr).not.toContain("secret-api-key-123");

      // 2. Corrupt input with real magick (or failing fake magick).
      const failMagick = join(fakeBin, "magick");
      await writeFile(failMagick, "#!/bin/sh\necho 'corrupt tiff' >&2\nexit 1\n", "utf8");
      await chmod(failMagick, 0o755);
      const corruptRun = await runPython(
        `sys.argv = [cli_path, "--prompt", "hi", "--image", os.environ["CORRUPT"]]
raise SystemExit(module.main())
`,
        { MINIMAX_API_KEY: "secret-api-key-123", CORRUPT: corruptTiff, PATH: `${fakeBin}:/usr/bin:/bin` },
      );
      expect(corruptRun.result.status).toBe(1);
      expect(corruptRun.result.stderr).toContain("Failed to convert image");
      expect(corruptRun.result.stderr).not.toContain("Traceback");

      // 3. Converter timeout.
      const slowMagick = join(fakeBin, "magick");
      await writeFile(slowMagick, "#!/bin/sh\nsleep 2\n", "utf8");
      await chmod(slowMagick, 0o755);
      const timeoutRun = await runPython(
        `module.CONVERSION_TIMEOUT_SECONDS = 0.2
sys.argv = [cli_path, "--prompt", "hi", "--image", os.environ["CORRUPT"]]
raise SystemExit(module.main())
`,
        { MINIMAX_API_KEY: "secret-api-key-123", CORRUPT: corruptTiff, PATH: `${fakeBin}:/usr/bin:/bin` },
      );
      expect(timeoutRun.result.status).toBe(1);
      expect(timeoutRun.result.stderr).toMatch(/timed out/i);
      expect(timeoutRun.result.stderr).not.toContain("Traceback");

      // 4. Converter exits 0 without producing the expected output file.
      await writeFile(slowMagick, "#!/bin/sh\nexit 0\n", "utf8");
      await chmod(slowMagick, 0o755);
      const missingOutRun = await runPython(
        `sys.argv = [cli_path, "--prompt", "hi", "--image", os.environ["CORRUPT"]]
raise SystemExit(module.main())
`,
        { MINIMAX_API_KEY: "secret-api-key-123", CORRUPT: corruptTiff, PATH: `${fakeBin}:/usr/bin:/bin` },
      );
      expect(missingOutRun.result.status).toBe(1);
      expect(missingOutRun.result.stderr).toContain("Failed to convert image");
      expect(missingOutRun.result.stderr).not.toContain("Traceback");
    },
  );

  it.skipIf(process.platform === "win32" || !hasPython3)(
    "handles network timeouts, invalid JSON/structure, credential redaction, local I/O errors, and English max-image errors",
    async () => {
      // Intent: API/network/JSON/I/O failures must never print tracebacks or leak MINIMAX_API_KEY,
      // and CLI diagnostics must consistently be in English.
      const root = await createTempWorkspace();
      const imgPath = join(root, "ok.png");
      await writeFile(imgPath, TINY_PNG);
      const secret = "sk-super-secret-minimax-token";

      // 1. Over 30 images -> English exit 2.
      const overLimitArgs = Array.from({ length: 31 }, () => ["--image", imgPath]).flat();
      const overLimit = spawnSync("python3", [cliPath, "--prompt", "hi", ...overLimitArgs], {
        encoding: "utf8",
        env: { ...process.env, MINIMAX_API_KEY: secret },
      });
      expect(overLimit.status).toBe(2);
      expect(overLimit.stderr).toMatch(/30/);
      expect(overLimit.stderr).not.toMatch(/[\u4e00-\u9fff]/);

      // 2. Network timeout (socket/TimeoutError during urlopen).
      const netTimeout = await runPython(
        `import urllib.request
def fake_urlopen(req, timeout=None):
    raise TimeoutError(f"timed out while sending {os.environ['MINIMAX_API_KEY']}")
urllib.request.urlopen = fake_urlopen
sys.argv = [cli_path, "--prompt", "hi", "--image", os.environ["IMG"]]
raise SystemExit(module.main())
`,
        { MINIMAX_API_KEY: secret, IMG: imgPath },
      );
      expect(netTimeout.result.status).toBe(1);
      expect(netTimeout.result.stderr).toMatch(/timed out|network/i);
      expect(netTimeout.result.stderr).not.toContain("Traceback");
      expect(netTimeout.result.stderr).not.toContain(secret);

      // 3. Invalid JSON body returned by API.
      const badJson = await runPython(
        `import io, urllib.request
class FakeResp:
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def read(self): return b"not-json-at-all"
urllib.request.urlopen = lambda req, timeout=None: FakeResp()
sys.argv = [cli_path, "--prompt", "hi", "--image", os.environ["IMG"]]
raise SystemExit(module.main())
`,
        { MINIMAX_API_KEY: secret, IMG: imgPath },
      );
      expect(badJson.result.status).toBe(1);
      expect(badJson.result.stderr).toMatch(/invalid json/i);
      expect(badJson.result.stderr).not.toContain("Traceback");

      // 4. Valid JSON but malformed response structure (non-list content / non-string text).
      const badStruct = await runPython(
        `import urllib.request
class FakeResp:
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def read(self): return b'{"content": "unexpected-string"}'
urllib.request.urlopen = lambda req, timeout=None: FakeResp()
sys.argv = [cli_path, "--prompt", "hi", "--image", os.environ["IMG"]]
raise SystemExit(module.main())
`,
        { MINIMAX_API_KEY: secret, IMG: imgPath },
      );
      expect(badStruct.result.status).toBe(1);
      expect(badStruct.result.stderr).toMatch(/invalid api response/i);
      expect(badStruct.result.stderr).not.toContain("Traceback");

      // 5. HTTPError echoing API key must redact credentials.
      const httpErr = await runPython(
        `import io, json, urllib.error, urllib.request
def fake_urlopen(req, timeout=None):
    body = json.dumps({"error": {"message": f"bad key {os.environ['MINIMAX_API_KEY']}"}}).encode("utf-8")
    raise urllib.error.HTTPError(req.full_url, 401, "Unauthorized", {}, io.BytesIO(body))
urllib.request.urlopen = fake_urlopen
sys.argv = [cli_path, "--prompt", "hi", "--image", os.environ["IMG"]]
raise SystemExit(module.main())
`,
        { MINIMAX_API_KEY: secret, IMG: imgPath },
      );
      expect(httpErr.result.status).toBe(1);
      expect(httpErr.result.stderr).toContain("HTTP 401");
      expect(httpErr.result.stderr).not.toContain(secret);
      expect(httpErr.result.stderr).not.toContain("Traceback");

      // 6. Local I/O OSError when reading image bytes.
      const ioErr = await runPython(
        `real_open = open
def failing_open(path, mode="r", *a, **kw):
    if path == os.environ["IMG"] and "b" in mode:
        raise PermissionError("permission denied")
    return real_open(path, mode, *a, **kw)
module.open = failing_open
sys.argv = [cli_path, "--prompt", "hi", "--image", os.environ["IMG"]]
raise SystemExit(module.main())
`,
        { MINIMAX_API_KEY: secret, IMG: imgPath },
      );
      expect(ioErr.result.status).toBe(1);
      expect(ioErr.result.stderr).toMatch(/permission denied|failed to read/i);
      expect(ioErr.result.stderr).not.toContain("Traceback");
    },
  );

  it("documents absolutePath, 30-image and 10 MB/MiB limits, and --json in SKILL.md", async () => {
    // Intent: keep the skill contract aligned with read's downgrade output and CLI options/limits.
    const doc = await readFile(skillDocPath, "utf8");
    expect(doc).toContain("`absolutePath`");
    expect(doc).not.toContain("`absolutePath` or `path`");
    expect(doc).toContain("--json");
    expect(doc).toMatch(/30\s+images/i);
    expect(doc).toMatch(/10\s*(MiB|MB)/i);
  });
});
