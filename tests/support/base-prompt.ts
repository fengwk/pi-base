import { readFileSync } from "node:fs";

const BASE_PROMPT_URL = new URL("../../prompts/base.md", import.meta.url);

export function currentBasePrompt(): string {
  try {
    return readFileSync(BASE_PROMPT_URL, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

export function withBasePrompt(preamble: string): string {
  const base = currentBasePrompt();
  return base ? `${preamble}\n\n${base}` : preamble;
}
