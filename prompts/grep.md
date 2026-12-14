Search file contents and return matching lines.

- Use an explicit, focused `path`, not `/`, `~`, or `$HOME`. The search respects `.gitignore`.
- Patterns are regular expressions unless `literal: true`. For matches across lines, use `multiline: true` with a newline or the regex escape `\n` (written `\\n` in JSON).
- Searches use the same decoded text as `read`, including U+FFFD (�) for invalid byte sequences. A binary file passed directly is an error; files in the final `Not searched` notice were not checked.
- Matches locate candidates; use `read` to inspect enough surrounding context before editing.
