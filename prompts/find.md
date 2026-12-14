Find files by glob pattern in an explicit path.

- Choose a focused search root, not `/`, `~`, or `$HOME`.
- A glob without `/` matches names at any depth (`*.ts`, or `*` for all names). Globs with `/` are relative to the search root: `src/*.ts` matches directly in its `src`, while `**/src/*.ts` also matches nested `src` directories. A leading `./` is ignored and does not limit depth.
- The search respects `.gitignore`.
