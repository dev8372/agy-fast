# agy-fast

一个**零第三方依赖**的本地 Node.js (ESM) Antigravity 插件，采用**混合执行架构**：将高频、多步、高噪声的探索与校验任务合批下沉到本地轻量化 MCP 服务与生命周期钩子，同时把简单、小文件直读任务交还给原生工具，以显著降低模型往返次数与上下文 token 消耗。

---

## 架构概览

```text
agy-fast/
├── plugin.json               # Antigravity 插件清单（元数据）
├── mcp_config.json           # 插件内联 MCP 服务配置（使用 ${PLUGIN_ROOT}）
├── hooks.json                # 插件内联 SessionStart 钩子配置
├── AGENTS.md                 # 紧凑工具 Schema 与混合路由规则（仓库根副本）
├── rules/
│   └── AGENTS.md             # Antigravity 原生插件自动加载的全局路由规则
├── README.md                 # 项目说明、挂载与本地测试文档
├── .gitignore                # 隐私、密钥、缓存与日志隔离规则
├── hooks/
│   └── session-start.mjs     # ≤1.5KB 会话启动摘要（Git + 2层目录树 + scripts，隔离缓存 + 自动清理）
└── mcp/
    ├── server.mjs            # 手写零依赖 JSON-RPC 2.0 MCP 服务（stdin/stdout NDJSON）
    └── tools/
        ├── batch_search.mjs  # 最多 20 条合批搜索（优先 rg，自动回退 Node 遍历）
        ├── quick_outline.mjs # JS/TS/Python/C++/Markdown 正则大纲 + 按行切片读取
        ├── apply_edits.mjs   # 跨文件 atomic / bestEffort 修改（保留 CRLF/LF 与权限）
        └── run_checks.mjs    # 最多 12 条并发检查（通过折叠 1 行，失败提取报错摘要）
```

### 设计原则

- **绝对零依赖**：仅使用 Node.js 内置模块（`node:fs`、`node:path`、`node:child_process`、`node:readline`、`node:os`、`node:url`），无需 `npm install`。
- **混合执行路由**：见 [AGENTS.md](./AGENTS.md) —— ≥2 次同类操作合批走 `agy-fast`，小文件（`<300` 行）或已知行段直连原生 `read_file`。
- **通信纯净**：MCP 协议消息独占 `stdout`，所有运行日志和异常诊断严格隔离至 `stderr`。
- **参数熔断**：对畸形 JSON、缺失必填字段、越界数量与非法路径做前置拦截，返回结构化错误而非崩溃。

---

## 环境要求

- **Node.js**：推荐 `>= 18.0.0`（支持原生 ESM 与 `node:` 内置模块前缀）
- **ripgrep (`rg`)**：可选。若本机已安装 `rg`，`batch_search` 会自动优先调用；未安装时无缝回退至纯 Node.js 异步遍历与正则引擎。

---

## 在 Antigravity 中安装与挂载

> 以下示例均使用占位符路径 `<PATH_TO_AGY_FAST>` 或相对路径，请替换为你的实际仓库位置。

### 方式一：作为原生插件挂载（推荐，同时激活 MCP + Hook + 全局规则）

1. 将本仓库复制或创建符号链接/目录联接至 Antigravity 的插件发现目录之一：
   - **全局挂载**（所有项目可用）：`~/.gemini/config/plugins/agy-fast/`
   - **项目级挂载**（仅当前项目可用）：`<YOUR_PROJECT>/.agents/plugins/agy-fast/`
2. 插件内的 `mcp_config.json`（使用 `${PLUGIN_ROOT}`）、`hooks.json` 与 `rules/AGENTS.md` 均已就绪，挂载后无需额外手动拷贝。
3. 打开 Antigravity 的 **Customizations / Plugins** 面板，确认 `agy-fast` 已列出并处于启用状态；首次新增插件目录时，如面板未立即刷新，刷新界面或重启客户端即可。

### 方式二：单独挂载 MCP Server 与 Hook

如果只希望复用 MCP 工具，可在 `~/.gemini/config/mcp_config.json` 中添加：

```json
{
  "mcpServers": {
    "agy-fast": {
      "command": "node",
      "args": ["<PATH_TO_AGY_FAST>/mcp/server.mjs"]
    }
  }
}
```

如需在项目内挂载会话启动摘要，可在 `<YOUR_PROJECT>/.agents/hooks.json` 中添加：

```json
{
  "agy-fast-session-start": {
    "SessionStart": [
      {
        "type": "command",
        "command": "node <PATH_TO_AGY_FAST>/hooks/session-start.mjs",
        "timeout": 10
      }
    ]
  }
}
```

---

## 本地测试方法

在仓库根目录执行以下命令，即可在不依赖任何测试框架的情况下完成端到端自检。

### 1. 测试会话启动 Hook（CLI 纯文本模式 & Antigravity JSON 协议模式）

```bash
# 直接运行：以纯文本输出 ≤1.5KB 摘要（缓存默认写入 PLUGIN_DATA 或系统临时目录，不污染工作区）
node hooks/session-start.mjs --raw

# 强制跳过缓存刷新（默认 30 分钟过期，可通过环境变量 AGY_FAST_CACHE_TTL_MIN 调整，1~1440）
node hooks/session-start.mjs --raw --no-cache

# 模拟 Antigravity SessionStart stdin 协议，校验 strict protojson 输出
echo '{"cwd":".","hookEventName":"SessionStart"}' | node hooks/session-start.mjs
```

### 2. 测试 MCP 服务端（JSON-RPC 2.0 `initialize` + `tools/list` + `tools/call`）

在 POSIX shell（bash/zsh）：

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"local-test","version":"0.1.0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"quick_outline","arguments":{"path":"mcp/server.mjs"}}}' \
  | node mcp/server.mjs
```

在 Windows PowerShell：

```powershell
@(
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"local-test","version":"0.1.0"}}}'
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"quick_outline","arguments":{"path":"mcp/server.mjs"}}}'
) | node mcp/server.mjs
```

---

## 安全与隐私说明

- **本地离线运行**：不发起任何外网请求，不收集任何遥测数据。
- **路径越界防护**：`batch_search`、`quick_outline` 与 `apply_edits` 默认将相对路径限制在当前 `cwd` 工作区内，拒绝 `..` 目录穿越攻击。
- **写入安全**：`apply_edits` 在 `atomic` 模式下先在内存中完整验证所有替换项，落盘时采用临时文件原子重命名并保留原文件权限与换行符；若落盘中途发生异常，自动回滚已写入文件。
- **命令与体积熔断**：`run_checks` 限制最大并发数（12）、强制超时终止并截断过长输出；`batch_search` 限制最大查询数（20）与单条结果字节上限，避免内存或上下文溢出。
- **零工作区污染与隐私隔离**：`session-start.mjs` 缓存默认写入 `PLUGIN_DATA` 或系统临时目录并自动清理超过 7 天的旧缓存，不会在业务仓库生成未跟踪文件；内置 `.gitignore` 同时屏蔽 `.env*`、密钥文件（`*.pem`、`*.key` 等）、本地缓存与私有目录（`private/`、`secrets/`）。

---

## License

MIT
