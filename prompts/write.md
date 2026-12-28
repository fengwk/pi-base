Create a text file or intentionally overwrite a whole text file.

- Prefer `edit` for partial changes to an existing file. Use `write` for new files or when most of the content changes.
- Provide the complete content, without placeholders for omitted sections. An existing file is replaced entirely.
- An existing byte order mark is kept. If the old file declared a non-UTF-8 encoding, the new content must contain an explicit encoding declaration.
- The result confirms success without returning the file contents.
