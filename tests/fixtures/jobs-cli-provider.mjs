import { writeFileSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

export default function fixture(pi) {
  const scenario = process.env.JOBS_SCENARIO;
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
      if (scenario === "wait-two") {
        let message;
        if (call === 1) {
          message = {
            role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "toolUse",
            content: [
              { type: "toolCall", name: "shell", id: "launch-a", arguments: { command: "exec node worker.mjs a", background: true } },
              { type: "toolCall", name: "shell", id: "launch-b", arguments: { command: "exec node worker.mjs b", background: true } },
            ],
          };
        } else if (call === 2) {
          const ids = [...request.matchAll(/jb_[a-zA-Z0-9_-]+/g)].map(m => m[0]);
          const uniqueIds = [...new Set(ids)];
          const targetId = uniqueIds[1];
          // The finite hold is the only host that installs these listeners; the marker proves it.
          if (hostMode === "print" || hostMode === "json") {
            const signals = ["SIGTERM", "SIGHUP"];
            const before = signals.map(signal => process.listenerCount(signal));
            const timer = setInterval(() => {
              if (signals.every((signal, i) => process.listenerCount(signal) > before[i])) {
                clearInterval(timer);
                writeFileSync("holding-wait", "");
              }
            }, 10).unref();
          }
          message = {
            role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "toolUse",
            content: [
              { type: "toolCall", name: "job_wait", id: "wait-b", arguments: { ids: [targetId] } },
            ],
          };
        } else {
          const sawBoth = request.includes("WORKER_A_FINISHED") && request.includes("WORKER_B_FINISHED");
          message = {
            role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            content: [{ type: "text", text: sawBoth ? "FINAL_WAIT_ANSWER" : "MISSING_RESULTS" }],
          };
        }
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: message.stopReason, message });
        return stream;
      }
      const task = scenario === "tui-task";
      const received = request.includes(task ? "CHILD_REPORT" : "WORKER_FINISHED");
      const mode = scenario === "foreground" ? {} : scenario === "detach" ? { detach: true } : { background: true };
      const last = context.messages.at(-1);
      // The parent's receipt repeats the task; only the child sees the prompt on its own.
      const child = task && last?.role === "user" && (typeof last.content === "string"
        ? last.content === "Check fixture" : last.content.some(block => block.text === "Check fixture"));
      const text = child ? "CHILD_REPORT\nsecond\nthird\nLAST_DETAIL"
        : scenario === "resume" ? "REOPENED" : received ? "FINAL_ANSWER" : call === 2 ? "WAITING" : "SUMMARY";
      const message = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: start ? "toolUse" : "stop",
        content: start ? [{ type: "toolCall", name: task ? "task" : "shell", id: "launch",
          arguments: task ? { subagent_type: "worker", title: "Verify sample", prompt: "Check fixture" } : { command: "exec node worker.mjs", ...mode } }] : [{ type: "text", text }],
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
      if (scenario === "hold" && call === 2) {
        // Signal only after the finite-mode settlement barrier has installed both listeners.
        const signals = ["SIGTERM", "SIGHUP"];
        const before = signals.map(signal => process.listenerCount(signal));
        const timer = setInterval(() => {
          if (signals.every((signal, i) => process.listenerCount(signal) > before[i])) {
            clearInterval(timer);
            writeFileSync("holding", "");
          }
        }, 10).unref();
      }
      stream.push({ type: "done", reason: message.stopReason, message });
      return stream;
    },
  });
}
