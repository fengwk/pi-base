import iconv from "iconv-lite";
import { describe, expect, it } from "vitest";
import {
  BinaryFileError,
  EncodingDeclarationConflictError,
  UnrepresentableTextError,
  UnsupportedEncodingLabelError,
  type TextEncoding,
  decodeTextFile,
  encodeTextBody,
  encodeTextFile,
  formatTextFileError,
  looksLikeBinary,
  resolveContentEncoding,
  resolveDeclaredEncoding,
} from "../src/text-codec.js";

function encoded(text: string, encoding: string): Buffer {
  return encoding === "utf-8" ? Buffer.from(text, "utf8") : iconv.encode(text, encoding);
}

function declaredEncoding(text: string, filePath: string): TextEncoding {
  const encoding = resolveDeclaredEncoding(text, filePath, "none");
  if (!encoding) throw new Error(`expected a declaration in ${filePath}`);
  return encoding;
}

describe("text codec", () => {
  it.each([
    { bom: [0xff, 0xfe, 0x00, 0x00], encoding: "UTF-32LE", codec: "utf-32le" },
    { bom: [0x00, 0x00, 0xfe, 0xff], encoding: "UTF-32BE", codec: "utf-32be" },
    { bom: [0xef, 0xbb, 0xbf], encoding: "UTF-8", codec: "utf-8" },
    { bom: [0xff, 0xfe], encoding: "UTF-16LE", codec: "utf-16le" },
    { bom: [0xfe, 0xff], encoding: "UTF-16BE", codec: "utf-16be" },
  ])("decodes $encoding from its byte order mark", ({ bom, encoding, codec }) => {
    // Intent: each BOM decides its own encoding, and UTF-32LE must win over the
    // UTF-16LE mark it starts with.
    const bytes = Buffer.concat([Buffer.from(bom), encoded("中文 abc\n", codec)]);
    const decoded = decodeTextFile(bytes, "sample.txt");
    expect(decoded.encoding.name).toBe(encoding);
    expect(decoded.text).toBe("中文 abc\n");
    expect(encodeTextFile(decoded.text, decoded.encoding, decoded.bom)).toEqual(bytes);
  });

  it("does not guess BOM-less UTF-16 and follows Git's NUL rule", () => {
    // Intent: no statistical UTF-16/legacy guessing; a NUL byte is binary only
    // inside the first 8000 bytes, and control characters are ordinary text.
    expect(() => decodeTextFile(Buffer.from([0x41, 0x00, 0x42, 0x00]))).toThrow(BinaryFileError);
    const lateNul = Buffer.concat([Buffer.from("a".repeat(8000), "ascii"), Buffer.from([0x00])]);
    expect(decodeTextFile(lateNul).text).toBe(`${"a".repeat(8000)}\u0000`);
    expect(decodeTextFile(Buffer.from([0x1b, 0x1b, 0x41])).text).toBe("\u001b\u001bA");
  });

  it("replacement-decodes undeclared legacy bytes as UTF-8", () => {
    // Intent: no declaration means UTF-8, and invalid sequences become U+FFFD so
    // read can display a file that edit and grep then operate on.
    for (const [encoding, text] of [["gbk", "这是一个中文文件。\n"], ["big5", "中文\n"]] as const) {
      const bytes = encoded(text, encoding);
      const decoded = decodeTextFile(bytes, "sample.txt");
      expect(decoded.encoding.name).toBe("UTF-8");
      expect(decoded.text).toBe(bytes.toString("utf8"));
      expect(decoded.text).toContain("\uFFFD");
    }
  });

  it.each([
    { form: "XML declaration", filePath: "sample.xml", prefix: '<?xml version="1.0" encoding="GBK"?>\n', encoding: "gbk", name: "GBK", text: "中文 café" },
    { form: "CSS @charset", filePath: "sample.css", prefix: '@charset "windows-1252";\n', encoding: "windows-1252", name: "windows-1252", text: "café €" },
    { form: "HTML meta charset", filePath: "sample.html", prefix: '<!doctype html><html><head><meta charset="big5"></head>\n', encoding: "big5", name: "Big5", text: "中文" },
    { form: "HTML http-equiv", filePath: "sample.htm", prefix: '<html><head><meta content="text/html; charset=gb2312" http-equiv="Content-Type"></head>\n', encoding: "gbk", name: "GBK", text: "中文" },
    { form: "Python line 1", filePath: "sample.py", prefix: "# -*- coding: big5 -*-\n", encoding: "big5", name: "Big5", text: "中文" },
    { form: "Python line 2", filePath: "sample.pyw", prefix: "#!/usr/bin/env python\n# coding: shift_jis\n", encoding: "shift_jis", name: "Shift_JIS", text: "テスト" },
    { form: "Python fileencoding", filePath: "sample.pyi", prefix: "# fileencoding=gbk\n", encoding: "gbk", name: "GBK", text: "中文" },
    { form: "Ruby line 2", filePath: "sample.rb", prefix: "#!/usr/bin/env ruby\n# encoding: euc-kr\n", encoding: "euc-kr", name: "EUC-KR", text: "한국어" },
    { form: "JSP pageEncoding", filePath: "sample.jsp", prefix: '<%@ page pageEncoding="gbk" %>\n', encoding: "gbk", name: "GBK", text: "中文" },
    { form: "JSP contentType charset", filePath: "sample.tag", prefix: '<%@ page contentType="text/html; charset=big5" %>\n', encoding: "big5", name: "Big5", text: "中文" },
  ])("honors the $form declaration", ({ filePath, prefix, encoding, name, text }) => {
    // Intent: every supported declaration form selects its encoding, and the
    // canonical name is reported whatever label the file used.
    const content = `${prefix}${text}\nstate=old\n`;
    const bytes = encoded(content, encoding);
    const decoded = decodeTextFile(bytes, filePath);
    expect(decoded.encoding.name).toBe(name);
    expect(decoded.text).toBe(content);
    expect(encodeTextFile(decoded.text, decoded.encoding, decoded.bom)).toEqual(bytes);
  });

  it.each([
    { why: "a Markdown note", filePath: "notes.md", text: "# Notes on coding: style\n" },
    { why: "a text note", filePath: "notes.txt", text: "# coding: gbk\n" },
    { why: "a shell script", filePath: "script.sh", text: "# coding: gbk\n" },
    { why: "a coding comment on line 3", filePath: "sample.py", text: "print('x')\n\n# coding: gbk\n" },
    { why: "a JS string", filePath: "sample.ts", text: 'const xml = \'<?xml encoding="GBK"?>\';\n' },
    { why: "an HTML comment", filePath: "sample.html", text: '<html><head><!-- <meta charset="big5"> --></head>' },
    { why: "an HTML comment before a real declaration", filePath: "sample.html", text: '<html><head><!-- <meta charset="big5"> --><meta charset="gbk"></head>', expected: "GBK" },
    { why: "an HTML script body", filePath: "sample.html", text: "<html><head><script>const s = '<meta charset=\"big5\">';</script></head>" },
    { why: "an HTML body meta", filePath: "sample.html", text: '<html><head></head><body><meta charset="big5"></body>' },
    { why: "a @charset after the first byte", filePath: "sample.css", text: "/* x */\n@charset \"big5\";\n" },
    { why: "a CSS @charset with two spaces", filePath: "sample.css", text: '@charset  "gbk";\n' },
    { why: "a CSS @charset with a newline", filePath: "sample.css", text: '@charset\n"gbk";\n' },
    { why: "an XML declaration after the first byte", filePath: "sample.xml", text: '\n<?xml version="1.0" encoding="GBK"?>' },
  ])("ignores declaration-like text in $why", ({ filePath, text, expected }) => {
    // Intent: only a standard declaration in its defined position may choose the
    // codec; similar text elsewhere must not reinterpret ordinary UTF-8 files.
    const name = resolveDeclaredEncoding(text, filePath, "none")?.name;
    expect(name).toBe(expected);
    expect(decodeTextFile(Buffer.from(text, "utf8"), filePath).encoding.name).toBe(name ?? "UTF-8");
  });

  it("normalizes Python and Ruby coding labels like CPython", () => {
    // Intent: PEP 263 accepts suffixed labels such as `utf-8-unix`, and its
    // latin-1 aliases must stay true Latin-1 rather than WHATWG windows-1252.
    expect(declaredEncoding("# -*- coding: utf-8-unix -*-\n", "a.py").name).toBe("UTF-8");
    expect(declaredEncoding("# coding: utf8\n", "a.py").name).toBe("UTF-8");
    expect(declaredEncoding("# coding: latin-1\n", "a.py").name).toBe("ISO-8859-1");
    expect(declaredEncoding("#!/usr/bin/env ruby\n# coding: iso-8859-1-unix\n", "a.rb").name).toBe("ISO-8859-1");
    // CSS follows the Encoding Standard, where these labels mean windows-1252.
    expect(declaredEncoding('@charset "iso-8859-1";\n', "a.css").name).toBe("windows-1252");
    expect(declaredEncoding('@charset "gb2312";\n', "a.css").name).toBe("GBK");
  });

  it("lets a legacy declaration win over bytes that are also valid UTF-8", () => {
    // Intent: a declaration is authoritative even when the bytes are valid UTF-8;
    // decoding must not reject or reinterpret the file based on byte validity.
    const content = '<?xml version="1.0" encoding="GBK"?>\nabc茅xyz\n';
    const bytes = Buffer.from(content, "utf8");
    const decoded = decodeTextFile(bytes, "sample.xml");
    expect(decoded.encoding.name).toBe("GBK");
    expect(decoded.text).toBe(iconv.decode(bytes, "gbk"));
    expect(decoded.text).toContain("鑼厁");
    expect(decoded.text).not.toBe(content);
  });

  it("judges a BOM-marked file's binary rule inside the first 8000 decoded body bytes", () => {
    // Intent: a NUL character past the probe window is text; only the window decides.
    const lateNul = `${"a".repeat(4000)}\u0000tail\n`;
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(lateNul, "utf16le")]);
    expect(decodeTextFile(utf16, "sample.txt").text).toBe(lateNul);
    const utf8Text = `${"a".repeat(8000)}\u0000tail\n`;
    const utf8 = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(utf8Text, "utf8")]);
    expect(decodeTextFile(utf8, "sample.txt").text).toBe(utf8Text);
    const earlyNul = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("a\u0000b\n", "utf16le")]);
    expect(() => decodeTextFile(earlyNul, "sample.txt")).toThrow(BinaryFileError);
  });

  it("keeps unsupported labels and BOM conflicts explicit while replacement-decoding malformed bytes", () => {
    // Intent: only declarations that cannot be used fail; malformed bytes inside a
    // usable encoding become U+FFFD so read and edit share one text view.
    expect(() => declaredEncoding("# coding: x-unknown\n", "a.py")).toThrow(UnsupportedEncodingLabelError);
    expect(() => decodeTextFile(Buffer.from('# coding: x-unknown\n', "utf8"), "a.py")).toThrow(/Unsupported declared text encoding "x-unknown"/);
    // A byte order mark remains authoritative when a rewrite declaration is resolved.
    expect(() => resolveDeclaredEncoding('<?xml version="1.0" encoding="UTF-8"?>\n', "a.xml", "utf-16le"))
      .toThrow(EncodingDeclarationConflictError);
    // A generic UTF-16 label needs a byte order mark to resolve the byte order.
    expect(() => decodeTextFile(Buffer.from('# coding: utf-16\n', "utf8"), "a.py")).toThrow(EncodingDeclarationConflictError);
    // ASCII declarations replace their invalid high bytes rather than rejecting the file.
    expect(decodeTextFile(Buffer.from("# coding: ascii\ncaf\u00e9\n", "utf8"), "a.py")).toMatchObject({
      encoding: { name: "US-ASCII" },
      text: "# coding: ascii\ncaf\uFFFD\uFFFD\n",
    });
    // Invalid bytes under a declared legacy or UTF-8 encoding are replacement-decoded.
    const declaredGbk = Buffer.concat([Buffer.from("# coding: gbk\n", "ascii"), Buffer.from([0xff])]);
    expect(decodeTextFile(declaredGbk, "a.py").text).toBe("# coding: gbk\n\uFFFD");
    const declaredUtf8 = Buffer.concat([Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n'), Buffer.from([0xff])]);
    expect(decodeTextFile(declaredUtf8, "a.xml").text).toBe('<?xml version="1.0" encoding="UTF-8"?>\n\uFFFD');
  });

  it("replacement-decodes malformed UTF-8 so read text can be edited", () => {
    // Intent: the invalid byte that read shows as U+FFFD must re-encode as U+FFFD,
    // never as the original byte or a silently dropped character.
    const bytes = Buffer.from([0x61, 0x62, 0x63, 0xff, 0xef, 0xbc, 0x8c, 0x65, 0x0a]);
    const decoded = decodeTextFile(bytes, "sample.txt");
    expect(decoded.text).toBe("abc\uFFFD，e\n");
    expect(encodeTextFile(decoded.text, decoded.encoding, decoded.bom)).toEqual(Buffer.from(decoded.text, "utf8"));
  });

  it("replaces incomplete UTF-16 and invalid or truncated UTF-32 units", () => {
    // Intent: malformed wide-character tails must not be dropped and UTF-32 output
    // must contain only valid Unicode scalars, even when the input names a surrogate.
    const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from([0x61, 0x00, 0xff])]);
    expect(decodeTextFile(utf16le, "a.txt").text).toBe("a\uFFFD");
    const utf16be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from([0x00, 0x61, 0xff])]);
    expect(decodeTextFile(utf16be, "a.txt").text).toBe("a\uFFFD");
    const utf32le = Buffer.concat([
      Buffer.from([0xff, 0xfe, 0x00, 0x00]),
      Buffer.from([0x61, 0, 0, 0, 0x00, 0xd8, 0x00, 0x00, 0x00, 0x00, 0x11, 0x00, 0x61]),
    ]);
    const leText = decodeTextFile(utf32le, "a.txt").text;
    expect(leText).toBe("a\uFFFD\uFFFD\uFFFD");
    expect(leText).not.toMatch(/[\uD800-\uDFFF]/);
    const utf32be = Buffer.concat([
      Buffer.from([0x00, 0x00, 0xfe, 0xff]),
      Buffer.from([0x00, 0x00, 0x00, 0x61, 0x00, 0x00, 0xd8, 0x00]),
    ]);
    expect(decodeTextFile(utf32be, "a.txt").text).toBe("a\uFFFD");
  });

  it("encodes with the canonical name and refuses unrepresentable text", () => {
    // Intent: write/edit must fail with the offending character, code point and
    // line instead of writing replacement bytes.
    const latin1 = declaredEncoding("# coding: latin-1\n", "a.py");
    const error = (() => {
      try {
        encodeTextFile("ok\n中\n", latin1, "none");
        return undefined;
      } catch (caught) {
        return caught as Error;
      }
    })();
    expect(error).toBeInstanceOf(UnrepresentableTextError);
    expect(error?.message).toBe('The resulting text cannot be encoded in ISO-8859-1: "中" (U+4E2D) on line 2.');
    // A leading U+FEFF asks for a byte order mark; it is never encoded as content.
    expect(encodeTextFile("\uFEFFhello", latin1, "none")).toEqual(Buffer.from("hello", "latin1"));
  });

  it("resolves whole-file rewrite encodings from the content itself", () => {
    // Intent: write keeps a BOM the content asks for and accepts explicit UTF-16/32
    // byte-order labels only when U+FEFF requests their mark.
    expect(resolveContentEncoding("plain\n", "a.txt")).toMatchObject({ encoding: { name: "UTF-8" }, bom: "none" });
    expect(resolveContentEncoding("\uFEFFplain\n", "a.txt")).toMatchObject({ encoding: { name: "UTF-8" }, bom: "utf-8" });
    expect(resolveContentEncoding('\uFEFF<?xml version="1.0" encoding="UTF-16"?>\n', "a.xml")).toMatchObject({
      encoding: { name: "UTF-16LE" },
      bom: "utf-16le",
    });
    expect(resolveContentEncoding('\uFEFF<?xml version="1.0" encoding="UTF-16LE"?>\n', "a.xml")).toMatchObject({
      encoding: { name: "UTF-16LE" },
      bom: "utf-16le",
    });
    expect(resolveContentEncoding('\uFEFF<?xml version="1.0" encoding="UTF-16BE"?>\n', "a.xml")).toMatchObject({
      encoding: { name: "UTF-16BE" },
      bom: "utf-16be",
    });
    expect(resolveContentEncoding('\uFEFF<?xml version="1.0" encoding="UTF-32LE"?>\n', "a.xml")).toMatchObject({
      encoding: { name: "UTF-32LE" },
      bom: "utf-32le",
    });
    expect(resolveContentEncoding('\uFEFF<?xml version="1.0" encoding="UTF-32BE"?>\n', "a.xml")).toMatchObject({
      encoding: { name: "UTF-32BE" },
      bom: "utf-32be",
    });
    expect(() => resolveContentEncoding('<?xml version="1.0" encoding="UTF-16LE"?>\n', "a.xml")).toThrow(EncodingDeclarationConflictError);
    expect(() => resolveContentEncoding("\uFEFF# coding: gbk\n", "a.py")).toThrow(/byte order mark/);
  });

  it("refuses BOM-less wide declarations and ASCII-incompatible labels", () => {
    // Intent: a declaration is ASCII bytes, so it cannot establish a wide
    // encoding's byte order, and it must select a codec that keeps ASCII intact.
    for (const label of ["UTF-16LE", "UTF-16BE", "UTF-32LE", "UTF-32BE"]) {
      const bytes = Buffer.from(`<?xml version="1.0" encoding="${label}"?>\n<a/>\n`, "ascii");
      expect(() => decodeTextFile(bytes, "sample.xml"))
        .toThrow(new RegExp(`Declared text encoding ${label} in the XML declaration, but the file has no byte order mark\\.`));
    }
    for (const label of ["UTF-7", "base64", "hex"]) {
      const content = `<?xml version="1.0" encoding="${label}"?>\n<a/>\n`;
      expect(() => decodeTextFile(Buffer.from(content, "ascii"), "sample.xml")).toThrow(UnsupportedEncodingLabelError);
      expect(() => resolveContentEncoding(content, "sample.xml")).toThrow(UnsupportedEncodingLabelError);
    }
    // ASCII-compatible legacy declarations keep resolving.
    for (const label of ["GBK", "Big5", "Shift_JIS", "EUC-KR", "windows-1252", "ISO-8859-2"]) {
      expect(declaredEncoding(`<?xml version="1.0" encoding="${label}"?>\n`, "sample.xml").name).not.toBe("");
    }
  });

  it("explains that unrepresentable U+FFFD came from undecodable bytes", () => {
    // Intent: the error must describe the resulting text instead of calling file
    // content new, and U+FFFD needs a hint that it came from decoding.
    const gbk = declaredEncoding("# coding: gbk\n", "a.py");
    const error = (() => {
      try {
        encodeTextFile("ok\n\uFFFD\n", gbk, "none");
        return undefined;
      } catch (caught) {
        return caught as Error;
      }
    })();
    expect(error).toBeInstanceOf(UnrepresentableTextError);
    expect(error?.message).toBe(
      'The resulting text cannot be encoded in GBK: "\uFFFD" (U+FFFD) on line 2. '
      + "U+FFFD (\uFFFD) can represent bytes that could not be decoded.",
    );
  });

  it("describes binary files and declaration failures for the tools", () => {
    // Intent: the same codec failure reads as one actionable sentence per tool.
    expect(formatTextFileError(new BinaryFileError(), "bin.dat", "read"))
      .toBe("bin.dat is a binary file (it contains NUL bytes).");
    const unsupported = new UnsupportedEncodingLabelError("x-unknown", "on line 1 of the Python source");
    expect(formatTextFileError(unsupported, "src/data.py", "read"))
      .toContain('src/data.py: Unsupported declared text encoding "x-unknown"');
  });

  it("measures HTML and JSP declaration windows in encoded bytes rather than UTF-16 code units", () => {
    // Intent: F1 — 400 CJK characters fit in 400 UTF-16 units but exceed 1024 UTF-8 bytes;
    // string resolution must match decodeTextFile's 1024-byte prescan window.
    const utf8Html = `<!doctype html><html><head><title>${"中".repeat(400)}</title><meta charset="windows-1252"></head><body>ok</body></html>\n`;
    expect(decodeTextFile(Buffer.from(utf8Html, "utf8"), "sample.html").encoding.name).toBe("UTF-8");
    expect(resolveDeclaredEncoding(utf8Html, "sample.html", "none")).toBeUndefined();
    expect(resolveContentEncoding(utf8Html, "sample.html")).toMatchObject({ encoding: { name: "UTF-8" }, bom: "none" });

    const utf8Jsp = `<%@ page language="java" %><%-- ${"中".repeat(400)} --%><%@ page pageEncoding="windows-1252" %>\n`;
    expect(decodeTextFile(Buffer.from(utf8Jsp, "utf8"), "sample.jsp").encoding.name).toBe("UTF-8");
    expect(resolveDeclaredEncoding(utf8Jsp, "sample.jsp", "none")).toBeUndefined();
    expect(resolveContentEncoding(utf8Jsp, "sample.jsp")).toMatchObject({ encoding: { name: "UTF-8" }, bom: "none" });

    // In GBK, 400 CJK characters are 800 bytes so <meta charset="gbk"> stays within 1024 bytes.
    const gbkWithinWindow = `<!doctype html><html><head><title>${"中".repeat(400)}</title><meta charset="gbk"></head><body>中文</body></html>\n`;
    expect(decodeTextFile(encoded(gbkWithinWindow, "gbk"), "sample.html").encoding.name).toBe("GBK");
    expect(resolveContentEncoding(gbkWithinWindow, "sample.html")).toMatchObject({ encoding: { name: "GBK" }, bom: "none" });

    // In GBK, 520 CJK characters are 1040 bytes so <meta charset="gbk"> falls past 1024 bytes.
    const gbkPastWindow = `<!doctype html><html><head><title>${"中".repeat(520)}</title><meta charset="gbk"></head><body>中文</body></html>\n`;
    expect(decodeTextFile(encoded(gbkPastWindow, "gbk"), "sample.html").encoding.name).toBe("UTF-8");
    expect(resolveContentEncoding(gbkPastWindow, "sample.html")).toMatchObject({ encoding: { name: "UTF-8" }, bom: "none" });
  });

  it("refuses BOM-less generic UTF-16 and UTF-32 declarations directly in resolveContentEncoding", () => {
    // Intent: F1 — generic UTF-16/UTF-32 without a leading U+FEFF must throw in
    // resolveContentEncoding itself instead of returning a BOM-less wide encoding.
    expect(() => resolveContentEncoding('<?xml version="1.0" encoding="UTF-16"?>\n<a/>\n', "a.xml"))
      .toThrow(EncodingDeclarationConflictError);
    expect(() => resolveContentEncoding('<?xml version="1.0" encoding="UTF-32"?>\n<a/>\n', "a.xml"))
      .toThrow(EncodingDeclarationConflictError);
  });

  it("handles wide BOM byte windows, unknown late labels, literal body U+FEFF, and BOM binary probes", () => {
    // Intent: F1 — cover wide-BOM 1024-byte slicing (including surrogate pair boundary),
    // late unsupported/ASCII labels outside the byte window, encodeTextBody preserving leading U+FEFF,
    // and looksLikeBinary checking decoded characters for BOM-marked prefixes.
    const lateUnknownHtml = `<!doctype html><html><head><title>${"中".repeat(400)}</title><meta charset="x-unknown"></head>`;
    expect(resolveDeclaredEncoding(lateUnknownHtml, "a.html", "none")).toBeUndefined();
    const lateAsciiHtml = `<!doctype html><html><head><title>${"中".repeat(400)}</title><meta charset="us-ascii"></head>`;
    expect(resolveDeclaredEncoding(lateAsciiHtml, "a.html", "none")).toBeUndefined();

    // UTF-16 BOM with 520 BMP chars (> 1024 UTF-16 bytes) before <meta charset="utf-8"> is past the window.
    const utf16LateMeta = `<html><head><title>${"a".repeat(495)}🚀${"b".repeat(30)}</title><meta charset="utf-8"></head>`;
    expect(resolveDeclaredEncoding(utf16LateMeta, "a.html", "utf-16le")).toBeUndefined();

    // Leading U+FEFF with 400 CJK chars (= 800 UTF-16 bytes <= 1024) before <meta charset="UTF-16"> resolves UTF-16LE.
    const wideContent = `\uFEFF<html><head><title>${"中".repeat(400)}</title><meta charset="UTF-16"></head>`;
    expect(resolveContentEncoding(wideContent, "a.html")).toMatchObject({ encoding: { name: "UTF-16LE" }, bom: "utf-16le" });

    // encodeTextBody keeps leading U+FEFF intact instead of treating it as a BOM request.
    const utf8 = decodeTextFile(Buffer.from("ok", "utf8"), "a.txt").encoding;
    expect(encodeTextBody("\uFEFFhi", utf8, "utf-8")).toEqual(
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("\uFEFFhi", "utf8")]),
    );

    // looksLikeBinary judges decoded characters for BOM-marked prefixes.
    const utf16Binary = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("a\u0000b", "utf16le")]);
    expect(looksLikeBinary(utf16Binary)).toBe(true);
    const utf16Text = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("ab", "utf16le")]);
    expect(looksLikeBinary(utf16Text)).toBe(false);
  });
});
