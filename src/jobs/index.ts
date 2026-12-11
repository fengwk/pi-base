import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stopJobsOnSignal } from "./control.js";
import { registerJobDelivery } from "./delivery.js";
import { registerJobLifecycle, registerJobShutdown } from "./lifecycle.js";
import { registerJobReminders } from "./reminders.js";

export function registerJobSupport(pi: ExtensionAPI): void {
  registerJobShutdown(pi); // Write receipts before delivery detaches on shutdown.
  registerJobDelivery(pi, stopJobsOnSignal); // Flush pending input without waking an aborted run.
  registerJobLifecycle(pi);
  registerJobReminders(pi);
}
