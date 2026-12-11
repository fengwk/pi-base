import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stopJobsOnSignal } from "./control.js";
import { registerJobDelivery } from "./delivery.js";

export function registerJobSupport(pi: ExtensionAPI): void {
  registerJobDelivery(pi, stopJobsOnSignal);
}
