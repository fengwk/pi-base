Perform exact string replacements in a text file.

- Match against current file content. When copying from `read`, exclude headers and line prefixes and account for the final newline.
- Batch independent replacements in one call. Every entry matches the original snapshot, not another entry's output. Overlaps or validation failures reject the whole batch before writing. Separate calls are not atomic together; wait for a successful call before making a dependent edit.
- No match means the exact text was not found; multiple matches require more context or `replace_all` if every occurrence should change. A batch that leaves the file unchanged also fails without writing.
- Edits preserve the file's encoding.
