import { describe, expect, it } from "vitest";
import { escapeJobText, escapeJobXmlText, escapeXml, escapeXmlAttr, escapeXmlText, sanitizeJobText, unescapeXml } from "../src/xml.js";

describe("xml helpers", () => {
  it("round-trips escaped task envelope values", () => {
    // Intent: persisted task envelopes must recover their original text for UI rendering without
    // weakening the escaping used when the envelope is first constructed.
    const value = `<task id="a&b">'quoted'</task>`;
    expect(unescapeXml(escapeXml(value))).toBe(value);
  });

  it("decodes exactly one entity layer", () => {
    // Intent: a child-controlled literal entity must not be recursively decoded into markup.
    expect(unescapeXml("&amp;lt;task&amp;gt;")).toBe("&lt;task&gt;");
    expect(unescapeXml("&amp;quot;")).toBe("&quot;");
  });

  it("separates XML text-node escaping from attribute escaping while preserving control-sequence sanitization", () => {
    // Intent: text nodes avoid &quot;/&apos; noise while still escaping <>& and stripping terminal escapes;
    // attribute escaping still quotes " and ' so quoted attribute values cannot break out.
    const raw = '\x1b[31m"quoted" & \'single\' <tag>\n\tline2\x07\x9b';
    expect(sanitizeJobText(raw)).toBe('"quoted" & \'single\' <tag>\n\tline2');
    expect(escapeXmlText('"a" & \'b\' <c>')).toBe('"a" &amp; \'b\' &lt;c&gt;');
    expect(escapeXmlAttr('"a" & \'b\' <c>')).toBe("&quot;a&quot; &amp; &apos;b&apos; &lt;c&gt;");
    expect(escapeJobXmlText(raw)).toBe('"quoted" &amp; \'single\' &lt;tag&gt;\n\tline2');
    expect(escapeJobText(raw)).toBe("&quot;quoted&quot; &amp; &apos;single&apos; &lt;tag&gt;\n\tline2");
    expect(unescapeXml(escapeJobXmlText(raw))).toBe('"quoted" & \'single\' <tag>\n\tline2');
    expect(unescapeXml(escapeJobText(raw))).toBe('"quoted" & \'single\' <tag>\n\tline2');
  });
});
