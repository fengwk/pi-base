import { existsSync, writeFileSync } from "node:fs";

const tag = process.argv[2] ?? "";
const pidFile = tag ? `worker-${tag}.pid` : "worker.pid";
const releaseFile = tag ? `release-${tag}` : "release";
const outputLine = tag ? `WORKER_${tag.toUpperCase()}_FINISHED` : "WORKER_FINISHED";

writeFileSync(pidFile, String(process.pid));
const gate = setInterval(() => {
  if (!existsSync(releaseFile)) return;
  clearInterval(gate);
  console.log(outputLine);
}, 20);
setTimeout(() => process.exit(2), 45000).unref();
