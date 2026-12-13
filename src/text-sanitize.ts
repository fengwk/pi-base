import { stripVTControlCharacters } from "node:util";

/** Remove ANSI/VT terminal escape sequences without altering surrounding characters. */
export function stripAnsi(text: string): string {
  return stripVTControlCharacters(text);
}

/** XML / structured protocol data: preserve tabs and line breaks while stripping VT and other C0/C1 controls. */
export function sanitizeXmlText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

/** Terminal multi-line display: expand tabs, preserve LF, and strip VT, CR, and other C0/C1 controls. */
export function sanitizeTerminalText(text: string): string {
  return stripVTControlCharacters(text).replace(/\t/g, "    ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

/** Terminal single log line: strip VT sequences and replace remaining C0/C1 control bytes with spaces. */
export function sanitizeTerminalLine(line: string): string {
  return stripVTControlCharacters(line).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

/** Single-line label: strip VT and non-whitespace controls, collapse all whitespace runs to one space, and trim. */
export function sanitizeSingleLineLabel(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0e-\x1f\x7f-\x9f]/g, "").replace(/\s+/gu, " ").trim();
}
