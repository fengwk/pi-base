<p align="center">
  🌐 <a href="find.md">English</a> · <a href="find.zh-CN.md">简体中文</a>
</p>

# `find`

[← 工具索引](README.zh-CN.md) · [公共架构](../architecture.zh-CN.md)

## 作用

使用 `fd` 按 glob 查找文件和目录。

## 入口

- 注册包装：[`src/index-impl.ts`](../../src/index-impl.ts) `registerFindTool`
- 执行：[`src/find-tool.ts`](../../src/find-tool.ts)
- Schema：[`src/schemas/find.ts`](../../src/schemas/find.ts)
- Prompt：[`prompts/find.md`](../../prompts/find.md)

## 参数

| 参数 | 必填 | 默认 | 说明 |
|------|------|------|------|
| `pattern` | 是 | — | 非空白 glob 模式；匹配所有名称用 `*` |
| `path` | 是 | — | 搜索根目录 |
| `workdir` | 否 | session cwd | 相对路径解析基准 |
| `limit` | 否 | `1000` | 最大结果数 |
| `timeout_seconds` | 否 | 无 | 可选 timeout |

`path` 没有隐式默认值。搜索当前目录必须显式传 `"."`。空白路径会被拒绝。`@` 表示名为 `@` 的目录。目录名首尾的空格会保留。

## Glob 匹配范围

- 不带 `/` 的模式按名称匹配 `path` 下任意层级的文件或目录；`*.ts` 仍然递归。
- 带 `/` 的相对模式匹配**相对于 `path` 的路径**。`src/*.ts` 只查根下 `src` 的直属项；`src/**/*.ts` 也查这个 `src` 的子目录。要查任意层级的 `src` 的直属项，用 `**/src/*.ts`。
- 先去掉前导 `./` 再决定匹配方式，`./*.ts` 仍然递归。单独的 `./` 不是 glob，应写在 `path` 并另传模式。
- 绝对模式仍按绝对路径匹配，搜索范围不会超出 `path`。

**迁移说明：**旧版 `src/*.ts` 可能也返回 `pkg/src/file.ts`。如果确实需要跨层，请改用 `**/src/*.ts`。搜索根自身叫 `src` 时，它的名字不再参与相对路径匹配；要在该根下递归找文件，传 `path: "src", pattern: "*.ts"`。

## 执行链

```text
注册包装器校验 path
  -> 解析 workdir 和绝对搜索根
  -> 可选 timeout signal
  -> ensureTool("fd")
  -> spawn fd
  -> 逐行读取 stdout
  -> 转换为相对搜索根路径
  -> 结果/limit/partial error
```

## fd 参数

通常使用 `--glob --color=never --hidden --max-results <limit + 1>`。路径 glob 使用 `--full-path`，相对模式会拼接转义后的搜索根。Smart case 按调用者传入的 glob 判断，不受拼接后搜索根的大小写影响。

旧版 Windows fd 的 full-path glob 匹配不可靠，因此 Windows 相对路径 glob 在读取 fd 输出时按相对路径筛选。遍历和忽略规则仍由 fd 处理。

Git 仓库内（包括 worktree）使用 fd 原生的 Git ignore 语义，避免仓库上级规则隐藏仓库内文件。仓库外增加 `--no-require-git`，确保 `.gitignore` 仍然生效。该参数需要 fd 8.7.0 或兼容版本：pi-base 会检查可用二进制，必要时下载单独的兼容版本，不覆盖原有 fd。若没有兼容版本且下载被禁用或失败，`find` 会明确报错，不会静默忽略 `.gitignore`。

系统没有 `fd` 时，内部 tool manager 会尝试下载官方 GitHub Release；`PI_OFFLINE=1` 可禁用所有上述下载。

## 路径输出

- 结果相对于 `path`。
- 分隔符统一显示为 `/`。
- 保留 fd 输出的目录尾部斜杠。
- 不对文件名做 `trim()`，因此尾随空格仍可表示。

## Limit

`limit` 在生成 `fd` 进程前会先归一化：小于 1 的值（包括 `0`，fd 会视为无限制）钳制为 `1`，
正小数向下取整。普通正整数保持不变。

工具额外探测一条匹配，用来区分「恰好 `limit` 条」与真正溢出。只有确实溢出才追加提示、设置
`details.resultLimitReached`，并把输出裁剪到 `limit` 条。

通常由 fd 的 `--max-results` 限制进程输出。Windows 相对路径模式在筛选出第 `limit + 1` 个匹配后停止 fd。

## Timeout 与 abort

Tool core 监听 AbortSignal 并终止 fd。注册包装器负责把可选 `timeout_seconds` 转为 timeout signal，并区分用户取消和内部 timeout。

## Error 与 partial output

- fd 不可用或下载失败：执行失败。
- spawn 失败：执行失败。
- 非零 exit code：返回退出码和 stderr。
- 非零退出但 stdout 已有内容时，结果保留 `Partial output` 并设置 `details.partialOutput`。
- 无结果返回 `No files found matching pattern`，不是错误。

## 相关测试

- [`tests/find-tool-native.test.ts`](../../tests/find-tool-native.test.ts)
- [`tests/search-tools.test.ts`](../../tests/search-tools.test.ts)
- [`tests/regressions.test.ts`](../../tests/regressions.test.ts)
- [`tests/workdir.test.ts`](../../tests/workdir.test.ts)
- [`tests/process-termination.test.ts`](../../tests/process-termination.test.ts)
- [`tests/tool-renderers.test.ts`](../../tests/tool-renderers.test.ts)
