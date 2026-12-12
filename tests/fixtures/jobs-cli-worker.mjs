import { existsSync, writeFileSync } from "node:fs";

writeFileSync("worker.pid", String(process.pid));
const gate = setInterval(() => {
  if (!existsSync("release")) return;
  clearInterval(gate);
  console.log("WORKER_FINISHED");
}, 20);
setTimeout(() => process.exit(2), 45000).unref();
