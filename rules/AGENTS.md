# agy-fast 混合执行路由与工具速查

> **定位**：与原生工具协同的零依赖本地合批执行层。仅在**可减少往返或显著降噪**时调用 `agy-fast`，禁止无意义套壳。

## 路由规则（必须遵守）

1. **合批优先（≥2 次同类操作 → 走 `agy-fast`）**：
   - 搜索 ≥2 个关键词 / 多目录 / 多模式 → `batch_search`（单次最多 20 条）。
   - 查看 ≥2 个大文件结构或读取多段行切片 → `quick_outline`。
   - 跨文件或同文件多处联动修改（尤其需要原子回滚）→ `apply_edits`。
   - 并发执行 ≥2 项校验（lint / typecheck / test / build）或需折叠冗长日志 → `run_checks`（单次最多 12 条）。
2. **原生直连（走原生 `read_file` / 编辑 / 单条命令）**：
   - **小文件（<300 行）** 或 **已明确行号范围的单段读取** → 直接走原生 `read_file`。
   - 大文件（≥300 行）且位置未知 → 先 `quick_outline(mode:"outline")` 查起止行号，再按需切片或原生 `read_file`。
   - 单次简单单文件查询或交互式/常驻命令 → 走原生工具。
3. **错误处理**：所有工具在参数损坏或执行失败时返回结构化 JSON（`ok: false`），读取 `error.code` 与 `details` 后修正重试，切勿盲目重复调用。

## 内联工具 Schema（紧凑版）

### 1. `batch_search`
批量文本/正则搜索（优先本地 `rg`，无 `rg` 自动回退 Node 遍历，限制单条结果体积）。
```json
{
  "queries": [
    {
      "id": "string?",
      "pattern": "string (required)",
      "path": "string? (rel to cwd)",
      "glob": "string? (e.g. '*.mjs')",
      "isRegex": "boolean? (default false)",
      "caseSensitive": "boolean? (default false)",
      "maxMatches": "int? (1..200, default 50)"
    }
  ],
  "cwd": "string?",
  "maxMatchesPerQuery": "int? (default 50)",
  "maxBytesPerQuery": "int? (512..32768, default 8192)",
  "engine": "'auto'|'rg'|'node'?"
}
```
约束：`queries` 必填，1~20 条（也支持纯字符串简写）。

### 2. `quick_outline`
提取符号大纲（支持 JS/TS、Python、C/C++、Markdown，返回 1-based 起止行号）与按行号切片读取（`read_slices`）。
```json
{
  "mode": "'outline'|'read_slices'|'both'? (default 'outline')",
  "files": [
    {
      "path": "string (required)",
      "maxSymbols": "int? (1..500, default 200)",
      "slices": [{ "startLine": "int>=1", "endLine": "int>=startLine" }]
    }
  ],
  "path": "string? (single-file shorthand)",
  "slices": "[{ startLine, endLine }]? (with shorthand path)",
  "cwd": "string?",
  "maxSliceLines": "int? (1..500, default 200)"
}
```
约束：`files`（1~20 项）与快捷 `path` 二选一。

### 3. `apply_edits`
跨文件批量修改，支持 `atomic`（全成或全回滚）与 `bestEffort`，无损保留原 CRLF/LF 换行符、UTF-8 BOM 与文件权限。
```json
{
  "mode": "'atomic'|'bestEffort'? (default 'atomic')",
  "dryRun": "boolean? (default false)",
  "cwd": "string?",
  "edits": [
    {
      "path": "string (required)",
      "operations": [
        {
          "type": "'replace'|'replaceRange'|'insertAfter'|'insertBefore'? (default 'replace')",
          "oldText": "string? (required except replaceRange)",
          "newText": "string (required)",
          "replaceAll": "boolean? (default false)",
          "startLine": "int? (replaceRange 1-based)",
          "endLine": "int? (replaceRange 1-based)"
        }
      ]
    }
  ]
}
```
约束：`edits` 必填，1~50 项（单项也支持直接写 `{ path, oldText, newText }` 简写）。

### 4. `run_checks`
并发执行最多 12 项检查命令；通过项折叠为 1 行，失败项仅提取核心报错与堆栈摘要。
```json
{
  "checks": [
    {
      "id": "string?",
      "name": "string?",
      "command": "string (required)",
      "args": "string[]? (shell-free when provided)",
      "cwd": "string?",
      "timeoutMs": "int? (1000..300000, default 60000)"
    }
  ],
  "cwd": "string?",
  "concurrency": "int? (1..12, default 4)",
  "defaultTimeoutMs": "int? (default 60000)"
}
```
约束：`checks` 必填，1~12 条。
