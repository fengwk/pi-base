import { spawn, type ChildProcess } from "node:child_process";

const GUARDIAN_SCRIPT = `
pgids=""
while IFS= read -r line; do
  case "$line" in
    +[0-9]*)
      pgid=\${line#+}
      case "$pgid" in *[!0-9]*|'') continue ;; esac
      case " $pgids " in *" $pgid "*) ;; *) pgids="$pgids $pgid" ;; esac
      ;;
    -[0-9]*)
      pgid=\${line#-}
      case "$pgid" in *[!0-9]*|'') continue ;; esac
      remaining=""
      for item in $pgids; do
        if [ "$item" != "$pgid" ]; then remaining="$remaining $item"; fi
      done
      pgids="$remaining"
      ;;
  esac
done
[ -n "$pgids" ] || exit 0
for pgid in $pgids; do
  kill -TERM "-$pgid" 2>/dev/null || :
done
sleep 3
for pgid in $pgids; do
  if kill -0 "-$pgid" 2>/dev/null; then
    kill -KILL "-$pgid" 2>/dev/null || :
  fi
done
`;

let guardian: ChildProcess | undefined;
let guardianInput: NodeJS.WritableStream | undefined;
const registrations = new Map<number, number>();

function ensureGuardian(): void {
  if (process.platform === "win32" || (guardian && guardianInput && !guardian.killed)) return;

  const child = spawn("/bin/sh", ["-c", GUARDIAN_SCRIPT], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  guardian = child;
  guardianInput = child.stdin;
  child.unref();
  (child.stdin as (NodeJS.WritableStream & { unref?: () => void }) | null)?.unref?.();
  child.stdin?.on("error", () => undefined);
  child.once("close", () => {
    if (guardian === child) {
      guardian = undefined;
      guardianInput = undefined;
    }
  });
  child.once("error", () => {
    if (guardian === child) {
      guardian = undefined;
      guardianInput = undefined;
    }
  });

  for (const pgid of registrations.keys()) {
    child.stdin?.write(`+${pgid}\n`);
  }
}

/** Register a POSIX process group for cleanup if this process exits unexpectedly. */
export function registerProcessGroup(pgid: number): () => void {
  if (process.platform === "win32") return () => undefined;
  if (!Number.isSafeInteger(pgid) || pgid <= 0) {
    throw new RangeError("pgid must be a positive safe integer");
  }

  ensureGuardian();
  const previousCount = registrations.get(pgid) ?? 0;
  registrations.set(pgid, previousCount + 1);
  if (previousCount === 0) guardianInput?.write(`+${pgid}\n`);

  let registered = true;
  return () => {
    if (!registered) return;
    registered = false;
    const count = registrations.get(pgid);
    if (count === undefined) return;
    if (count > 1) {
      registrations.set(pgid, count - 1);
      return;
    }
    registrations.delete(pgid);
    guardianInput?.write(`-${pgid}\n`);
  };
}
