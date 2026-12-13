<p align="center">
  🌐 <a href="grep.md">English</a> · <a href="grep.zh-CN.md">简体中文</a>
</p>

# `grep`

[← Tool index](README.md) · [Shared architecture](../architecture.md)

## Purpose

Searches file contents with ripgrep, supporting plain, literal, case-insensitive, and multiline matching.

## Entry point

- Registration: [`src/grep-register.ts`](../../src/grep-register.ts)
- Execution: [`src/grep-core.ts`](../../src/grep-core.ts)
- Schema: [`src/schemas/grep.ts`](../../src/schemas/grep.ts)
- Prompt: [`prompts/grep.md`](../../prompts/grep.md)

## Parameters

| Parameter | Required | Default | Description |
|-----------|----------|---------|-------------|
| `pattern` | yes | — | Regex or literal text |
| `path` | yes | — | File or directory |
| `workdir` | no | session cwd | Base for resolving relative paths |
| `include` | no | — | File glob |
| `ignore_case` | no | `false` | Ignore case |
| `literal` | no | `false` | Fixed-string search |
| `multiline` | no | `false` | Allow matches across lines |
| `limit` | no | `100` | Maximum number of match events |
| `timeout_seconds` | no | `15` | Search timeout |

## Execution chain

```text
Validate pattern/path
  -> Resolve workdir/path
  -> stat target
  -> ensureTool("rg")
  -> Directory search: start the encoding-candidate pre-pass, then the main search (concurrent)
  -> Parse match events
  -> Decode candidate files; re-search candidates whose decoded text can differ
  -> Format paths/line numbers
  -> Handle limit, long lines, timeout, and the not-searched notice
```

## ripgrep arguments

Plain mode always uses:

```text
--no-config
--json
--line-number
--color=never
--hidden
```

Both plain and multiline searches ignore ripgrep configuration (`RIPGREP_CONFIG_PATH`), so ambient options cannot change the tool's regex, literal, case, or glob behavior. Use the `shell` tool for searches that intentionally rely on a custom ripgrep configuration.

Additional flags per parameter:

- `--ignore-case`
- `--fixed-strings`
- `--glob`
- `--multiline`

When the system has no `rg`, the internal tool manager tries to download the official GitHub Release. `PI_OFFLINE=1`, `true`, or `yes` disables the download.

`include` globs are relative to the search path. Directory searches run ripgrep inside the search root (so globs follow the caller's path and symlinked directories resolve through the link), and a leading `./` in the glob is ignored because ripgrep never matches one. A pattern without `/` matches file names at any depth; a leading `!` excludes matches. An include only narrows a directory search: it does not override ignore rules. `.gitignore` also applies in exported directories without Git metadata. Inside a Git repository, `.gitignore` files above its root do not apply. For path globs, grep selects files before either content scan opens them.

## Target prechecks

- Directories can be searched directly; binary filtering inside them is left to ripgrep.
- A single file must be regular text readable by the shared decoder. The search runs on its decoded text, including U+FFFD (�) for invalid byte sequences; binary files and files with an unsupported declared encoding return an error with the `read` wording instead of a silent skip.

## Result format

Plain matches:

```text
src/example.ts:42: matching line
```

Directory searches use paths relative to the search root; single-file searches use the basename.

ripgrep JSON's base64 `path.bytes` field preserves raw absolute path bytes both as file identity (so non-UTF-8 file names still match pre-pass entries) and for re-reading files back; only the displayed path copy is decoded as UTF-8.

### Text encoding

The main search runs ripgrep over the raw files and leaves UTF-8 and UTF-16 byte order mark handling to ripgrep; forcing `--encoding utf-8` on every file would slow the common scan noticeably. Results must still agree with `read`, so a directory search starts a concurrent encoding-candidate pre-pass before the main search over the same ignore and include filters. It selects files with UTF-32 BOMs, encoding declarations, U+FFFD (including invalid UTF-8), or lone CR line endings. The two content scans run in parallel.

Each candidate file is decoded with [`src/text-codec.ts`](../../src/text-codec.ts). Valid UTF-8 keeps ripgrep's raw results unless an encoding declaration selects another encoding or the text contains a lone CR. Undeclared invalid UTF-8 is searched again in argument-bounded batches with `rg --encoding utf-8 --json --max-count … -- <pattern> <paths>`: that encoding decodes invalid byte sequences exactly like `read` (U+FFFD) while keeping one process per batch instead of one process per file. A single file of the same kind uses that same file search, so CRLF handling matches the directory search and the way valid UTF-8 is already searched. A file with a non-UTF-8 byte order mark or a declaration that selects another encoding is searched again by ripgrep reading its normalized replacement-decoded text from stdin. Both re-searches use the same regex engine as the main search, so searching for U+FFFD (�) matches the same text `read` displays. A candidate the codec cannot use is skipped, and its matches are dropped. Two candidates keep the per-file stdin search: a file name that is not valid UTF-8, because it cannot be passed as a ripgrep argument, and text that contains a lone CR. In the latter case, both single-file and directory searches normalize line endings before matching, so line numbers, line anchors, and multiline matches use the same boundaries as `read`. The direct file search preserves original LF and CRLF, while the stdin path converts CR and CRLF to LF without changing the pattern. An explicit `\r` therefore does not match a normalized newline. Use raw ripgrep to inspect the original line endings. When a batch exits 2 because one listed file disappeared or became unreadable, that batch is searched again per file: the unreadable file joins the not-searched notice and the other files keep their matches.

A final `Not searched` notice names candidate files that could not be searched, for example because of an unsupported declared encoding or a read failure. It lists at most ten absolute paths and a remaining count, appears with or without matches, and is absent when every candidate was searched. The notice means the search is incomplete: those file contents were not checked.

Line excerpts use ripgrep's UTF-8 byte offsets on the reported text. If an event lacks line text, plain mode re-reads the file using its raw path bytes and decodes it once with the shared codec.

A line longer than the display budget is shown as an excerpt centered on the first ripgrep submatch of that line: the submatch's UTF-8 byte offsets are mapped back onto the reported text, so a match far into a long line stays visible with context on both sides. Excerpts hold at most 500 code points and mark trimmed content with `…`; they are cut on code-point boundaries, so multi-byte characters and surrogate pairs are never split. Multiline events excerpt each displayed line against the part of the match that covers it. If an event carries no submatch offsets, the line-start prefix fallback applies.

## Limit and truncation

- A single displayed line is at most 500 code points, plus an `…` marker where content was cut.
- `limit` counts final match events, after dropping unsearchable files and replacing raw matches with decoded ones where needed. If an early stop counted raw matches that decoding removes, grep checks later files until it can determine whether there are more results. The notice and `details.matchLimitReached` appear only if there is at least one more valid event than the limit allows.
- In multiline mode, `limit` counts match events; one event may display multiple lines.
- Long-line truncation sets `details.linesTruncated`.

These semantic truncations are marked via metadata so the [public result handling chain](../architecture.md#tool_result) can recognize them.

## Timeout and termination

`timeout_seconds` uses a separate AbortSignal. The dedicated timeout signal returns `Search timed out`; a parent abort returns the abort.

The child process tree is terminated via [`src/process-termination.ts`](../../src/process-termination.ts).

## Error

- ripgrep exit code `0`: there are matches.
- Exit code `1`: no matches, returns `No matches found`.
- Other exit codes: returns the stderr error.
- Non-regular files, binary files, single files with unsupported declared encodings, invalid regexes, and download failures all return `isError: true`.

## Related tests

- [`tests/grep-native.test.ts`](../../tests/grep-native.test.ts)
- [`tests/grep-excerpts.test.ts`](../../tests/grep-excerpts.test.ts)
- [`tests/grep-multiline-behavior.test.ts`](../../tests/grep-multiline-behavior.test.ts)
- [`tests/grep-multiline-errors.test.ts`](../../tests/grep-multiline-errors.test.ts)
- [`tests/search-tools.test.ts`](../../tests/search-tools.test.ts)
- [`tests/regressions.test.ts`](../../tests/regressions.test.ts)
- [`tests/timeout.test.ts`](../../tests/timeout.test.ts)
