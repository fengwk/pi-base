import { describe, expect, it } from "vitest";
import { formatElapsedDuration } from "../src/jobs/duration.js";
import { runningDuration } from "../src/jobs/lifecycle.js";
import { shortJobLabel } from "../src/jobs/records.js";
import { duration, plainText } from "../src/jobs/ui/format.js";
import {
  sanitizeSingleLineLabel,
  sanitizeTerminalLine,
  sanitizeTerminalText,
  sanitizeXmlText,
  stripAnsi,
} from "../src/text-sanitize.js";
import { escapeJobText, escapeJobXmlText, sanitizeJobText } from "../src/xml.js";

describe("shared text sanitization modes", () => {
  it("distinguishes XML, terminal multi-line, terminal log-line, and single-line label sanitization", () => {
    // Intent: XML preserves CR/LF/TAB, terminal expands TAB and drops CR, log lines turn controls into spaces,
    // and single-line labels collapse whitespace while every mode strips VT escape sequences.
    const raw = "\x1b[31mhi\x1b[0m\tthere\r\nnext\x00\x07\x0bline\x7f";

    expect(stripAnsi(raw)).toBe("hi\tthere\r\nnext\x00\x07\x0bline\x7f");
    expect(sanitizeXmlText(raw)).toBe("hi\tthere\r\nnextline");
    expect(sanitizeJobText(raw)).toBe("hi\tthere\r\nnextline");

    expect(sanitizeTerminalText(raw)).toBe("hi    there\nnextline");
    expect(plainText(raw)).toBe("hi    there\nnextline");

    expect(sanitizeTerminalLine("\x1b[32mok\x1b[0m\t\x00end\x7f")).toBe("ok  end ");

    expect(sanitizeSingleLineLabel(raw)).toBe("hi there next line");
    expect(shortJobLabel(raw)).toBe("hi there next line");

    expect(escapeJobXmlText('a "q" <tag> & \x1b[31mred\x1b[0m')).toBe('a "q" &lt;tag&gt; &amp; red');
    expect(escapeJobText('a "q" <tag> & \x1b[31mred\x1b[0m')).toBe("a &quot;q&quot; &lt;tag&gt; &amp; red");
  });
});

describe("shared elapsed duration formatting", () => {
  it("keeps distinct output precisions consistent across detailed, coarse-seconds, and coarse-minutes callers", () => {
    // Intent: callers share one elapsed-time calculation while keeping their exact output precisions and negative-clock clamp.
    const cases: Array<[number, string, string, string]> = [
      [-5_000, "0s", "0s", "0m"],
      [0, "0s", "0s", "0m"],
      [59_999, "59s", "59s", "0m"],
      [60_000, "1m00s", "1m", "1m"],
      [65_000, "1m05s", "1m", "1m"],
      [3_599_000, "59m59s", "59m", "59m"],
      [3_600_000, "1h", "1h", "1h"],
      [3_660_000, "1h1m", "1h", "1h"],
      [7_325_000, "2h2m", "2h", "2h"],
    ];
    for (const [elapsedMs, detailed, coarseSeconds, coarseMinutes] of cases) {
      const start = 10_000;
      const now = start + elapsedMs;
      expect(formatElapsedDuration(start, now, "detailed")).toBe(detailed);
      expect(duration(start, now)).toBe(detailed);
      expect(formatElapsedDuration(start, now, "coarse-seconds")).toBe(coarseSeconds);
      expect(runningDuration(start, now)).toBe(coarseSeconds);
      expect(formatElapsedDuration(start, now, "coarse-minutes")).toBe(coarseMinutes);
    }
  });
});
