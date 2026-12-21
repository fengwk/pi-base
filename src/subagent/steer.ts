import { wakeSession } from "../jobs/delivery.js";
import { JOB_STEER_MESSAGE, shortJobLabel, type TaskAction } from "../jobs/records.js";
import { jobRegistry, type SubagentJob, type SubagentProgress } from "../jobs/registry.js";

export type Rejection = "interrupted" | "failed" | "cancelled" | "stopped";
type Reply = { delivered: true; action: TaskAction } | { delivered: false; reason: Rejection; error?: string };
export type Append = (type: string, content: string, details?: unknown) => string;

interface Steer {
  sequence: number;
  prompt: string;
  agentType?: string;
  summary?: string;
  maxTurns?: number;
  signal?: AbortSignal;
  authorize?: (source: string) => void;
  finish(reply: Reply): void;
}

const queues = new Map<string, SteerQueue>();
export function getSteerQueue(jobId: string): SteerQueue | undefined { return queues.get(jobId); }

export class SteerQueue {
  private readonly pending: Steer[] = [];
  private sequence = 0;
  readonly delivered: string[] = [];

  constructor(private readonly job: SubagentJob, private readonly restartBudget: (limit?: number) => void) {
    queues.set(job.id, this);
  }

  enqueue(prompt: string, agentType: string | undefined, maxTurns?: number, signal?: AbortSignal,
    authorize?: Steer["authorize"], title?: string): Promise<Reply> {
    const summary = title ? shortJobLabel(title) || undefined : undefined;
    return new Promise(resolve => {
      const withdraw = () => steer.finish({ delivered: false, reason: "interrupted" });
      const steer: Steer = { prompt, agentType, summary, maxTurns, signal, authorize, sequence: ++this.sequence,
        finish: reply => {
          const index = this.pending.indexOf(steer);
          if (index >= 0) this.pending.splice(index, 1);
          signal?.removeEventListener("abort", withdraw);
          resolve(reply);
        },
      };
      if (signal?.aborted) return withdraw();
      if (queues.get(this.job.id) !== this || this.job.state !== "running") return steer.finish({ delivered: false, reason: "cancelled" });
      this.pending.push(steer);
      signal?.addEventListener("abort", withdraw, { once: true });
      wakeSession(this.job.sessionId);
      jobRegistry.changed();
    });
  }

  peek(): Steer | undefined { return this.pending[0]; }

  next(): Steer | undefined {
    while (this.job.state === "running") {
      const head = this.peek();
      if (!head) break;
      try { head.authorize?.(this.job.agentType); }
      catch (error) {
        head.finish({ delivered: false, reason: "failed", error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      if (head.signal?.aborted) {
        head.finish({ delivered: false, reason: "interrupted" });
        continue;
      }
      if (this.peek() === head && this.job.state === "running") return head;
    }
  }

  /** No yield between checking the head and appending. A following role change needs its own Run. */
  commit(append: Append, role: string, expected?: Steer): boolean {
    const { id: jobId, sessionId } = this.job;
    let committed = false;
    for (;;) {
      const head = this.next();
      if (!head || (!committed && expected && head !== expected) || (head.agentType ?? this.job.agentType) !== role) return committed;
      const previousType = this.job.agentType === role ? undefined : this.job.agentType;
      const content = `Additional input:\n\n${head.prompt}`;
      if (!append(JOB_STEER_MESSAGE, content, { jobId, sequence: head.sequence })) throw Error("Could not persist steer.");
      committed = true;
      this.delivered.push(head.prompt);
      this.restartBudget(head.maxTurns);
      const summary = head.summary;
      const patch: SubagentProgress = {};
      if (previousType) patch.agentType = role;
      if (summary && summary !== this.job.summary) patch.summary = summary;
      head.finish({
        delivered: true,
        action: { action: "steer", jobId, sessionId, agentType: role, previousType, ...(summary ? { summary } : {}) },
      });
      if (patch.agentType !== undefined || patch.summary !== undefined) jobRegistry.updateSubagent(jobId, patch);
    }
  }

  close(reason: Rejection, error?: string): void {
    queues.delete(this.job.id);
    for (const steer of this.pending.splice(0)) steer.finish({ delivered: false, reason, error });
  }
}
