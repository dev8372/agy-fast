#!/usr/bin/env node
/**
 * @file mcp/server.mjs
 * @description
 * 模块职责：
 *   agy-fast 零依赖 MCP（Model Context Protocol）服务端入口。
 *   手写基于 stdin/stdout 换行分隔（NDJSON）的 JSON-RPC 2.0 协议分发层，
 *   实现 `initialize`、`ping`、`tools/list`、`tools/call` 并聚合 4 个本地工具。
 *
 * 输入输出：
 *   - 输入（stdin）：逐行 JSON-RPC 2.0 请求或通知消息（UTF-8，换行分隔）。
 *   - 输出（stdout）：严格的 JSON-RPC 2.0 响应行（每条占一行，以 `\n` 结尾）。
 *   - 日志（stderr）：启动信息、协议告警、异常堆栈等全部仅输出到 stderr。
 *
 * 核心设计思路与边界条件：
 *   1. 为什么严格隔离 stderr 日志：
 *      MCP Stdio 传输协议将 stdout 独占为 JSON-RPC 帧通道。任何一行误写到 stdout
 *      的 console.log 或调试文本都会导致客户端 JSON 解析器立刻断链崩溃。
 *      因此本服务将所有日志封装至 `logStderr`，绝不向 stdout 写入非协议数据。
 *   2. 损坏参数熔断与结构化错误：
 *      - 单行消息超过 10MB 直接拒绝，防止畸形大包耗尽内存；
 *      - 非法 JSON 返回标准 `-32700` Parse error；
 *      - 非法 JSON-RPC 结构返回 `-32600` Invalid Request；
 *      - `tools/call` 阶段对未知工具名、非对象 `arguments` 做前置拦截，返回
 *        `isError: true` 的结构化错误载荷，保证调用方能稳定解析错误码。
 *   3. 通知静默处理：
 *      符合 JSON-RPC 2.0 规范，没有 `id` 字段的通知消息（如 `notifications/initialized`）
 *      不得向 stdout 回发任何响应。
 */

import readline from 'node:readline';
import { toolDefinition as batchSearchDef, executeBatchSearch } from './tools/batch_search.mjs';
import { toolDefinition as quickOutlineDef, executeQuickOutline } from './tools/quick_outline.mjs';
import { toolDefinition as applyEditsDef, executeApplyEdits } from './tools/apply_edits.mjs';
import { toolDefinition as runChecksDef, executeRunChecks } from './tools/run_checks.mjs';

const SERVER_NAME = 'agy-fast';
const SERVER_VERSION = '0.1.0';
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
/** 单条 stdin 消息最大字节数（10MB），防止畸形大消息引发 OOM */
const MAX_LINE_BYTES = 10 * 1024 * 1024;

/** 标准 JSON-RPC 2.0 错误码 */
const JSONRPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
};

/** 注册工具表：名称 -> { definition, handler } */
const TOOL_REGISTRY = new Map([
  [batchSearchDef.name, { definition: batchSearchDef, handler: executeBatchSearch }],
  [quickOutlineDef.name, { definition: quickOutlineDef, handler: executeQuickOutline }],
  [applyEditsDef.name, { definition: applyEditsDef, handler: executeApplyEdits }],
  [runChecksDef.name, { definition: runChecksDef, handler: executeRunChecks }],
]);

/**
 * 统一日志输出函数：仅写入 stderr，确保 stdout 协议通道绝对纯净。
 *
 * @param {'INFO' | 'WARN' | 'ERROR'} level - 日志级别
 * @param {string} message - 日志内容
 * @param {unknown} [meta] - 可选附加诊断数据
 */
function logStderr(level, message, meta) {
  const ts = new Date().toISOString();
  const suffix = meta === undefined ? '' : ` ${safeStringify(meta)}`;
  process.stderr.write(`[${ts}] [${SERVER_NAME}] [${level}] ${message}${suffix}\n`);
}

/**
 * 安全序列化任意对象，避免循环引用或 BigInt 导致日志/响应崩溃。
 *
 * @param {unknown} value - 待序列化值
 * @returns {string}
 */
function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch (err) {
    return JSON.stringify({ ok: false, error: { code: 'SERIALIZATION_ERROR', message: String(err) } });
  }
}

/**
 * 向 stdout 发送一条单行 JSON-RPC 2.0 响应消息。
 *
 * @param {object} payload - 完整 JSON-RPC 响应对象
 */
function sendJsonRpc(payload) {
  process.stdout.write(`${safeStringify(payload)}\n`);
}

/**
 * 构造并发送标准 JSON-RPC 成功响应。
 *
 * @param {string | number | null} id - 请求 ID
 * @param {unknown} result - 结果对象
 */
function sendResult(id, result) {
  sendJsonRpc({ jsonrpc: '2.0', id, result });
}

/**
 * 构造并发送标准 JSON-RPC 错误响应。
 *
 * @param {string | number | null} id - 请求 ID（解析失败时为 null）
 * @param {number} code - JSON-RPC 错误码
 * @param {string} message - 错误说明
 * @param {unknown} [data] - 可选结构化错误详情
 */
function sendError(id, code, message, data) {
  const error = data === undefined ? { code, message } : { code, message, data };
  sendJsonRpc({ jsonrpc: '2.0', id, error });
}

/**
 * 构造符合 MCP `tools/call` 规范的响应载荷。
 *
 * @param {object} payload - 工具返回的结构化结果对象
 * @param {boolean} isError - 是否标记为工具执行错误
 * @returns {{ content: Array<{ type: 'text', text: string }>, isError: boolean }}
 */
function buildToolCallResult(payload, isError) {
  return {
    content: [
      {
        type: 'text',
        text: safeStringify(payload),
      },
    ],
    isError,
  };
}

/**
 * 判断值是否为普通 JSON 对象（排除 null 和数组）。
 *
 * @param {unknown} val - 待检测值
 * @returns {boolean}
 */
function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * 处理 `initialize` 握手请求。
 *
 * @param {unknown} params - 客户端握手参数
 * @returns {object}
 */
function handleInitialize(params) {
  const clientVersion =
    isPlainObject(params) && typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
      ? params.protocolVersion.trim()
      : DEFAULT_PROTOCOL_VERSION;

  logStderr('INFO', 'MCP 客户端完成初始化握手', { protocolVersion: clientVersion });

  return {
    protocolVersion: clientVersion,
    capabilities: {
      tools: {
        listChanged: false,
      },
    },
    serverInfo: {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
  };
}

/**
 * 处理 `tools/list` 请求，返回所有已注册工具的完整 Schema。
 *
 * @returns {{ tools: Array<object> }}
 */
function handleToolsList() {
  const tools = Array.from(TOOL_REGISTRY.values()).map((entry) => entry.definition);
  return { tools };
}

/**
 * 处理 `tools/call` 请求，包含参数损坏熔断、工具分发与异常兜底。
 *
 * @param {unknown} params - `tools/call` 入参
 * @returns {Promise<{ content: Array<{ type: 'text', text: string }>, isError: boolean }>}
 */
async function handleToolsCall(params) {
  if (!isPlainObject(params)) {
    return buildToolCallResult(
      {
        ok: false,
        error: {
          code: 'INVALID_PARAMS',
          message: 'tools/call 的 params 必须为 JSON 对象。',
        },
      },
      true
    );
  }

  const { name, arguments: rawArgs } = params;
  if (typeof name !== 'string' || !name.trim()) {
    return buildToolCallResult(
      {
        ok: false,
        error: {
          code: 'INVALID_PARAMS',
          message: 'tools/call 缺少有效的工具名称（name）。',
        },
      },
      true
    );
  }

  const entry = TOOL_REGISTRY.get(name);
  if (!entry) {
    return buildToolCallResult(
      {
        ok: false,
        error: {
          code: 'UNKNOWN_TOOL',
          message: `未注册的工具 "${name}"。可用工具: ${Array.from(TOOL_REGISTRY.keys()).join(', ')}`,
        },
      },
      true
    );
  }

  // 损坏参数熔断：arguments 缺省时视为空对象，但若传入非对象（如数组/字符串/数字）立即拦截
  let toolArgs = {};
  if (rawArgs !== undefined) {
    if (!isPlainObject(rawArgs)) {
      return buildToolCallResult(
        {
          ok: false,
          error: {
            code: 'INVALID_ARGUMENTS',
            message: `工具 "${name}" 的 arguments 必须为 JSON 对象，收到类型: ${Array.isArray(rawArgs) ? 'array' : typeof rawArgs}`,
          },
        },
        true
      );
    }
    toolArgs = rawArgs;
  }

  try {
    const result = await entry.handler(toolArgs);
    const isError = !result || result.ok === false;
    return buildToolCallResult(result, isError);
  } catch (err) {
    logStderr('ERROR', `工具 "${name}" 执行抛出未捕获异常`, {
      message: err instanceof Error ? err.message : String(err),
    });
    return buildToolCallResult(
      {
        ok: false,
        error: {
          code: 'TOOL_EXECUTION_ERROR',
          message: err instanceof Error ? err.message : String(err),
        },
      },
      true
    );
  }
}

/**
 * 解析并路由单行 JSON-RPC 2.0 消息。
 *
 * @param {string} line - 从 stdin 读取的一行文本
 * @returns {Promise<void>}
 */
async function processIncomingLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;

  if (Buffer.byteLength(trimmed, 'utf8') > MAX_LINE_BYTES) {
    logStderr('WARN', '收到超长 JSON-RPC 行，已熔断丢弃');
    sendError(null, JSONRPC_ERRORS.INVALID_REQUEST, `单条消息体积超过上限（${MAX_LINE_BYTES} 字节）。`);
    return;
  }

  let message;
  try {
    message = JSON.parse(trimmed);
  } catch (err) {
    logStderr('WARN', 'JSON-RPC 解析失败', { message: err.message });
    sendError(null, JSONRPC_ERRORS.PARSE_ERROR, '无法解析 JSON-RPC 消息体。', {
      detail: err.message,
    });
    return;
  }

  const hasId = isPlainObject(message) && Object.prototype.hasOwnProperty.call(message, 'id');
  const id = hasId ? message.id : null;

  if (
    !isPlainObject(message) ||
    message.jsonrpc !== '2.0' ||
    typeof message.method !== 'string' ||
    !message.method.trim()
  ) {
    sendError(id, JSONRPC_ERRORS.INVALID_REQUEST, '无效的 JSON-RPC 2.0 请求结构。');
    return;
  }

  // JSON-RPC 2.0 通知（无 id）不回发 stdout 响应
  if (!hasId) {
    if (message.method === 'notifications/initialized') {
      logStderr('INFO', '收到 notifications/initialized 通知');
    }
    return;
  }

  try {
    switch (message.method) {
      case 'initialize':
        sendResult(id, handleInitialize(message.params));
        break;
      case 'ping':
        sendResult(id, {});
        break;
      case 'tools/list':
        sendResult(id, handleToolsList());
        break;
      case 'tools/call': {
        const toolResult = await handleToolsCall(message.params);
        sendResult(id, toolResult);
        break;
      }
      default:
        sendError(id, JSONRPC_ERRORS.METHOD_NOT_FOUND, `不支持的方法: ${message.method}`);
        break;
    }
  } catch (err) {
    logStderr('ERROR', `处理方法 "${message.method}" 时发生内部错误`, {
      message: err instanceof Error ? err.message : String(err),
    });
    sendError(id, JSONRPC_ERRORS.INTERNAL_ERROR, 'MCP 服务内部异常。', {
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 启动基于 stdin/stdout 换行分隔的 MCP 监听循环。
 */
function startServer() {
  process.on('uncaughtException', (err) => {
    logStderr('ERROR', '捕获到未处理的同步异常', { message: err.message });
  });
  process.on('unhandledRejection', (reason) => {
    logStderr('ERROR', '捕获到未处理的 Promise 拒绝', { reason: String(reason) });
  });

  logStderr('INFO', `MCP 服务已启动（零依赖 ESM 模式，注册工具数: ${TOOL_REGISTRY.size}）`);

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', (line) => {
    // 异步分发并在内部捕获所有异常，避免单条请求阻塞或拖垮后续消息
    void processIncomingLine(line);
  });

  rl.on('close', () => {
    logStderr('INFO', 'stdin 已关闭，MCP 服务优雅退出');
  });
}

startServer();
