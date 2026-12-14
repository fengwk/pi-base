export type BashSurfaceAnalysis =
  | { kind: "supported"; segments: string[] }
  | { kind: "unsupported"; reason: string; segments: string[] };

function isPosixWhitespace(char: string): boolean {
  return char === " " || char === "\t" || char === "\n";
}

function trimPosixWhitespace(value: string): string {
  return value.replace(/^[ \t\n]+|[ \t\n]+$/g, "");
}

function skipLineContinuations(input: string, index: number): number {
  let cursor = index;
  while (input[cursor] === "\\" && input[cursor + 1] === "\n") {
    cursor += 2;
  }
  return cursor;
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function checkDollarSyntax(input: string, index: number, inDoubleQuoteOrHeredoc: boolean): string | undefined {
  const i1 = skipLineContinuations(input, index + 1);
  const c1 = input[i1];
  if (c1 === "(") {
    const i2 = skipLineContinuations(input, i1 + 1);
    return input[i2] === "(" ? "arithmetic_expansion" : "command_substitution";
  }
  if (!inDoubleQuoteOrHeredoc && (c1 === "'" || c1 === '"')) {
    return "special_quoting";
  }
  if (c1 === "{") {
    let cursor = i1 + 1;
    let inner = "";
    while (cursor < input.length) {
      cursor = skipLineContinuations(input, cursor);
      if (cursor >= input.length) break;
      const char = input[cursor]!;
      if (char === "}") {
        return /^[A-Za-z_][A-Za-z0-9_]*$/.test(inner) ? undefined : "parameter_expansion";
      }
      if (char === "`") return "command_substitution";
      if (char === "$") {
        const nested = checkDollarSyntax(input, cursor, true);
        if (nested) return nested;
      }
      inner += char;
      cursor += 1;
    }
    return "parameter_expansion";
  }
  return undefined;
}

function matchTopLevelOperatorEnd(
  input: string,
  index: number,
  nextLogicalIndex: number,
  lastUnquotedRedirectOp: "<" | ">" | undefined,
): number {
  const char = input[index];
  const next = input[nextLogicalIndex];
  if (char === "&" && next === "&") return nextLogicalIndex;
  if (char === "&" && next !== ">" && lastUnquotedRedirectOp === undefined) return index;
  if (char === "|" && lastUnquotedRedirectOp === ">") return -1;
  if (char === "|" && (next === "|" || next === "&")) return nextLogicalIndex;
  if (char === "|") return index;
  if (char === ";") return index;
  if (char === "\n") return index;
  return -1;
}

interface HeredocDelimiter {
  value: string;
  stripLeadingTabs: boolean;
  allowExpansion: boolean;
}

interface PendingHeredoc {
  segmentIndex: number;
  delimiters: HeredocDelimiter[];
}

function parseHeredocDelimiter(token: string): { value: string; allowExpansion: boolean } {
  let value = "";
  let quote: "single" | "double" | undefined;
  let allowExpansion = true;
  for (let i = 0; i < token.length; i++) {
    const char = token[i]!;
    const next = token[i + 1];
    if (char === "\\" && next !== undefined && quote !== "single") {
      allowExpansion = false;
      if (quote === "double" && !["$", "`", '"', "\\", "\n"].includes(next)) {
        value += char;
        continue;
      }
      value += next;
      i += 1;
      continue;
    }
    if (char === "'" && quote !== "double") {
      allowExpansion = false;
      quote = quote === "single" ? undefined : "single";
      continue;
    }
    if (char === '"' && quote !== "single") {
      allowExpansion = false;
      quote = quote === "double" ? undefined : "double";
      continue;
    }
    value += char;
  }
  return { value, allowExpansion };
}

function findUnquotedHeredocOffset(token: string): number {
  let quote: "single" | "double" | undefined;
  for (let i = 0; i < token.length; i++) {
    const char = token[i]!;
    const next = token[i + 1];
    if (quote === "single") {
      if (char === "'") quote = undefined;
      continue;
    }
    if (quote === "double") {
      if (char === "\\" && next !== undefined) {
        i += 1;
        continue;
      }
      if (char === '"') quote = undefined;
      continue;
    }
    if (char === "\\" && next !== undefined) {
      i += 1;
      continue;
    }
    if (char === "'") {
      quote = "single";
      continue;
    }
    if (char === '"') {
      quote = "double";
      continue;
    }
    if (char === "<" && next === "<") {
      if (token[i + 2] === "<") {
        i += 2;
        continue;
      }
      return i;
    }
  }
  return -1;
}

function hasUnquotedRedirectionOrMeta(token: string): boolean {
  let quote: "single" | "double" | undefined;
  for (let i = 0; i < token.length; i++) {
    const char = token[i]!;
    const next = token[i + 1];
    if (quote === "single") {
      if (char === "'") quote = undefined;
      continue;
    }
    if (quote === "double") {
      if (char === "\\" && next !== undefined) {
        i += 1;
        continue;
      }
      if (char === '"') quote = undefined;
      continue;
    }
    if (char === "\\" && next !== undefined) {
      i += 1;
      continue;
    }
    if (char === "'") {
      quote = "single";
      continue;
    }
    if (char === '"') {
      quote = "double";
      continue;
    }
    if (char === "<" || char === ">" || char === "(" || char === ")" || char === "&" || char === "|" || char === ";") {
      return true;
    }
  }
  return false;
}

function extractHeredocDelimiters(commandLine: string): { delimiters: HeredocDelimiter[] } | { reason: string } {
  const tokens = tokenizeBashSurfaceSegment(commandLine);
  const delimiters: HeredocDelimiter[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const offset = findUnquotedHeredocOffset(token);
    if (offset === -1) continue;
    // FD-prefixed (e.g. 0<<EOF, 3<<-EOF) or word-attached (foo<<EOF) heredocs are conservatively unsupported.
    if (offset > 0) return { reason: "unsupported_heredoc" };

    let rawDelimiter: string | undefined;
    let stripLeadingTabs = false;

    if (token === "<<" || token === "<<-") {
      rawDelimiter = tokens[++i];
      stripLeadingTabs = token === "<<-";
    } else if (token.startsWith("<<-")) {
      rawDelimiter = token.slice(3);
      stripLeadingTabs = true;
    } else {
      rawDelimiter = token.slice(2);
    }

    if (rawDelimiter === undefined || rawDelimiter.length === 0 || hasUnquotedRedirectionOrMeta(rawDelimiter)) {
      return { reason: "unsupported_heredoc" };
    }
    const parsed = parseHeredocDelimiter(rawDelimiter);
    if (parsed.value.length === 0) return { reason: "unsupported_heredoc" };
    delimiters.push({ ...parsed, stripLeadingTabs });
  }
  return { delimiters };
}

function findExpandingHeredocUnsupportedReason(body: string): string | undefined {
  for (let i = 0; i < body.length; i++) {
    const char = body[i]!;
    const next = body[i + 1];
    if (char === "\\") {
      if (next === "\n" || (next !== undefined && ["$", "`", "\\"].includes(next))) {
        i += 1;
      }
      continue;
    }
    if (char === "`") return "command_substitution";
    if (char === "$") {
      const reason = checkDollarSyntax(body, i, true);
      if (reason) return reason;
    }
  }
  return undefined;
}

function consumeHeredocBodies(
  input: string,
  newlineIndex: number,
  delimiters: HeredocDelimiter[],
): { text: string; nextIndex: number } | { reason: string } {
  let cursor = newlineIndex + 1;
  let text = "\n";
  for (const delimiter of delimiters) {
    let found = false;
    let body = "";
    while (cursor <= input.length) {
      const lineEnd = input.indexOf("\n", cursor);
      const hasNewline = lineEnd !== -1;
      const end = hasNewline ? lineEnd : input.length;
      const line = input.slice(cursor, end);
      const rawLine = input.slice(cursor, hasNewline ? lineEnd + 1 : end);
      text += rawLine;
      cursor = hasNewline ? lineEnd + 1 : end;

      const comparable = delimiter.stripLeadingTabs ? line.replace(/^\t+/, "") : line;
      if (comparable === delimiter.value) {
        found = true;
        break;
      }
      body += rawLine;
      if (!hasNewline) break;
    }
    if (delimiter.allowExpansion) {
      const reason = findExpandingHeredocUnsupportedReason(body);
      if (reason) return { reason };
    }
    if (!found) return { reason: "unterminated_heredoc" };
  }
  return { text, nextIndex: cursor };
}

/**
 * Split a bash command into static, top-level surface segments.
 *
 * Line continuations, comments, and quotes are handled in a single lexical pass. This intentionally
 * does not expand variables, inspect scripts, or recursively analyze dynamic shell constructs.
 * Command/process/arithmetic substitutions, special quoting, complex parameter expansions,
 * expanding heredocs with dynamic syntax, FD-prefixed or unterminated heredocs, runtime command
 * names, executable-position redirections, compound/grouping syntax (including `((`, `[[`, and
 * unquoted braces), and dynamic wrappers/builtins are marked unsupported.
 */
export function analyzeBashSurfaceCommand(command: string): BashSurfaceAnalysis {
  // POSIX bash/zsh treat CR (`\r`) as an ordinary character rather than a newline, so normalizing
  // `\r\n` or lone `\r` creates line-continuation and heredoc parser differentials. Fail closed.
  if (command.includes("\r")) {
    return { kind: "unsupported", reason: "carriage_return", segments: [] };
  }
  const input = command;
  const segments: string[] = [];
  const segmentHeaders: string[] = [];
  let current = "";
  let quote: "single" | "double" | undefined;
  let parenDepth = 0;
  let inComment = false;
  let atWordStart = true;
  let lastUnquotedRedirectOp: "<" | ">" | undefined;
  const pendingHeredocs: PendingHeredoc[] = [];

  const pushCurrentSegment = (): { reason: string } | undefined => {
    const trimmed = trimPosixWhitespace(current);
    current = "";
    atWordStart = true;
    lastUnquotedRedirectOp = undefined;
    if (trimmed.length === 0) return undefined;

    const extracted = extractHeredocDelimiters(trimmed);
    if ("reason" in extracted) return extracted;
    const segmentIndex = segments.length;
    segments.push(trimmed);
    segmentHeaders.push(trimmed);
    if (extracted.delimiters.length > 0) pendingHeredocs.push({ segmentIndex, delimiters: extracted.delimiters });
    return undefined;
  };

  const consumePendingHeredocs = (newlineIndex: number): { nextIndex: number } | { reason: string } => {
    let currentNewlineIndex = newlineIndex;
    for (const pending of pendingHeredocs) {
      const consumed = consumeHeredocBodies(input, currentNewlineIndex, pending.delimiters);
      if ("reason" in consumed) return consumed;
      segments[pending.segmentIndex] = trimPosixWhitespace(`${segments[pending.segmentIndex]}${consumed.text}`);
      currentNewlineIndex = consumed.nextIndex - 1;
    }
    pendingHeredocs.length = 0;
    return { nextIndex: currentNewlineIndex + 1 };
  };

  for (let i = 0; i < input.length; i++) {
    const char = input[i]!;
    const next = input[i + 1];

    if (inComment) {
      if (char === "\n") {
        inComment = false;
        if (parenDepth > 0) return { kind: "unsupported", reason: "compound_shell_syntax", segments };
        const pushError = pushCurrentSegment();
        if (pushError) return { kind: "unsupported", reason: pushError.reason, segments };
        if (pendingHeredocs.length > 0) {
          const consumed = consumePendingHeredocs(i);
          if ("reason" in consumed) return { kind: "unsupported", reason: consumed.reason, segments };
          i = consumed.nextIndex - 1;
        }
      }
      continue;
    }

    if (quote === "single") {
      current += char;
      if (char === "'") quote = undefined;
      continue;
    }

    if (quote === "double") {
      if (char === "\\" && next === "\n") {
        i += 1;
        continue;
      }
      if (char === "\\" && next !== undefined) {
        current += char + next;
        i += 1;
        continue;
      }
      if (char === "$") {
        const dollarReason = checkDollarSyntax(input, i, true);
        if (dollarReason) return { kind: "unsupported", reason: dollarReason, segments };
      }
      if (char === "`") return { kind: "unsupported", reason: "command_substitution", segments };
      current += char;
      if (char === '"') quote = undefined;
      continue;
    }

    // Unquoted line continuation removes `\` + `\n` before token or operator recognition.
    if (char === "\\" && next === "\n") {
      i += 1;
      continue;
    }

    if (char === "#" && atWordStart) {
      inComment = true;
      continue;
    }

    if (char === "\\" && next !== undefined) {
      current += char + next;
      atWordStart = false;
      lastUnquotedRedirectOp = undefined;
      i += 1;
      continue;
    }

    if (char === "'") {
      quote = "single";
      current += char;
      atWordStart = false;
      lastUnquotedRedirectOp = undefined;
      continue;
    }

    if (char === '"') {
      quote = "double";
      current += char;
      atWordStart = false;
      lastUnquotedRedirectOp = undefined;
      continue;
    }

    if (char === "$") {
      const dollarReason = checkDollarSyntax(input, i, false);
      if (dollarReason) return { kind: "unsupported", reason: dollarReason, segments };
    }
    if (char === "`") return { kind: "unsupported", reason: "command_substitution", segments };

    const nextLogicalIndex = skipLineContinuations(input, i + 1);
    const nextLogical = input[nextLogicalIndex];

    if ((char === "<" || char === ">") && nextLogical === "(") {
      return { kind: "unsupported", reason: "process_substitution", segments };
    }

    if (char === "(" && nextLogical === "(") {
      return { kind: "unsupported", reason: "compound_shell_syntax", segments };
    }

    if (char === "(") {
      parenDepth++;
      current += char;
      atWordStart = false;
      lastUnquotedRedirectOp = undefined;
      continue;
    }

    if (char === ")") {
      if (parenDepth === 0) return { kind: "unsupported", reason: "unmatched_closing_paren", segments };
      parenDepth--;
      current += char;
      atWordStart = false;
      lastUnquotedRedirectOp = undefined;
      continue;
    }

    const operatorEnd = matchTopLevelOperatorEnd(input, i, nextLogicalIndex, lastUnquotedRedirectOp);
    if (operatorEnd >= i) {
      if (parenDepth > 0) return { kind: "unsupported", reason: "compound_shell_syntax", segments };
      const pushError = pushCurrentSegment();
      if (pushError) return { kind: "unsupported", reason: pushError.reason, segments };
      if (char === "\n" && pendingHeredocs.length > 0) {
        const consumed = consumePendingHeredocs(i);
        if ("reason" in consumed) return { kind: "unsupported", reason: consumed.reason, segments };
        i = consumed.nextIndex - 1;
        continue;
      }
      i = operatorEnd;
      continue;
    }

    current += char;
    if (char === "<" || char === ">") {
      lastUnquotedRedirectOp = char;
      atWordStart = false;
    } else if (isPosixWhitespace(char)) {
      atWordStart = true;
      lastUnquotedRedirectOp = undefined;
    } else if (/\s/.test(char)) {
      // Non-POSIX whitespace (\v, \f, \u00a0, etc.) is ordinary word text in bash/zsh; fail closed
      // so it can never split words or initiate comments differently from the real shell.
      return { kind: "unsupported", reason: "non_posix_whitespace", segments };
    } else {
      atWordStart = false;
      lastUnquotedRedirectOp = undefined;
    }
  }

  if (quote) return { kind: "unsupported", reason: `unclosed_${quote}_quote`, segments };
  if (parenDepth > 0) return { kind: "unsupported", reason: "unclosed_paren", segments };

  const pushError = pushCurrentSegment();
  if (pushError) return { kind: "unsupported", reason: pushError.reason, segments };
  if (pendingHeredocs.length > 0) return { kind: "unsupported", reason: "unterminated_heredoc", segments };

  for (const header of segmentHeaders) {
    const reason = unsupportedSurfaceReason(header);
    if (reason) return { kind: "unsupported", reason, segments };
  }
  return { kind: "supported", segments };
}

export function tokenizeBashSurfaceSegment(segment: string): string[] {
  const input = segment;
  const tokens: string[] = [];
  let current = "";
  let quote: "single" | "double" | "backtick" | undefined;
  let parenDepth = 0;
  let braceDepth = 0;
  let doubleBracketDepth = 0;
  let inComment = false;

  const pushToken = () => {
    if (current.length > 0) {
      tokens.push(current);
      current = "";
    }
  };

  for (let i = 0; i < input.length; i++) {
    const char = input[i]!;
    const next = input[i + 1];

    if (inComment) {
      if (char === "\n") inComment = false;
      continue;
    }

    if (quote === "single") {
      current += char;
      if (char === "'") quote = undefined;
      continue;
    }

    if (quote === "double") {
      if (char === "\\" && next === "\n") {
        i += 1;
        continue;
      }
      current += char;
      if (char === "\\" && next !== undefined) {
        current += next;
        i += 1;
        continue;
      }
      if (char === '"') quote = undefined;
      continue;
    }

    if (quote === "backtick") {
      current += char;
      if (char === "\\" && next !== undefined) {
        current += next;
        i += 1;
        continue;
      }
      if (char === "`") quote = undefined;
      continue;
    }

    if (char === "\\" && next === "\n") {
      i += 1;
      continue;
    }

    if (char === "#" && current.length === 0) {
      inComment = true;
      continue;
    }

    if (char === "\\" && next !== undefined) {
      current += char + next;
      i += 1;
      continue;
    }

    if (char === "'") {
      quote = "single";
      current += char;
      continue;
    }

    if (char === '"') {
      quote = "double";
      current += char;
      continue;
    }

    if (char === "`") {
      quote = "backtick";
      current += char;
      continue;
    }

    if (char === "[" && next === "[") {
      doubleBracketDepth++;
      current += "[[";
      i += 1;
      continue;
    }

    if (doubleBracketDepth > 0 && char === "]" && next === "]") {
      doubleBracketDepth--;
      current += "]]";
      i += 1;
      continue;
    }

    if (char === "(") {
      parenDepth++;
      current += char;
      continue;
    }

    if (char === ")" && parenDepth > 0) {
      parenDepth--;
      current += char;
      continue;
    }

    if (char === "{") {
      braceDepth++;
      current += char;
      continue;
    }

    if (char === "}" && braceDepth > 0) {
      braceDepth--;
      current += char;
      continue;
    }

    if (isPosixWhitespace(char) && parenDepth === 0 && braceDepth === 0 && doubleBracketDepth === 0) {
      pushToken();
      continue;
    }

    current += char;
  }

  pushToken();
  return tokens;
}

function isAssignmentToken(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*(?:\+)?=/.test(token);
}

const DYNAMIC_SHELL_WRAPPERS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ksh93", "mksh", "fish"]);
const COMMAND_LAUNCHERS = new Set([
  "-",
  "alias",
  "builtin",
  "command",
  "declare",
  "env",
  "exec",
  "fc",
  "let",
  "local",
  "nocorrect",
  "noglob",
  "nohup",
  "readonly",
  "shopt",
  "trap",
  "typeset",
]);
const COMPOUND_SHELL_KEYWORDS = new Set([
  "!",
  "always",
  "case",
  "coproc",
  "do",
  "done",
  "elif",
  "else",
  "esac",
  "fi",
  "for",
  "foreach",
  "function",
  "if",
  "repeat",
  "select",
  "then",
  "time",
  "until",
  "while",
]);

interface ExecutableTokenSurface {
  value: string;
  name: string;
  hasExpansion: boolean;
  hasRedirection: boolean;
}

function analyzeExecutableToken(token: string): ExecutableTokenSurface {
  let value = "";
  let quote: "single" | "double" | undefined;
  let hasExpansion = false;
  let hasRedirection = false;
  for (let i = 0; i < token.length; i++) {
    const char = token[i]!;
    const next = token[i + 1];
    if (quote === "single") {
      if (char === "'") quote = undefined;
      else value += char;
      continue;
    }
    if (quote === "double") {
      if (char === "\\" && next !== undefined) {
        if (["$", "`", '"', "\\", "\n"].includes(next)) {
          value += next;
          i += 1;
        } else {
          value += char;
        }
        continue;
      }
      if (char === '"') {
        quote = undefined;
        continue;
      }
      if (char === "$") hasExpansion = true;
      value += char;
      continue;
    }
    if (char === "\\" && next !== undefined) {
      value += next;
      i += 1;
      continue;
    }
    if (char === "'") {
      quote = "single";
      continue;
    }
    if (char === '"') {
      quote = "double";
      continue;
    }
    if (char === "$") hasExpansion = true;
    if (char === "<" || char === ">") hasRedirection = true;
    value += char;
  }
  return {
    value,
    name: value.split(/[\\/]/).pop() ?? value,
    hasExpansion,
    hasRedirection,
  };
}

function hasUnsupportedTokenSyntax(token: string): boolean {
  let quote: "single" | "double" | undefined;
  for (let i = 0; i < token.length; i++) {
    const char = token[i]!;
    const next = token[i + 1];
    if (quote === "single") {
      if (char === "'") quote = undefined;
      continue;
    }
    if (quote === "double") {
      if (char === "\\" && next !== undefined) {
        i += 1;
        continue;
      }
      if (char === '"') quote = undefined;
      continue;
    }
    if (char === "\\" && next !== undefined) {
      i += 1;
      continue;
    }
    if (char === "'") {
      quote = "single";
      continue;
    }
    if (char === '"') {
      quote = "double";
      continue;
    }
    if (char === "{" || char === "}") return true;
    if (char === "[" && next === "[") return true;
    // Unquoted parentheses can trigger subshells, extglobs, or zsh BARE_GLOB_QUAL `(e:...:)`.
    if (char === "(" || char === ")") return true;
  }
  return false;
}

function hasPrintfAssignOption(tokens: string[], commandIndex: number): boolean {
  for (let i = commandIndex + 1; i < tokens.length; i++) {
    const arg = analyzeExecutableToken(tokens[i]!).value;
    if (arg === "--") break;
    if (!arg.startsWith("-") || arg === "-") break;
    if (arg.startsWith("-v")) return true;
  }
  return false;
}

function isCompoundShellSyntax(tokens: string[], commandIndex: number, executable: string): boolean {
  const token = tokens[commandIndex]!;
  if (COMPOUND_SHELL_KEYWORDS.has(executable)) return true;
  if (token.startsWith("(") || token.startsWith("{") || token.startsWith("[[")) return true;
  if (/^[A-Za-z_][A-Za-z0-9_]*\s*\(\)/.test(token)) return true;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(token) && tokens[commandIndex + 1]?.startsWith("()") === true;
}

function unsupportedSurfaceReason(segment: string): string | undefined {
  const tokens = tokenizeBashSurfaceSegment(segment);
  const index = tokens.findIndex((token) => !isAssignmentToken(token));
  const assignmentEnd = index < 0 ? tokens.length : index;
  for (let i = 0; i < assignmentEnd; i++) {
    if (hasUnsupportedTokenSyntax(tokens[i]!)) return "compound_shell_syntax";
  }
  if (index < 0) return undefined;

  const executableToken = tokens[index]!;
  if (/^[A-Za-z_][A-Za-z0-9_]*\[.*\]\+?=/s.test(executableToken)) return "compound_shell_syntax";
  const executable = analyzeExecutableToken(executableToken);
  if (executable.hasRedirection) return "command_redirection";
  if (isCompoundShellSyntax(tokens, index, executable.name)) return "compound_shell_syntax";
  if (executable.hasExpansion) return "dynamic_command_name";
  if (COMMAND_LAUNCHERS.has(executable.name)) return "dynamic_shell_wrapper";
  if (executable.name === "eval" || executable.name === "source" || executable.name === ".") return "dynamic_shell_wrapper";
  if (DYNAMIC_SHELL_WRAPPERS.has(executable.name)) return "dynamic_shell_wrapper";
  if (executable.name === "printf" && hasPrintfAssignOption(tokens, index)) return "dynamic_shell_wrapper";

  for (let i = index; i < tokens.length; i++) {
    if (hasUnsupportedTokenSyntax(tokens[i]!)) return "compound_shell_syntax";
  }
  return undefined;
}

function addPrefixCandidates(candidates: string[], tokens: string[]): void {
  for (let length = 1; length <= tokens.length; length++) {
    const prefix = tokens.slice(0, length).join(" ");
    candidates.push(prefix);
    candidates.push(`${prefix} *`);
  }
}

/**
 * Builds restrictive compatibility candidates (stripped prefixes, basenames, and argument prefixes)
 * for matching `deny` and `ask` rules. Callers must NOT use these reduced candidates to grant `allow`.
 */
export function buildBashSurfaceCandidates(segment: string): string[] {
  const trimmed = trimPosixWhitespace(segment);
  if (!trimmed) return [];

  const tokens = tokenizeBashSurfaceSegment(trimmed);
  const candidates = [trimmed];
  addPrefixCandidates(candidates, tokens);

  const commandStart = tokens.findIndex((token) => !isAssignmentToken(token));
  if (commandStart > 0) {
    addPrefixCandidates(candidates, tokens.slice(commandStart));
  }
  if (commandStart >= 0) {
    const commandTokens = tokens.slice(commandStart);
    const executable = analyzeExecutableToken(commandTokens[0]!).name;
    if (executable && executable !== commandTokens[0]) {
      addPrefixCandidates(candidates, [executable, ...commandTokens.slice(1)]);
    }
  }

  return uniqueStrings(candidates);
}
