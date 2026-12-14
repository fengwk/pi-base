import { writeFileSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

export default function fixture(pi) {
  const scenario = process.env.JOBS_SCENARIO;
  const two = scenario === "two-jobs";
  let calls = 0;
  let hostMode;
  pi.on("session_start", (_event, ctx) => {
    hostMode = ctx.mode;
    if (scenario.startsWith("tui")) ctx.ui.onTerminalInput(data => {
      if (data === "\x1b") writeFileSync(calls === 2 ? "escape" : "active-escape", "");
    });
  });
  pi.on("agent_settled", event => writeFileSync(`${event.aborted ? "aborted" : "settled"}-${calls}`, ""));
  pi.registerProvider("jobs-local", {
    api: "openai-completions", apiKey: "offline", baseUrl: "http://127.0.0.1:1",
    models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const call = ++calls;
      const request = JSON.stringify(context.messages);
      // Forking reloads the fixture. The fork must not launch a second worker.
      const fork = request.includes("forked from another session");
      if (fork) writeFileSync("fork-request", request);
      const start = call === 1 && scenario !== "resume" && !fork;
      writeFileSync(`request-${call}`, request);
      const task = scenario === "tui-task";
      const received = request.includes(task ? "CHILD_REPORT" : "WORKER_FINISHED");
      const mode = scenario === "foreground" ? {} : scenario === "detach" ? { detach: true } : { background: true };
      const last = context.messages.at(-1);
      // The parent's receipt repeats the task; only the child sees the prompt on its own.
      const child = task && last?.role === "user" && (typeof last.content === "string"
        ? last.content === "Check fixture" : last.content.some(block => block.text === "Check fixture"));
      const text = two
        ? request.includes("WORKER_B_FINISHED") ? "ANSWER_B"
          : request.includes("WORKER_A_FINISHED") ? "ANSWER_A"
          : call === 2 ? "JOBS_STARTED" : "FOLLOWUP_ANSWER"
        : child ? "CHILD_REPORT\nsecond\nthird\nLAST_DETAIL"
          : scenario === "resume" ? "REOPENED" : received ? "FINAL_ANSWER" : call === 2 ? "WAITING" : "SUMMARY";
      const message = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: start ? "toolUse" : "stop",
        content: !start ? [{ type: "text", text }] : two
          ? ["a", "b"].map(tag => ({ type: "toolCall", name: "shell", id: `launch-${tag}`,
            arguments: { command: `exec node worker.mjs ${tag}`, background: true } }))
          : [{ type: "toolCall", name: task ? "task" : "shell", id: "launch",
            arguments: task ? { subagent_type: "worker", title: "Verify sample", prompt: "Check fixture" } : { command: "exec node worker.mjs", ...mode } }],
      };
      stream.push({ type: "start", partial: message });
      if ((["active", "detach"].includes(scenario) && call === 2) || (scenario === "tui" && call === 3)) {
        const abort = () => stream.push({ type: "error", reason: "aborted",
          error: { ...message, content: [], stopReason: "aborted", errorMessage: "aborted" } });
        if (options.signal.aborted) abort();
        else options.signal.addEventListener("abort", abort, { once: true });
        writeFileSync("active", "");
        return stream;
      }
      const finite = hostMode === "print" || hostMode === "json";
      if ((scenario === "hold" && call === 2) || (two && finite && (call === 2 || call === 3))) {
        // Mark entry into the finite-mode keepalive, both before and between receipts.
        const signals = ["SIGTERM", "SIGHUP"];
        const before = signals.map(signal => process.listenerCount(signal));
        const timer = setInterval(() => {
          if (signals.every((signal, i) => process.listenerCount(signal) > before[i])) {
            clearInterval(timer);
            writeFileSync(call === 2 ? "holding" : `holding-${call}`, "");
          }
        }, 10).unref();
      }
      stream.push({ type: "done", reason: message.stopReason, message });
      return stream;
    },
  });
}
