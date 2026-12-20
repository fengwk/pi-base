Read a text file, directory, or supported image by path.

- Text output has a header (`ends_with_newline`, `lsp`, and `encoding` for non-UTF-8) followed by `number|content` lines. Only the text after the first `|` is file content. `ends_with_newline: yes` means the file ends with a newline, which is not shown as a numbered line; `lsp` reports whether a language server supports the file.
- Text is decoded using its byte order mark or standard encoding declaration, otherwise as UTF-8. Invalid byte sequences appear as U+FFFD (�); `read` and `edit` use the same decoded text.
- Use `offset` and `limit` for the relevant range. To continue, follow the exact next `offset` and, when present, `column_offset` from the `Next:` notice. Long lines are capped at 2000 code points per read window.
