import { writeFileSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

export default function fixture(pi) {
  const scenario = process.env.JOBS_SCENARIO;
  let calls = 0;
  if (scenario === "tui") pi.on("session_start", (_event, ctx) => {
    ctx.ui.onTerminalInput(data => {
      if (data === "\x1b") writeFileSync(calls === 2 ? "escape" : "active-escape", "");
    });
  });
  pi.on("agent_settled", () => writeFileSync("settled", ""));
  pi.registerProvider("jobs-local", {
    api: "openai-completions", apiKey: "offline", baseUrl: "http://127.0.0.1:1",
    models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const call = ++calls;
      const start = call === 1 && scenario !== "resume";
      const received = JSON.stringify(context.messages).includes("WORKER_FINISHED");
      const text = scenario === "resume" ? "REOPENED" : received ? "FINAL_ANSWER" : call === 2 ? "WAITING" : "SUMMARY";
      const message = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: start ? "toolUse" : "stop",
        content: start ? [{ type: "toolCall", name: "shell", id: "launch",
          arguments: { command: "exec node worker.mjs", background: true } }] : [{ type: "text", text }],
      };
      stream.push({ type: "start", partial: message });
      if ((scenario === "active" && call === 2) || (scenario === "tui" && call === 3)) {
        const abort = () => stream.push({ type: "error", reason: "aborted",
          error: { ...message, content: [], stopReason: "aborted", errorMessage: "aborted" } });
        if (options.signal.aborted) abort();
        else options.signal.addEventListener("abort", abort, { once: true });
        writeFileSync("active", JSON.stringify(context.messages.at(-1)));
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
