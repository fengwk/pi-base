Read a text file, directory, or supported image by path.

- Text output has a header (`ends_with_newline`, `lsp`, and `encoding` for non-UTF-8) followed by `number|content` lines. Only the text after the first `|` is file content; `ends_with_newline: yes` records the final newline without an extra numbered line.
- Text is decoded using its byte order mark or standard encoding declaration, otherwise as UTF-8. Invalid byte sequences appear as U+FFFD (�); `read` and `edit` use the same decoded text.
- Use `offset` and `limit` for the relevant range, and follow the notice's exact next `offset` and, when present, `column_offset` to continue as needed. `column_offset` is a 1-based Unicode code-point column on the first returned line only. When greater than 1, the header marks that line as partial; long lines are capped at 2000 code points per read window.
