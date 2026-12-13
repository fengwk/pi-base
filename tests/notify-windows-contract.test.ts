import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Static/contract verification for scripts/notify_windows.ps1.
// NOTE: Linux CI/dev environments cannot run Windows PowerShell / Win32 APIs directly;
// these tests verify structural and behavioral contracts in the script source without
// claiming live Windows execution.
const ps1Path = resolve("scripts/notify_windows.ps1");

function readScript(): string {
  return readFileSync(ps1Path, "utf8");
}

function extractBetween(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  expect(start, `Missing marker: ${startMarker}`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf(endMarker, start + startMarker.length);
  expect(end, `Missing end marker: ${endMarker}`).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("notify_windows.ps1 static/contract guarantees", () => {
  it("uses 64-bit safe LParam.ToInt64() masking in WndProc instead of LParam.ToInt32()", () => {
    // Intent: 64-bit Windows shell tray messages can set upper bits of LParam, causing ToInt32() to overflow.
    const src = readScript();
    expect(src).not.toMatch(/LParam\.ToInt32\s*\(/);
    expect(src).toMatch(/LParam\.ToInt64\s*\(\s*\)\s*&\s*0xFFFF/);
  });

  it("captures terminal window identity at notification creation time and passes it to jump mode", () => {
    // Intent: capturing at creation time (not click time) avoids binding to whatever app is foreground on click.
    const src = readScript();

    // Parameters accept target identity for jump mode.
    for (const paramName of [
      "$TargetHwndBase64",
      "$TargetPidBase64",
      "$TargetProcessNameBase64",
      "$TargetProcessStartTicksBase64",
      "$TargetClassNameBase64",
    ]) {
      expect(src).toContain(paramName);
    }

    // Notification creation resolves the originating terminal BEFORE creating/showing the notification form.
    const resolveCallIndex = src.indexOf("Resolve-OriginTerminalWindow");
    const formShowIndex = src.indexOf("$form.Show()");
    expect(resolveCallIndex).toBeGreaterThan(0);
    expect(formShowIndex).toBeGreaterThan(0);
    expect(src.indexOf("Resolve-OriginTerminalWindow", src.indexOf("if ($Mode -eq 'jump')"))).toBeLessThan(formShowIndex);

    // Start-JumpWorker forwards the captured target identity payload.
    const workerFn = extractBetween(src, "function Start-JumpWorker(", "\nif ($Mode -eq 'jump')");
    expect(workerFn).toContain("TargetHwndBase64");
    expect(workerFn).toContain("TargetPidBase64");
    expect(workerFn).toContain("TargetProcessNameBase64");
    expect(workerFn).toContain("TargetProcessStartTicksBase64");
    expect(workerFn).toContain("TargetClassNameBase64");
  });

  it("resolves originating terminal windows via process ancestors and EnumWindows without trusting GetForegroundWindow", () => {
    // Intent: background terminals, multi-window WT, and non-WT terminals require process/window enumeration
    // rather than snapshotting the foreground window or counting Get-Process MainWindowHandle entries.
    const src = readScript();

    // Win32 interop includes EnumWindows, IsWindowVisible, GetClassName, and Toolhelp32 ancestor traversal with CloseHandle.
    expect(src).toContain("EnumWindows");
    expect(src).toContain("IsWindowVisible");
    expect(src).toContain("GetClassName");
    expect(src).toContain("CreateToolhelp32Snapshot");
    expect(src).toContain("Process32FirstW");
    expect(src).toContain("Process32NextW");
    expect(src).toContain("CloseHandle");

    // Origin resolution does not fall back to GetForegroundWindow() and refuses ambiguous multi-window matches.
    const resolveFn = extractBetween(src, "function Resolve-OriginTerminalWindow(", "\nfunction Test-VerifiedTargetWindow(");
    expect(resolveFn).not.toContain("GetForegroundWindow");
    expect(resolveFn).not.toContain("Get-ForegroundRootWindow");
    expect(resolveFn).toContain("CASCADIA_HOSTING_WINDOW_CLASS");
    expect(resolveFn).toMatch(/\.Count\s*-eq\s*1/);
  });

  it("re-verifies window handle, visibility, root ancestry, PID, process identity, start time, and class in jump mode without focus-stealing fallback", () => {
    // Intent: closed windows, reused HWNDs, reused PIDs, or missing targets must skip activation
    // (never stealing focus to the current foreground window) while still running the tmux jump callback.
    const src = readScript();

    const metaFn = extractBetween(src, "function Get-ProcessMetadata(", "\nfunction New-WindowTargetIdentity(");
    expect(metaFn).toContain("StartTime");

    const verifyFn = extractBetween(src, "function Test-VerifiedTargetWindow(", "\nfunction Invoke-WindowActivation(");
    expect(verifyFn).toContain("IsWindow(");
    expect(verifyFn).toContain("Get-RootWindow");
    expect(verifyFn).toContain("IsWindowVisible(");
    expect(verifyFn).toContain("GetWindowThreadProcessId(");
    expect(verifyFn).toContain("ProcessName");
    expect(verifyFn).toContain("StartTicks");
    expect(verifyFn).toContain("GetWindowClassName");

    const jumpBlock = extractBetween(src, "if ($Mode -eq 'jump') {", "\n$title = Limit-Text");
    expect(jumpBlock).not.toContain("GetForegroundWindow");
    expect(jumpBlock).not.toContain("Get-ForegroundRootWindow");
    expect(jumpBlock).toContain("Test-VerifiedTargetWindow");
    expect(jumpBlock).toContain("Invoke-WslJumpCallback");
  });

  it("degrades cleanly when optional icons are missing or unreadable without leaking GDI bitmaps or HICON handles", () => {
    // Intent: title-icon and notification icon loading must dispose temporary Bitmaps and destroy
    // created HICON handles in finally blocks while falling back to SystemIcons.Application.
    const src = readScript();
    expect(src).not.toContain("[System.Drawing.Icon]::FromHandle(([System.Drawing.Bitmap]::FromFile");
    expect(src).toContain("$titleBitmap.Dispose()");
    expect(src).toContain("[PiWindowsNotify]::DestroyIcon($titleIconHandle)");
    expect(src).toContain("[PiWindowsNotify]::DestroyIcon($iconHandle)");
    expect(src).toContain("[System.Drawing.SystemIcons]::Application.Handle");
  });

  it("keeps embedded C# compatible with Windows PowerShell 5.1 (.NET Framework C# 5)", () => {
    // Intent: Windows WSL invokes powershell.exe (5.1), whose Add-Type compiler only supports C# 5 syntax.
    const src = readScript();
    const csharpBlock = extractBetween(src, 'Add-Type -ReferencedAssemblies', '\n"@');
    expect(csharpBlock).not.toMatch(/\bout\s+var\b/);
    expect(csharpBlock).not.toMatch(/\?"/);
    expect(csharpBlock).not.toMatch(/\$"/);
    expect(csharpBlock).not.toContain("=>");
  });
});
