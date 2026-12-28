import { describe, expect, it } from "vitest";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  expandHomePath,
  isHomeShortcutPath,
  normalizeSlashes,
  relativePathWithinRoot,
  resolveLspToolPath,
  resolveToCwd,
  resolveToolPath,
  resolveToolWorkdir,
  describeToolWorkdirForDisplay,
} from "../src/path-utils.js";

const home = homedir();

describe("path utilities", () => {
  it.each(["@", "@types/global.d.ts", "@@team/file"])('keeps %s literal in tools, LSP and display', (input) => {
    const cwd = resolve("project");
    const target = { rawPath: input, absolutePath: resolve(cwd, input) };
    expect(resolveToolPath(input, cwd)).toEqual(target);
    expect(resolveLspToolPath(input, cwd)).toEqual(target);
    expect(describeToolWorkdirForDisplay(input)).toEqual({ rawWorkdir: input, usedDefault: false });
  });

  it("normalizes Windows-style separators for matching", () => {
    expect(normalizeSlashes("src\\nested\\file.ts")).toBe("src/nested/file.ts");
  });

  it("expands supported home-directory shortcuts consistently", () => {
    expect(expandHomePath("~")).toBe(home);
    expect(expandHomePath("~/bin/tool")).toBe(join(home, "bin", "tool"));
    expect(expandHomePath("~\\bin\\tool")).toBe(join(home, "bin\\tool"));
    expect(expandHomePath("$HOME/bin/tool")).toBe(join(home, "bin", "tool"));
    expect(expandHomePath("$HOME\\bin\\tool")).toBe(join(home, "bin\\tool"));
    expect(expandHomePath("${HOME}/bin/tool")).toBe(join(home, "bin", "tool"));
    expect(expandHomePath("${HOME}\\bin\\tool")).toBe(join(home, "bin\\tool"));
    expect(expandHomePath("$JAVA_HOME/bin/tool")).toBe("$JAVA_HOME/bin/tool");
  });

  it("identifies only supported home-directory shortcuts", () => {
    expect(isHomeShortcutPath("~")).toBe(true);
    expect(isHomeShortcutPath("~/bin")).toBe(true);
    expect(isHomeShortcutPath("$HOME/bin")).toBe(true);
    expect(isHomeShortcutPath("${HOME}/bin")).toBe(true);
    expect(isHomeShortcutPath("$JAVA_HOME/bin")).toBe(false);
  });

  it("resolves paths against cwd after separator and HOME normalization", () => {
    // Intent: permission matching already treats backslashes as separators; the
    // actual tool target and workdir must resolve to the same filesystem path.
    const cwd = resolve("/tmp", "pi-base-path-utils");
    expect(resolveToCwd("@src/index.ts", cwd)).toBe(resolve(cwd, "@src/index.ts"));
    expect(resolveToCwd("src\\nested\\file.ts", cwd)).toBe(resolve(cwd, "src/nested/file.ts"));
    expect(resolveToCwd("${HOME}/src/index.ts", cwd)).toBe(join(home, "src", "index.ts"));
    expect(resolveToCwd("~\\src\\index.ts", cwd)).toBe(join(home, "src", "index.ts"));
    expect(resolveToCwd("$HOME\\src\\index.ts", cwd)).toBe(join(home, "src", "index.ts"));
    expect(resolveToCwd("${HOME}\\src\\index.ts", cwd)).toBe(join(home, "src", "index.ts"));
    expect(resolveToCwd(`${cwd}/nested/../file.txt`, "/unused")).toBe(resolve(cwd, "file.txt"));

    const relative = resolveToolWorkdir("@packages\\app", cwd);
    expect(relative.rawWorkdir).toBe("@packages\\app");
    expect(relative.cwd).toBe(resolve(cwd, "@packages/app"));

    const absolute = resolveToolWorkdir(home, cwd);
    expect(absolute.rawWorkdir).toBe(home);
    expect(isAbsolute(absolute.cwd)).toBe(true);
    expect(absolute.cwd).toBe(home);
  });

  it("checks real path containment across POSIX, Windows drives, UNC shares, and sibling prefixes", () => {
    // Intent: root containment must rely on parsed platform relations rather than string prefixes.
    expect(relativePathWithinRoot("/repo", "/repo", "linux")).toBe(".");
    expect(relativePathWithinRoot("/repo", "/repo/src/app.ts", "linux")).toBe("src/app.ts");
    expect(relativePathWithinRoot("/repo", "/repo/..dotfile.ts", "linux")).toBe("..dotfile.ts");
    expect(relativePathWithinRoot("/repo", "/repo2/src/app.ts", "linux")).toBeUndefined();
    expect(relativePathWithinRoot("/repo", "/etc/passwd", "linux")).toBeUndefined();

    expect(relativePathWithinRoot("C:\\repo", "C:\\repo", "win32")).toBe(".");
    expect(relativePathWithinRoot("C:\\repo", "C:\\REPO\\src\\app.ts", "win32")).toBe("src/app.ts");
    expect(relativePathWithinRoot("C:\\repo", "C:\\repo\\..cache\\child.txt", "win32")).toBe("..cache/child.txt");
    expect(relativePathWithinRoot("C:\\repo", "C:\\repo2\\src\\app.ts", "win32")).toBeUndefined();
    expect(relativePathWithinRoot("C:\\repo", "D:\\repo\\src\\app.ts", "win32")).toBeUndefined();
    expect(relativePathWithinRoot("C:\\repo", "\\\\server\\share\\src\\app.ts", "win32")).toBeUndefined();
    expect(relativePathWithinRoot("\\\\server\\share", "\\\\server\\share\\src\\app.ts", "win32")).toBe("src/app.ts");
    expect(relativePathWithinRoot("\\\\server\\share1", "\\\\server\\share2\\src\\app.ts", "win32")).toBeUndefined();
    expect(relativePathWithinRoot("\\\\server1\\share", "\\\\server2\\share\\src\\app.ts", "win32")).toBeUndefined();
    expect(relativePathWithinRoot("C:\\repo", "\\\\?\\C:\\repo\\src\\app.ts", "win32")).toBeUndefined();
  });

  it("resolves LSP file URLs and Windows paths using platform-aware semantics", () => {
    // Intent: permission and LSP share one file:// and Windows path resolver across platforms.
    expect(resolveLspToolPath("file:///repo/src/private%20file.ts", "/unused", "linux")).toEqual({
      rawPath: "file:///repo/src/private%20file.ts",
      absolutePath: "/repo/src/private file.ts",
    });
    expect(resolveLspToolPath("file:///C:/repo/src/private%20file.ts", "C:\\unused", "win32")).toEqual({
      rawPath: "file:///C:/repo/src/private%20file.ts",
      absolutePath: "C:\\repo\\src\\private file.ts",
    });
    expect(resolveLspToolPath("file://server/share/src/app.ts", "C:\\unused", "win32")).toEqual({
      rawPath: "file://server/share/src/app.ts",
      absolutePath: "\\\\server\\share\\src\\app.ts",
    });
    expect(resolveToolPath("D:\\other\\file.ts", "C:\\repo", "win32")).toEqual({
      rawPath: "D:\\other\\file.ts",
      absolutePath: "D:\\other\\file.ts",
    });
  });
});
