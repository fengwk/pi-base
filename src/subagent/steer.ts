import { addHoldVeto, addInputSource, wakeSession } from "../jobs/delivery.js";
import { JOB_STEER_MESSAGE } from "../jobs/records.js";
import type { StopReason, SubagentJob } from "../jobs/registry.js";

export const INTERRUPTED_STEER = "Your turn was interrupted before the steer was delivered, and the subagent was stopped with it.";
export const STEER_FAILED = "Not delivered: the subagent failed before receiving this prompt, and its <subagent_result> reports the error. Resume it with task if you still need it.";
export const STEER_CANCELLED = "Not delivered: the subagent's job was cancelled before it received this prompt. Resume it with task if you still need it.";
const STEER_STOPPED = "Not delivered: the user stopped the subagent before it received this prompt. Resume it with task if you still need it.";

interface Steer {
  prompt: string;
  agentType?: string;
  maxTurns: number;
  handOff: () => void;
  finish: (text: string, delivered?: boolean) => void;
}

export function steerText(prompt: string): string {
  return `New input from the delegating agent for your current task:\n\n${prompt}`;
}

const queues = new Map<string, SteerQueue>();
export function getSteerQueue(jobId: string): SteerQueue | undefined { return queues.get(jobId); }

export class SteerQueue {
  private readonly pending: Steer[] = [];
  private readonly handedOff = new Map<number, Steer>();
  private sequence = 0;
  private readonly removeSource: () => void;
  private readonly removeVeto: () => void;
  private closed?: string;
  readonly delivered: string[] = [];

  constructor(
    private readonly job: SubagentJob,
    private readonly restartBudget: (maxTurns: number) => void,
    canDeliver: () => boolean,
  ) {
    queues.set(job.id, this);
    this.removeVeto = addHoldVeto((id) => id === job.sessionId && this.switchPending());
    this.removeSource = addInputSource((id) => {
      if (id !== job.sessionId || job.state !== "running" || this.closed || this.switchPending() || !canDeliver()) return [];
      const switchIndex = this.pending.findIndex((input) => input.agentType && input.agentType !== job.agentType);
      return this.pending.splice(0, switchIndex < 0 ? this.pending.length : switchIndex).map((steer) => {
        // The delivery API takes ownership here; the persisted entry acknowledges the write.
        steer.handOff();
        const sequence = ++this.sequence;
        this.handedOff.set(sequence, steer);
        return { type: "custom_message", customType: JOB_STEER_MESSAGE, content: steerText(steer.prompt), display: true,
          details: { jobId: job.id, sequence } };
      });
    });
  }

  enqueue(prompt: string, agentType: string | undefined, maxTurns: number, signal?: AbortSignal): Promise<{ text: string; delivered: boolean }> {
    return new Promise((resolve) => {
      const withdraw = () => {
        // A stop marks the job before recursively stopping its children. Let its control
        // report the actual stop reason rather than treating a later abort as a withdrawal.
        if (this.job.state !== "stopping") steer.finish(INTERRUPTED_STEER);
      };
      const handOff = () => signal?.removeEventListener("abort", withdraw);
      const steer: Steer = { prompt, agentType, maxTurns, handOff, finish: (text, delivered = false) => {
        const index = this.pending.indexOf(steer);
        if (index >= 0) this.pending.splice(index, 1);
        handOff();
        resolve({ text, delivered });
      } };
      if (this.closed || this.job.state !== "running") return steer.finish(this.closed ?? STEER_CANCELLED);
      if (signal?.aborted) return withdraw();
      this.pending.push(steer);
      signal?.addEventListener("abort", withdraw, { once: true });
      wakeSession(this.job.sessionId);
    });
  }

  peek(): Steer | undefined { return this.pending[0]; }
  switchPending = (): boolean => {
    const type = this.peek()?.agentType;
    return !!type && type !== this.job.agentType;
  };

  acknowledge(details: unknown): void {
    if (!details || typeof details !== "object" || !("jobId" in details) || details.jobId !== this.job.id
      || !("sequence" in details) || typeof details.sequence !== "number") return;
    const steer = this.handedOff.get(details.sequence);
    if (!steer) return;
    this.handedOff.delete(details.sequence);
    this.accept(steer);
  }

  accept(steer: Steer, switchedTo?: string): void {
    this.delivered.push(steer.prompt);
    this.restartBudget(steer.maxTurns);
    steer.finish(
      `Steered job ${this.job.id}: the running subagent has received this prompt and continues its current work with it${switchedTo ? `, now as ${switchedTo}` : ""}.\n` +
      "It still reports once, in a <subagent_result> that lists its original task and every steer. Do not wait for it or poll it.",
      true,
    );
  }

  close(text: string): void {
    this.closed ??= text;
    for (const steer of this.pending.splice(0)) steer.finish(this.closed);
    for (const steer of this.handedOff.values()) steer.finish(this.closed);
    this.handedOff.clear();
    queues.delete(this.job.id);
    this.removeSource();
    this.removeVeto();
  }

  stop(reason: StopReason): void { this.close(reason === "user" ? STEER_STOPPED : STEER_CANCELLED); }
}
