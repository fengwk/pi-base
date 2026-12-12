import { randomBytes } from "node:crypto";

const JOB_PREFIX = "jb_";
const SESSION_PREFIX = "se_";

/** Pi's tool execute callback has no parentToolCallId; nested calls end in a positive ordinal. */
export function isNestedCall(id: string): boolean {
  return /\/[1-9]\d*$/.test(id);
}

/** RFC 9562 UUIDv7: a 48-bit millisecond timestamp followed by random bits, so IDs sort by start time. */
function uuidv7(now = Date.now()): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(now, 0, 6);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A new job ID: `jb_` + UUIDv7. Every dispatch, resume, background command, or detached process gets one. */
export function newJobId(): string {
  return `${JOB_PREFIX}${uuidv7()}`;
}

export function isJobId(value: string): boolean {
  return value.startsWith(JOB_PREFIX);
}

/** The model-visible form of a Pi session ID: `se_` + the ID. Idempotent. */
export function sessionRef(sessionId: string): string {
  return sessionId.startsWith(SESSION_PREFIX) ? sessionId : `${SESSION_PREFIX}${sessionId}`;
}

/** The stored Pi session ID for a model-supplied value; accepts both `se_…` and legacy bare IDs. */
export function parseSessionRef(value: string): string {
  return value.startsWith(SESSION_PREFIX) ? value.slice(SESSION_PREFIX.length) : value;
}

/** UI label: UUIDv7 IDs share their time prefix, so the last six characters tell them apart. */
export function shortId(id: string): string {
  return `…${id.slice(-6)}`;
}
