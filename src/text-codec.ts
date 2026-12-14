import iconv from "iconv-lite";

export type TextBomKind = "none" | "utf-8" | "utf-16le" | "utf-16be" | "utf-32le" | "utf-32be";

export interface TextEncoding {
  /** Canonical display name: every label that resolves to this encoding reports it. */
  name: string;
  /** iconv-lite codec name used for decoding and encoding. */
  codec: string;
}

export interface DecodedTextFile {
  text: string;
  encoding: TextEncoding;
  bom: TextBomKind;
}

export interface TextFileMetadata {
  encoding: TextEncoding;
  bom: TextBomKind;
  /** Encoding explicitly chosen by a declaration inside the file prefix (when BOM-less). */
  declared?: TextEncoding;
}

/** The bytes are binary: a NUL byte, or a NUL character after a UTF-16/32 BOM. */
export class BinaryFileError extends Error {
  constructor() {
    super("The content is binary (it contains NUL bytes).");
    this.name = "BinaryFileError";
  }
}

/** A declaration names a label that does not resolve. */
export class UnsupportedEncodingLabelError extends Error {
  readonly label: string;
  readonly where: string;

  constructor(label: string, where: string) {
    super(`Unsupported declared text encoding "${label}" (${where}).`);
    this.name = "UnsupportedEncodingLabelError";
    this.label = label;
    this.where = where;
  }
}

/** The declared encoding and the bytes cannot both be right. */
export class EncodingDeclarationConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EncodingDeclarationConflictError";
  }
}

/** The text contains a character the chosen encoding cannot represent. */
export class UnrepresentableTextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnrepresentableTextError";
  }
}

const UTF8: TextEncoding = { name: "UTF-8", codec: "utf-8" };
const ASCII: TextEncoding = { name: "US-ASCII", codec: "us-ascii" };
const UTF16LE: TextEncoding = { name: "UTF-16LE", codec: "utf-16le" };
const UTF16BE: TextEncoding = { name: "UTF-16BE", codec: "utf-16be" };
const UTF32LE: TextEncoding = { name: "UTF-32LE", codec: "utf-32le" };
const UTF32BE: TextEncoding = { name: "UTF-32BE", codec: "utf-32be" };
const ISO_8859_1: TextEncoding = { name: "ISO-8859-1", codec: "latin1" };

const LEADING_BOM_CHAR = "\uFEFF";
/** Whole-file decode safety limit shared by read, edit, and decoded grep branches. */
export const MAX_TEXT_FILE_BYTES = 64 * 1024 * 1024;
/** Git's binary rule: a NUL byte in this prefix marks the content as binary. */
const BINARY_PROBE_BYTES = 8000;
/** Enough bytes to cover a 4-byte BOM plus the 8000-byte binary and 4096-byte declaration probes. */
export const TEXT_FILE_PROBE_BYTES = BINARY_PROBE_BYTES + 4;
/** HTML meta and JSP page directives are only honored inside this prefix. */
const SHORT_DECLARATION_BYTES = 1024;
/** Line-based declarations are only honored inside this prefix. */
const LONG_DECLARATION_BYTES = 4096;

interface BomSpec {
  bom: Exclude<TextBomKind, "none">;
  bytes: readonly number[];
  encoding: TextEncoding;
}

/** Ordered so the UTF-32LE mark wins over the UTF-16LE prefix it starts with. */
const BOM_SPECS: readonly BomSpec[] = [
  { bom: "utf-32le", bytes: [0xff, 0xfe, 0x00, 0x00], encoding: UTF32LE },
  { bom: "utf-32be", bytes: [0x00, 0x00, 0xfe, 0xff], encoding: UTF32BE },
  { bom: "utf-8", bytes: [0xef, 0xbb, 0xbf], encoding: UTF8 },
  { bom: "utf-16le", bytes: [0xff, 0xfe], encoding: UTF16LE },
  { bom: "utf-16be", bytes: [0xfe, 0xff], encoding: UTF16BE },
];

type DeclarationSource = "xml" | "css" | "html" | "python" | "ruby" | "jsp";

interface DeclaredLabel {
  label: string;
  where: string;
  source: DeclarationSource;
}

/** Labels whose canonical name and codec are shared by every declaration source. */
const CANONICAL_ENCODINGS: Readonly<Record<string, TextEncoding>> = {
  "utf-8": UTF8,
  utf8: UTF8,
  "us-ascii": ASCII,
  ascii: ASCII,
  "utf-16le": UTF16LE,
  utf16le: UTF16LE,
  "utf-16be": UTF16BE,
  utf16be: UTF16BE,
  "utf-32le": UTF32LE,
  utf32le: UTF32LE,
  "utf-32be": UTF32BE,
  utf32be: UTF32BE,
  latin1: ISO_8859_1,
  "latin-1": ISO_8859_1,
  "iso-8859-1": ISO_8859_1,
  "iso8859-1": ISO_8859_1,
  "windows-1252": { name: "windows-1252", codec: "windows-1252" },
  cp1252: { name: "windows-1252", codec: "windows-1252" },
  // iconv-lite's GB2312 alias is the GBK superset, matching the Encoding Standard.
  gb2312: { name: "GBK", codec: "gbk" },
  gbk: { name: "GBK", codec: "gbk" },
  cp936: { name: "GBK", codec: "gbk" },
  ms936: { name: "GBK", codec: "gbk" },
  gb18030: { name: "GB18030", codec: "gb18030" },
  big5: { name: "Big5", codec: "big5" },
  "big5-hkscs": { name: "Big5", codec: "big5" },
  cp950: { name: "Big5", codec: "big5" },
  shift_jis: { name: "Shift_JIS", codec: "shift_jis" },
  "shift-jis": { name: "Shift_JIS", codec: "shift_jis" },
  sjis: { name: "Shift_JIS", codec: "shift_jis" },
  "x-sjis": { name: "Shift_JIS", codec: "shift_jis" },
  ms_kanji: { name: "Shift_JIS", codec: "shift_jis" },
  "windows-31j": { name: "Shift_JIS", codec: "shift_jis" },
  cp932: { name: "Shift_JIS", codec: "shift_jis" },
  "euc-kr": { name: "EUC-KR", codec: "euc-kr" },
  euckr: { name: "EUC-KR", codec: "euc-kr" },
  "ks_c_5601-1987": { name: "EUC-KR", codec: "euc-kr" },
  cp949: { name: "EUC-KR", codec: "euc-kr" },
  "windows-949": { name: "EUC-KR", codec: "euc-kr" },
};

/** PEP 263 coding comment pattern, without a word boundary before `coding`. */
const CODING_COMMENT_RE = /^[ \t\f]*#.*?coding[:=][ \t]*([-_.a-zA-Z0-9]+)/;

function startsWithBytes(buffer: Buffer, bytes: readonly number[]): boolean {
  if (buffer.length < bytes.length) return false;
  for (let index = 0; index < bytes.length; index++) {
    if (buffer[index] !== bytes[index]) return false;
  }
  return true;
}

function detectBom(buffer: Buffer): BomSpec | null {
  return BOM_SPECS.find((spec) => startsWithBytes(buffer, spec.bytes)) ?? null;
}

export function detectBomKind(buffer: Buffer): TextBomKind {
  return detectBom(buffer)?.bom ?? "none";
}

function bomBytes(bom: TextBomKind): Buffer {
  const spec = BOM_SPECS.find((candidate) => candidate.bom === bom);
  return spec ? Buffer.from(spec.bytes) : Buffer.alloc(0);
}

function fileExtension(filePath: string): string {
  const name = filePath.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/**
 * CPython's `get_normal_name`, applied to Python and Ruby coding comments so
 * `utf-8-unix` keeps its meaning and `latin-1` stays true Latin-1.
 */
function pythonNormalizedName(raw: string): string {
  const candidate = raw.slice(0, 12).toLowerCase().replace(/_/g, "-");
  if (candidate === "utf-8" || candidate.startsWith("utf-8-")) return "utf-8";
  for (const prefix of ["latin-1", "iso-8859-1", "iso-latin-1"]) {
    if (candidate === prefix || candidate.startsWith(`${prefix}-`)) return "iso-8859-1";
  }
  return raw;
}

function canonicalEncodingFor(label: string): TextEncoding | undefined {
  return CANONICAL_ENCODINGS[label.trim().toLowerCase()];
}

/** WHATWG's own canonical name keeps display names stable for labels outside the table. */
function whatwgEncodingName(label: string): string | undefined {
  try {
    return new TextDecoder(label).encoding;
  } catch {
    return undefined;
  }
}

/** IANA lookup through iconv-lite's own names; `latin1` and friends stay true Latin-1. */
function resolveIanaLabel(label: string): TextEncoding | undefined {
  const canonical = canonicalEncodingFor(label);
  if (canonical) return canonical;
  if (!iconv.encodingExists(label)) return undefined;
  const whatwgName = whatwgEncodingName(label);
  if (whatwgName) return canonicalEncodingFor(whatwgName) ?? { name: whatwgName, codec: label };
  return { name: label.trim().toLowerCase(), codec: label };
}

/** WHATWG lookup through TextDecoder, so `gb2312` and `iso-8859-1` follow the Encoding Standard. */
function resolveWhatwgLabel(label: string): TextEncoding | undefined {
  const whatwgName = whatwgEncodingName(label);
  if (!whatwgName) return undefined;
  const canonical = canonicalEncodingFor(whatwgName);
  if (canonical) return canonical;
  return iconv.encodingExists(whatwgName) ? { name: whatwgName, codec: whatwgName } : undefined;
}

function isWideEncoding(encoding: TextEncoding): boolean {
  return encoding.name.startsWith("UTF-16") || encoding.name.startsWith("UTF-32");
}

/**
 * A declaration is written in ASCII bytes, so a codec it selects must encode
 * these characters unchanged. Nationally remapped punctuation such as `\`, `~`
 * or `$` stays out of the probe, as do the UTF-16/32 families that require a
 * byte order mark.
 */
const DECLARATION_PROBE = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 \t\r\n!\"#%'*,-./:;<=>?@_";
const declarationProbeResults = new Map<string, boolean>();

function encodesDeclarationProbe(encoding: TextEncoding): boolean {
  const cached = declarationProbeResults.get(encoding.codec);
  if (cached !== undefined) return cached;
  const compatible = iconv.encode(DECLARATION_PROBE, encoding.codec).equals(Buffer.from(DECLARATION_PROBE, "ascii"));
  declarationProbeResults.set(encoding.codec, compatible);
  return compatible;
}

function resolveLabel(label: string, source: DeclarationSource): TextEncoding | undefined {
  const prepared = source === "python" || source === "ruby" ? pythonNormalizedName(label) : label.trim();
  let encoding: TextEncoding | undefined;
  if (/^utf[-_]?8$/i.test(prepared)) encoding = UTF8;
  else if (/^(?:us[-_]?)?ascii$/i.test(prepared)) encoding = ASCII;
  else if (source === "html" || source === "css") encoding = resolveWhatwgLabel(prepared);
  else encoding = resolveIanaLabel(prepared) ?? resolveWhatwgLabel(prepared);
  return encoding && (isWideEncoding(encoding) || encodesDeclarationProbe(encoding)) ? encoding : undefined;
}

function resolveDeclaredLabel(declared: DeclaredLabel, bom: TextBomKind): TextEncoding {
  const label = declared.label.trim();
  const bomEncoding = encodingForBom(bom);
  const width = /^utf[-_]?(16|32)$/i.exec(label)?.[1];
  if (width) {
    const family = `UTF-${width}`;
    // A generic label leaves only the byte order unspecified, not the code unit width.
    if (bomEncoding?.name.startsWith(family)) return bomEncoding;
    const reason = bomEncoding ? `the byte order mark is ${bomEncoding.name}` : "the file has no byte order mark";
    throw new EncodingDeclarationConflictError(`Declared text encoding ${family} ${declared.where}, but ${reason}.`);
  }
  const encoding = resolveLabel(label, declared.source);
  if (!encoding) throw new UnsupportedEncodingLabelError(label, declared.where);
  // A declaration itself is ASCII, so an explicit wide label can only be right
  // when a byte order mark supplies the byte order.
  if (bom === "none" && isWideEncoding(encoding)) {
    throw new EncodingDeclarationConflictError(
      `Declared text encoding ${label.toUpperCase()} ${declared.where}, but the file has no byte order mark.`,
    );
  }
  // A byte order mark is authoritative, so a declaration beside it must agree.
  if (bomEncoding && bomEncoding.name !== encoding.name) {
    throw new EncodingDeclarationConflictError(
      `Declared text encoding ${encoding.name} ${declared.where}, but the byte order mark is ${bomEncoding.name}.`,
    );
  }
  return encoding;
}

/** WHATWG HTML prescan: `<meta charset>` or `http-equiv="Content-Type"`, ignoring hidden regions. */
function detectHtmlLabel(probe: string): string | undefined {
  const cleaned = probe
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ");
  const headEnd = cleaned.search(/<\/head\s*>|<body\b/i);
  const head = headEnd < 0 ? cleaned : cleaned.slice(0, headEnd);
  for (const meta of head.matchAll(/<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    const attributes = new Map<string, string>();
    for (const attribute of meta[0].matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
      attributes.set(attribute[1]!.toLowerCase(), (attribute[2] ?? attribute[3] ?? attribute[4] ?? "").trim());
    }
    const charset = attributes.get("charset");
    if (charset) return charset;
    if (attributes.get("http-equiv")?.toLowerCase() === "content-type") {
      const contentType = /\bcharset\s*=\s*["']?([-\w.]+)/i.exec(attributes.get("content") ?? "");
      if (contentType) return contentType[1];
    }
  }
  return undefined;
}

/** JSP `pageEncoding`, or `charset` inside `contentType`, of a page directive in the first 1024 bytes. */
function detectJspLabel(probe: string): string | undefined {
  for (const directive of probe.matchAll(/<%@\s*page\b([\s\S]*?)%>/gi)) {
    const body = directive[1] ?? "";
    const pageEncoding = /\bpageEncoding\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(body);
    if (pageEncoding) return (pageEncoding[1] ?? pageEncoding[2] ?? "").trim();
    const contentType = /\bcontentType\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(body);
    const charset = /\bcharset\s*=\s*([-\w.]+)/i.exec(contentType?.[1] ?? contentType?.[2] ?? "");
    if (charset) return charset[1];
  }
  return undefined;
}

function cookieDeclaration(probe: string, source: "python" | "ruby"): DeclaredLabel | undefined {
  const [first = "", second = ""] = probe.split(/\r\n|\r|\n/, 2);
  const firstMatch = CODING_COMMENT_RE.exec(first);
  if (firstMatch) return { label: firstMatch[1]!, where: `on line 1 of the ${source === "python" ? "Python" : "Ruby"} source`, source };
  const secondReadable = source === "python"
    // PEP 263 also reads line 2 when line 1 is blank, whitespace, or a comment.
    ? /^[ \t\f]*(?:#.*)?$/.test(first)
    : first.startsWith("#!");
  if (!secondReadable) return undefined;
  const secondMatch = CODING_COMMENT_RE.exec(second);
  return secondMatch
    ? { label: secondMatch[1]!, where: `on line 2 of the ${source === "python" ? "Python" : "Ruby"} source`, source }
    : undefined;
}

function detectDeclaredLabel(
  probe: string,
  filePath: string,
  options: { stripLeadingBom?: boolean; shortProbe?: string } = {},
): DeclaredLabel | undefined {
  const stripLeadingBom = options.stripLeadingBom === true;
  const text = stripLeadingBom && probe.startsWith(LEADING_BOM_CHAR) ? probe.slice(1) : probe;
  const xml = /^<\?xml\s[^?]*\bencoding\s*=\s*(["'])([A-Za-z][A-Za-z0-9._-]*)\1[^?]*\?>/.exec(text);
  if (xml) return { label: xml[2]!, where: "in the XML declaration", source: "xml" };
  const css = /^@charset "([A-Za-z][A-Za-z0-9._-]*)";/.exec(text);
  if (css) return { label: css[1]!, where: "in the @charset rule", source: "css" };
  const extension = fileExtension(filePath);
  if (extension === "html" || extension === "htm") {
    const shortText = options.shortProbe !== undefined
      ? (stripLeadingBom && options.shortProbe.startsWith(LEADING_BOM_CHAR) ? options.shortProbe.slice(1) : options.shortProbe)
      : text.slice(0, SHORT_DECLARATION_BYTES);
    const label = detectHtmlLabel(shortText);
    return label ? { label, where: "in the HTML head", source: "html" } : undefined;
  }
  if (extension === "jsp" || extension === "jspf" || extension === "tag") {
    const shortText = options.shortProbe !== undefined
      ? (stripLeadingBom && options.shortProbe.startsWith(LEADING_BOM_CHAR) ? options.shortProbe.slice(1) : options.shortProbe)
      : text.slice(0, SHORT_DECLARATION_BYTES);
    const label = detectJspLabel(shortText);
    return label ? { label, where: "in the JSP page directive", source: "jsp" } : undefined;
  }
  if (extension === "py" || extension === "pyw" || extension === "pyi") return cookieDeclaration(text, "python");
  if (extension === "rb") return cookieDeclaration(text, "ruby");
  return undefined;
}

/** Byte-preserving Latin-1 view: declarations are ASCII, so no earlier byte is reinterpreted. */
function declarationProbe(buffer: Buffer): string {
  return buffer.subarray(0, LONG_DECLARATION_BYTES).toString("latin1");
}

function detectDeclaredInEncodedBytes(buffer: Buffer, filePath: string): DeclaredLabel | undefined {
  return detectDeclaredLabel(declarationProbe(buffer), filePath, { stripLeadingBom: false });
}

function slicePrefixByWideBytes(text: string, encoding: TextEncoding, maxBytes: number): string {
  if (encoding.name.startsWith("UTF-16")) {
    const maxUnits = Math.floor(maxBytes / 2);
    if (text.length <= maxUnits) return text;
    if (maxUnits > 0) {
      const last = text.charCodeAt(maxUnits - 1);
      const next = text.charCodeAt(maxUnits);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        return text.slice(0, maxUnits - 1);
      }
    }
    return text.slice(0, maxUnits);
  }
  const maxCodePoints = Math.floor(maxBytes / 4);
  let offset = 0;
  let count = 0;
  while (offset < text.length && count < maxCodePoints) {
    const codePoint = text.codePointAt(offset)!;
    offset += codePoint >= 0x10000 ? 2 : 1;
    count += 1;
  }
  return text.slice(0, offset);
}

function detectDeclaredInWideText(bodyText: string, filePath: string, encoding: TextEncoding): DeclaredLabel | undefined {
  const longText = slicePrefixByWideBytes(bodyText, encoding, LONG_DECLARATION_BYTES);
  const shortText = slicePrefixByWideBytes(bodyText, encoding, SHORT_DECLARATION_BYTES);
  return detectDeclaredLabel(longText, filePath, { stripLeadingBom: false, shortProbe: shortText });
}

/**
 * Encodes the representable leading prefix of `text` up to `maxBytes` in `encoding`
 * so declaration window checks measure actual encoded bytes instead of UTF-16 code units.
 */
function encodeRepresentablePrefix(text: string, encoding: TextEncoding, maxBytes: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  for (let offset = 0; offset < text.length && total < maxBytes; ) {
    const codePoint = text.codePointAt(offset)!;
    const ch = String.fromCodePoint(codePoint);
    offset += ch.length;
    if (encoding.name === "US-ASCII") {
      if (codePoint > 0x7f) break;
      chunks.push(Buffer.from([codePoint]));
      total += 1;
      continue;
    }
    const encoded = iconv.encode(ch, encoding.codec, { addBOM: false });
    if (decodeWithReplacement(encoded, encoding) !== ch) break;
    chunks.push(encoded);
    total += encoded.length;
  }
  const combined = Buffer.concat(chunks);
  return combined.length > maxBytes ? combined.subarray(0, maxBytes) : combined;
}

function detectDeclaredLabelInByteWindow(
  bodyText: string,
  filePath: string,
  bom: TextBomKind,
  resolveCandidate: (declared: DeclaredLabel) => TextEncoding | undefined,
): DeclaredLabel | undefined {
  if (bom !== "none") {
    const bomEncoding = encodingForBom(bom);
    if (bomEncoding && isWideEncoding(bomEncoding)) {
      return detectDeclaredInWideText(bodyText, filePath, bomEncoding);
    }
    return detectDeclaredInEncodedBytes(Buffer.from(bodyText.slice(0, LONG_DECLARATION_BYTES), "utf8"), filePath);
  }
  const utf8Declared = detectDeclaredInEncodedBytes(Buffer.from(bodyText.slice(0, LONG_DECLARATION_BYTES), "utf8"), filePath);
  if (utf8Declared) return utf8Declared;

  // Non-UTF-8 encodings (e.g. GBK, windows-1252) can encode CJK/Latin prefixes in fewer bytes
  // than UTF-8, so verify whether a candidate inside the UTF-16 upper bound fits in its own byte window.
  const candidate = detectDeclaredLabel(bodyText.slice(0, LONG_DECLARATION_BYTES), filePath, { stripLeadingBom: false });
  if (!candidate) return undefined;
  let candidateEncoding: TextEncoding | undefined;
  try {
    candidateEncoding = resolveCandidate(candidate);
  } catch {
    return undefined;
  }
  if (!candidateEncoding || candidateEncoding.name === "UTF-8") return undefined;
  if (isWideEncoding(candidateEncoding)) {
    return detectDeclaredInWideText(bodyText, filePath, candidateEncoding);
  }
  return detectDeclaredInEncodedBytes(
    encodeRepresentablePrefix(bodyText, candidateEncoding, LONG_DECLARATION_BYTES),
    filePath,
  );
}

const UTF16_DECODERS: Readonly<Record<string, TextDecoder>> = {
  "UTF-16LE": new TextDecoder("utf-16le", { fatal: false, ignoreBOM: true }),
  "UTF-16BE": new TextDecoder("utf-16be", { fatal: false, ignoreBOM: true }),
};

/** UTF-32 is not a WHATWG encoding, so decode its units here and keep every output scalar valid. */
function decodeUtf32(buffer: Buffer, bigEndian: boolean): string {
  const characters: string[] = [];
  const completeLength = buffer.length - (buffer.length % 4);
  for (let offset = 0; offset < completeLength; offset += 4) {
    const codePoint = bigEndian ? buffer.readUInt32BE(offset) : buffer.readUInt32LE(offset);
    characters.push(
      codePoint <= 0x10ffff && (codePoint < 0xd800 || codePoint > 0xdfff)
        ? String.fromCodePoint(codePoint)
        : "\uFFFD",
    );
  }
  if (completeLength < buffer.length) characters.push("\uFFFD");
  return characters.join("");
}

/** Decodes with replacement characters instead of rejecting malformed or truncated input. */
function decodeWithReplacement(buffer: Buffer, encoding: TextEncoding): string {
  if (encoding.name === "UTF-8") return buffer.toString("utf8");
  const utf16Decoder = UTF16_DECODERS[encoding.name];
  if (utf16Decoder) return utf16Decoder.decode(buffer);
  if (encoding.name === "UTF-32LE") return decodeUtf32(buffer, false);
  if (encoding.name === "UTF-32BE") return decodeUtf32(buffer, true);
  return iconv.decode(buffer, encoding.codec, { stripBOM: false });
}

function hasNulByte(buffer: Buffer): boolean {
  return buffer.subarray(0, BINARY_PROBE_BYTES).includes(0);
}

/**
 * The binary rule for a BOM-marked file judges the characters decoded from the
 * first 8000 body bytes; the decoded text itself may legitimately contain NUL later.
 */
function decodeBinaryProbe(body: Buffer, bom: BomSpec): string {
  return decodeWithReplacement(body.subarray(0, Math.min(body.length, BINARY_PROBE_BYTES)), bom.encoding);
}

/**
 * Probes only a bounded file prefix (`TEXT_FILE_PROBE_BYTES`) to determine BOM,
 * binary status, and any declared encoding with the exact same rules as `decodeTextFile`.
 */
export function inspectTextFilePrefix(buffer: Buffer, filePath = ""): TextFileMetadata {
  const bom = detectBom(buffer);
  if (bom) {
    const body = buffer.subarray(bom.bytes.length);
    // A BOM-marked UTF-16/32 file always contains NUL bytes, so judge its characters.
    if (decodeBinaryProbe(body, bom).includes("\u0000")) throw new BinaryFileError();
    return { encoding: bom.encoding, bom: bom.bom };
  }
  if (hasNulByte(buffer)) throw new BinaryFileError();
  const declared = detectDeclaredInEncodedBytes(buffer, filePath);
  if (declared) {
    const encoding = resolveDeclaredLabel(declared, "none");
    return { encoding, bom: "none", declared: encoding };
  }
  return { encoding: UTF8, bom: "none" };
}

/**
 * Decodes text with the deterministic codec: BOM, then a standard declaration,
 * then replacement-decoded UTF-8. It never guesses. `filePath` selects the
 * file-extension declaration forms (HTML, JSP, Python, Ruby).
 */
export function decodeTextFile(buffer: Buffer, filePath = ""): DecodedTextFile {
  const metadata = inspectTextFilePrefix(buffer, filePath);
  if (metadata.bom !== "none") {
    const body = buffer.subarray(bomBytes(metadata.bom).length);
    return { text: decodeWithReplacement(body, metadata.encoding), encoding: metadata.encoding, bom: metadata.bom };
  }
  if (metadata.declared) {
    return { text: decodeWithReplacement(buffer, metadata.encoding), encoding: metadata.encoding, bom: "none" };
  }
  return { text: buffer.toString("utf8"), encoding: UTF8, bom: "none" };
}

/**
 * Resolves the encoding that a declaration in `text` selects using encoded byte
 * windows. `bom` is the byte order mark the file carries (or will carry), so
 * generic UTF-16/32 labels resolve against it and a BOM-less declaration conflicts.
 * A leading U+FEFF is treated as a whole-file BOM request here.
 */
export function resolveDeclaredEncoding(text: string, filePath: string, bom: TextBomKind): TextEncoding | undefined {
  const bodyText = text.startsWith(LEADING_BOM_CHAR) ? text.slice(1) : text;
  const declared = detectDeclaredLabelInByteWindow(bodyText, filePath, bom, (candidate) => resolveDeclaredLabel(candidate, bom));
  return declared ? resolveDeclaredLabel(declared, bom) : undefined;
}

/**
 * Resolves the effective declared encoding from the actual encoded output bytes
 * (without treating a leading U+FEFF in the body as a BOM request).
 */
export function resolveDeclaredEncodingForBytes(
  bytes: Buffer,
  bodyText: string,
  filePath: string,
  bom: TextBomKind,
): TextEncoding | undefined {
  if (bom === "none") {
    const declared = detectDeclaredInEncodedBytes(bytes, filePath);
    return declared ? resolveDeclaredLabel(declared, "none") : undefined;
  }
  if (bom === "utf-8") {
    const bodyBytes = bytes.subarray(bomBytes(bom).length);
    const declared = detectDeclaredInEncodedBytes(bodyBytes, filePath);
    return declared ? resolveDeclaredLabel(declared, bom) : undefined;
  }
  const bomEncoding = encodingForBom(bom);
  const declared = bomEncoding ? detectDeclaredInWideText(bodyText, filePath, bomEncoding) : undefined;
  return declared ? resolveDeclaredLabel(declared, bom) : undefined;
}

/**
 * Resolves how a whole-file rewrite encodes its content: the declaration inside
 * the new text decides (measured in encoded bytes), and a leading U+FEFF asks
 * for that encoding's byte order mark. Text without a declaration is written as UTF-8.
 */
export function resolveContentEncoding(text: string, filePath: string): { encoding: TextEncoding; bom: TextBomKind } {
  const requestsBom = text.startsWith(LEADING_BOM_CHAR);
  const bodyText = requestsBom ? text.slice(1) : text;
  const declared = detectDeclaredLabelInByteWindow(
    bodyText,
    filePath,
    "none",
    (candidate) => resolveContentLabel(candidate, requestsBom),
  );
  const encoding = declared ? resolveContentLabel(declared, requestsBom) : UTF8;
  if (!requestsBom) return { encoding, bom: "none" };
  const bom = bomKindForEncoding(encoding);
  if (bom === "none") {
    throw new EncodingDeclarationConflictError(
      `The leading U+FEFF requests a byte order mark, but ${encoding.name} ${declared ? "has none" : "is written without one"}.`,
    );
  }
  return { encoding, bom };
}

/**
 * A generic UTF-16/32 label names the byte order mark family and uses the LE
 * member; both generic and explicit wide labels require U+FEFF to supply the BOM.
 */
function resolveContentLabel(declared: DeclaredLabel, requestsBom: boolean): TextEncoding {
  const label = declared.label.trim();
  const genericWidth = /^utf[-_]?(16|32)$/i.exec(label)?.[1];
  if (genericWidth) {
    if (!requestsBom) {
      throw new EncodingDeclarationConflictError(
        `Declared text encoding UTF-${genericWidth} ${declared.where}, but the content has no byte order mark. This encoding label requires a leading U+FEFF.`,
      );
    }
    return genericWidth === "16" ? UTF16LE : UTF32LE;
  }
  if (/^utf[-_]?(16|32)(le|be)$/i.test(label)) {
    if (!requestsBom) {
      throw new EncodingDeclarationConflictError(
        `Declared text encoding ${label.toUpperCase()} ${declared.where}, but the content has no byte order mark. This encoding label requires a leading U+FEFF.`,
      );
    }
    const encoding = resolveLabel(label, declared.source);
    if (!encoding) throw new UnsupportedEncodingLabelError(label, declared.where);
    return encoding;
  }
  const encoding = resolveLabel(label, declared.source);
  if (!encoding) throw new UnsupportedEncodingLabelError(label, declared.where);
  return encoding;
}

export function encodingForBom(bom: TextBomKind): TextEncoding | undefined {
  return BOM_SPECS.find((spec) => spec.bom === bom)?.encoding;
}

/** Git's binary rule on a file prefix; a BOM opens a text file judged by its decoded characters. */
export function looksLikeBinary(buffer: Buffer): boolean {
  const bom = detectBom(buffer);
  if (bom) return decodeBinaryProbe(buffer.subarray(bom.bytes.length), bom).includes("\u0000");
  return hasNulByte(buffer);
}

/** The user-facing reason a tool could not use a text file, with the path it affects. */
export function formatTextFileError(error: unknown, displayPath: string, _action: string): string {
  if (error instanceof BinaryFileError) return `${displayPath} is a binary file (it contains NUL bytes).`;
  return `${displayPath}: ${(error as Error).message}`;
}

function bomKindForEncoding(encoding: TextEncoding): TextBomKind {
  return BOM_SPECS.find((spec) => spec.encoding.name === encoding.name)?.bom ?? "none";
}

function lineOfOffset(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index++) {
    const code = text.charCodeAt(index);
    if (code === 13) {
      if (text.charCodeAt(index + 1) === 10) index++;
      line++;
    } else if (code === 10) {
      line++;
    }
  }
  return line;
}

function describeUnrepresentable(encoding: TextEncoding, character: string, text: string, offset: number): UnrepresentableTextError {
  const hex = (character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
  const explanation = character === "\uFFFD"
    ? ` U+FFFD (\uFFFD) can represent bytes that could not be decoded.`
    : "";
  return new UnrepresentableTextError(
    `The resulting text cannot be encoded in ${encoding.name}: "${character}" (U+${hex}) on line ${lineOfOffset(text, offset)}.${explanation}`,
  );
}

function encodeExact(text: string, encoding: TextEncoding): Buffer {
  // Intent: Unicode-mode matching skips valid pairs and catches lone surrogates before lossy encoding.
  const loneSurrogate = text.search(/[\uD800-\uDFFF]/u);
  if (loneSurrogate !== -1) {
    const hex = text.charCodeAt(loneSurrogate).toString(16).toUpperCase();
    throw new UnrepresentableTextError(
      `The resulting text cannot be encoded in ${encoding.name}: unpaired UTF-16 surrogate U+${hex} on line ${lineOfOffset(text, loneSurrogate)}.`,
    );
  }
  if (encoding.name === "UTF-8") return Buffer.from(text, "utf8");
  if (encoding.name === "US-ASCII") {
    for (let offset = 0; offset < text.length; ) {
      const character = String.fromCodePoint(text.codePointAt(offset)!);
      if (character.codePointAt(0)! > 0x7f) throw describeUnrepresentable(encoding, character, text, offset);
      offset += character.length;
    }
    return Buffer.from(text, "ascii");
  }
  const bytes = iconv.encode(text, encoding.codec, { addBOM: false });
  if (decodeWithReplacement(bytes, encoding) === text) return bytes;
  for (let offset = 0; offset < text.length; ) {
    const character = String.fromCodePoint(text.codePointAt(offset)!);
    if (decodeWithReplacement(iconv.encode(character, encoding.codec), encoding) !== character) {
      throw describeUnrepresentable(encoding, character, text, offset);
    }
    offset += character.length;
  }
  throw new UnrepresentableTextError(`The resulting text cannot be encoded in ${encoding.name}.`);
}

/** Compares the decoded body with the original bytes without treating U+FEFF as a write request. */
export function decodedBytesRoundTrip(buffer: Buffer, file: DecodedTextFile): boolean {
  try {
    return buffer.subarray(bomBytes(file.bom).length).equals(encodeExact(file.text, file.encoding));
  } catch (error) {
    if (error instanceof UnrepresentableTextError) return false;
    throw error;
  }
}

/** Encodes decoded body text verbatim with `bom`, never stripping a leading U+FEFF. */
export function encodeTextBody(text: string, encoding: TextEncoding, bom: TextBomKind): Buffer {
  const bytes = encodeExact(text, encoding);
  const marker = bomBytes(bom);
  return marker.length === 0 ? bytes : Buffer.concat([marker, bytes]);
}

/** Encodes whole-file write content where a leading U+FEFF is a BOM request, not body content. */
export function encodeTextFile(text: string, encoding: TextEncoding, bom: TextBomKind): Buffer {
  const body = text.startsWith(LEADING_BOM_CHAR) ? text.slice(1) : text;
  return encodeTextBody(body, encoding, bom);
}
