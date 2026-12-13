import { stripVTControlCharacters } from "node:util";

/** Preserve line breaks and tabs while stripping VT escape sequences and other control bytes. */
export function sanitizeJobText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

/** Escape a string for safe insertion into an XML text node without quote entity noise. */
export function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Escape a string for safe insertion into a quoted XML attribute value. */
export function escapeXmlAttr(value: string): string {
  return escapeXmlText(value)
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Sanitize terminal output and escape it for an XML text node. */
export function escapeJobXmlText(text: string): string {
  return escapeXmlText(sanitizeJobText(text));
}

/** Job receipts embed raw terminal output. Preserve line breaks and escape for text or attributes. */
export function escapeJobText(text: string): string {
  return escapeXmlAttr(sanitizeJobText(text));
}

/** Escape a string for safe insertion into an XML text node or quoted attribute value. */
export function escapeXml(value: string): string {
  return escapeXmlAttr(value);
}

const XML_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
} as const;

/** Decode one layer of entities produced by escapeXml. */
export function unescapeXml(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (match, name: string) => (
    XML_ENTITIES[name as keyof typeof XML_ENTITIES] ?? match
  ));
}
