Create a text file or intentionally overwrite a whole text file.

- Provide the complete content, without placeholders for omitted sections.
- An existing byte order mark fixes the output encoding. Without one, the new content determines the encoding; if the old file declared a non-UTF-8 encoding, the new content must contain an explicit encoding declaration.
- The result confirms success without returning the file contents.
