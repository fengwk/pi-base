Decompile a Java external class using JDTLS.

- Only works in a workspace backed by `jdtls`; pass a local Java file as `path` to select that workspace.
- Locate the external definition with `lsp_workspace_symbols` or `lsp_goto_definition` and pass its full output line or raw `jdt://` URI as `target`. For local source, use `read` or `lsp_goto_definition` directly.
