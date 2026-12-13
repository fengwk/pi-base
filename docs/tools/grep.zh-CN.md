<p align="center">
  🌐 <a href="grep.md">English</a> · <a href="grep.zh-CN.md">简体中文</a>
</p>

# `grep`

[← 工具索引](README.zh-CN.md) · [公共架构](../architecture.zh-CN.md)

## 作用

使用 ripgrep 搜索文件内容，支持普通、literal、大小写不敏感和多行匹配。

## 入口

- 注册：[`src/grep-register.ts`](../../src/grep-register.ts)
- 执行：[`src/grep-core.ts`](../../src/grep-core.ts)
- Schema：[`src/schemas/grep.ts`](../../src/schemas/grep.ts)
- Prompt：[`prompts/grep.md`](../../prompts/grep.md)

## 参数

| 参数 | 必填 | 默认 | 说明 |
|------|------|------|------|
| `pattern` | 是 | — | 正则或 literal 文本 |
| `path` | 是 | — | 文件或目录 |
| `workdir` | 否 | session cwd | 相对路径解析基准 |
| `include` | 否 | — | 文件 glob |
| `ignore_case` | 否 | `false` | 忽略大小写 |
| `literal` | 否 | `false` | 固定字符串搜索 |
| `multiline` | 否 | `false` | 允许跨行匹配 |
| `limit` | 否 | `100` | 最大 match event 数 |
| `timeout_seconds` | 否 | `15` | 搜索 timeout |

## 执行链

```text
校验 pattern/path
  -> 解析 workdir/path
  -> stat 目标
  -> ensureTool("rg")
  -> 目录搜索：先启动编码候选预扫描，再启动主搜索（并发）
  -> 解析 match events
  -> 解码候选文件；对解码文本可能不同的候选重新搜索
  -> 路径/行号格式化
  -> limit、长行、timeout 与未搜索提示处理
```

## ripgrep 参数

普通模式固定使用：

```text
--no-config
--json
--line-number
--color=never
--hidden
```

普通和多行搜索都忽略 ripgrep 配置（`RIPGREP_CONFIG_PATH`），避免环境选项改变工具的正则、literal、大小写或 glob 语义。需要主动使用自定义 ripgrep 配置时，通过 `shell` 工具执行。

可按参数增加：

- `--ignore-case`
- `--fixed-strings`
- `--glob`
- `--multiline`

系统没有 `rg` 时，内部 tool manager 会尝试下载官方 GitHub Release。`PI_OFFLINE=1`、`true` 或 `yes` 可禁用下载。

`include` glob 相对搜索 path 生效。目录搜索会在搜索根内部运行 ripgrep（因此 glob 跟随调用者给定的 path，符号链接目录也通过链接本身解析），glob 的前导 `./` 会被忽略，因为 ripgrep 永远不会匹配它。不含 `/` 的模式在任意深度匹配文件名；前导 `!` 用于排除匹配路径。`include` 只缩小目录搜索范围，不覆盖忽略规则；没有 Git 元数据的导出目录也遵守 `.gitignore`；在 Git 仓库内，仓库根以上的 `.gitignore` 不生效。路径 glob 会在两次内容扫描打开文件前筛选路径。

## 目标预检查

- 目录可以直接搜索；目录内的二进制过滤交给 ripgrep。
- 单文件必须是共享 decoder 能读取的普通文本。搜索基于解码文本，非法字节显示为 U+FFFD (�)；二进制文件或声明了不受支持编码的文件直接报错并使用 `read` 的措辞，不会静默跳过。

## 结果格式

普通匹配：

```text
src/example.ts:42: matching line
```

目录搜索使用相对搜索根的路径；单文件搜索使用 basename。

ripgrep JSON 中的 base64 `path.bytes` 字段会保留原始绝对路径字节，同时用于文件身份匹配（使非 UTF-8 文件名仍能与预扫描条目对应）和回读文件内容；仅用于展示的路径副本按 UTF-8 解码。行文本按 UTF-8 偏移取片段；若事件缺少行文本，普通模式会使用原始路径字节回读文件并用共享 codec 解码一次。

### 文本编码

主搜索直接用 ripgrep 扫描原始文件，由 ripgrep 识别 UTF-8 与 UTF-16 BOM；给每个文件强制 `--encoding utf-8` 会明显拖慢常规扫描。结果仍需与 `read` 一致，因此目录搜索会在主搜索之前按相同的忽略规则和 `include` 条件并发启动编码候选预扫描，选出带 UTF-32 BOM、编码声明样式、包含 U+FFFD（含非法 UTF-8 转码所得）或包含孤立 CR 的文件。两次内容扫描并行运行。

每个候选文件用 [`src/text-codec.ts`](../../src/text-codec.ts) 解码。合法 UTF-8 保留 ripgrep 的原始结果，除非文件声明了其他编码或文本含孤立 CR。未声明的非法 UTF-8 会按参数长度分批重新搜索：`rg --encoding utf-8 --json --max-count … -- <pattern> <paths>`；该编码按与 `read` 相同的方式把非法字节解码为 U+FFFD，且每批只启动一个进程，而不是每个文件一个进程。同类单文件也使用同一文件搜索，因此 CRLF 的处理与目录搜索一致，也与合法 UTF-8 的既有搜索方式一致。带非 UTF-8 BOM 或声明了其他编码的文件，仍由 ripgrep 从 stdin 读取规范化后的替换式解码文本重新搜索。两种重新搜索都与主搜索使用同一正则引擎，因此搜索 U+FFFD (�) 会命中 `read` 展示的同一文本。codec 无法使用的候选会被跳过并丢弃其匹配。两类候选仍使用逐文件 stdin 搜索：文件名不是合法 UTF-8 的候选无法作为 ripgrep 参数传递；含孤立 CR 的文本也是如此。单文件和目录搜索都先规范化这类文本的行尾再匹配，因此行号、行锚点和多行匹配都与 `read` 的行边界一致。直接文件搜索保留原始 LF 和 CRLF；stdin 搜索则将 CR 和 CRLF 转成 LF，不改写 pattern。因此显式 `\r` 不会匹配已规范化的换行。需要检查原始行尾时，可直接用 ripgrep 搜索。当某批因列出的文件消失或不可读而以退出码 2 结束时，该批改为逐文件搜索：不可读的文件进入未搜索提示，其余文件保留各自的匹配。

最终 `Not searched` 提示会列出无法搜索的候选文件，例如声明编码不受支持或读取失败。最多列出 10 个绝对路径并附带剩余数量；无论是否有匹配都会出现；所有候选都成功搜索时不出现。该提示表示搜索不完整：这些文件的内容没有被检查。

超过展示预算的行会以该行首个 ripgrep submatch 为中心的片段展示：submatch 的 UTF-8 字节偏移会映射回报告文本，因此长行深处的命中仍可见并保留两侧上下文。片段最多 500 码点，被裁掉的一端用 `…` 标记；裁切落在码点边界上，多字节字符和代理对不会被切开。多行 event 的每一行只按覆盖该行的匹配部分取片段。若事件没有 submatch 偏移，则沿用行首前缀截断。

## Limit 与截断

- 单个显示片段最多 500 码点，被裁切处另有 `…` 标记。
- `limit` 统计最终有效的匹配事件：先去掉无法搜索的文件，并在需要时用解码后的匹配替换原始匹配。若提前停止时计入的原始匹配在解码后消失，`grep` 会按需继续查找，直到能判断是否还有更多结果。只有有效匹配实际超过上限时，才会出现截断提示和 `details.matchLimitReached`。
- 多行模式的 `limit` 统计 match event；一个 event 可能展示多行。
- 长行截断设置 `details.linesTruncated`。

这些语义性截断通过 metadata 标记，供[公共结果处理链](../architecture.zh-CN.md#tool_result)识别。

## Timeout 与终止

`timeout_seconds` 使用独立 AbortSignal。独立 timeout signal 返回 `Search timed out`；父级 abort 返回 abort。

子进程通过 [`src/process-termination.ts`](../../src/process-termination.ts) 终止进程树。

## Error

- ripgrep exit code `0`：有匹配。
- exit code `1`：无匹配，返回 `No matches found`。
- 其他 exit code：返回 stderr 错误。
- 非普通文件、二进制文件、声明编码不受支持的单文件、无效正则和下载失败均返回 `isError: true`。

## 相关测试

- [`tests/grep-native.test.ts`](../../tests/grep-native.test.ts)
- [`tests/grep-excerpts.test.ts`](../../tests/grep-excerpts.test.ts)
- [`tests/grep-multiline-behavior.test.ts`](../../tests/grep-multiline-behavior.test.ts)
- [`tests/grep-multiline-errors.test.ts`](../../tests/grep-multiline-errors.test.ts)
- [`tests/search-tools.test.ts`](../../tests/search-tools.test.ts)
- [`tests/regressions.test.ts`](../../tests/regressions.test.ts)
- [`tests/timeout.test.ts`](../../tests/timeout.test.ts)
