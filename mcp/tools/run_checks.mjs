/**
 * @file mcp/tools/run_checks.mjs
 * @description
 * 模块职责：
 *   提供并发命令检查与日志降噪工具（run_checks），单次支持 1~12 条校验命令并发执行。
 *   通过项折叠为 1 行极简摘要，失败项自动剥离 ANSI 颜色码并提取核心报错与堆栈摘要。
 *
 * 输入（args）：
 *   - checks: Array<{ id?, name?, command, args?, cwd?, timeoutMs? }>（必填，1~12 项）
 *   - cwd: string（可选，默认 process.cwd()）
 *   - concurrency: number（可选，1~12，默认 4）
 *   - defaultTimeoutMs: number（可选，1000~300000，默认 60000）
 *
 * 输出：
 *   包含整体汇总（passed / failed / totalDurationMs）与按原顺序排列的检查结果：
 *   - 通过项仅返回 1 行 `summary`；
 *   - 失败项返回退出码、是否超时、`summary` 与裁剪后的 `failureDigest`（核心报错 + 堆栈）。
 *
 * 核心设计思路与边界条件：
 *   1. 为什么做输出折叠与核心报错提取：
 *      lint / typecheck / test 输出动辄上千行进度信息，直接返回会浪费大量模型上下文。
 *      成功命令只需 1 行确认即可；失败命令优先命中包含 Error/FAIL/TS\d+/Exception/Traceback
 *      等信号的行及其紧邻堆栈，若无明显信号行则兜底截取末尾 15 行，既降噪又不丢根因。
 *   2. 内存与超时熔断：
 *      单个子进程 stdout/stderr 缓冲硬限制 1MB，超过后不再继续堆积内存；
 *      超时后在 Windows 下使用 `taskkill /T /F` 清理整棵进程树，避免僵尸子进程残留。
 *   3. 安全执行模式：
 *      若传入 `args` 数组则以 `shell: false` 启动，避免额外 shell 解析风险；
 *      未传 `args` 时按 shell 命令串执行，满足 `npm test` 等常见组合命令。
 */

import path from 'node:path';
import { spawn } from 'node:child_process';

/** 单次合批最大命令数 */
const MAX_CHECKS = 12;
/** 默认并发度 */
const DEFAULT_CONCURRENCY = 4;
/** 默认与允许范围的单命令超时（毫秒） */
const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;
/** 单进程输出采集内存上限（1MB），防止失控输出导致 OOM */
const MAX_CAPTURE_BYTES = 1024 * 1024;
/** 通过项单行摘要最大字符数 */
const MAX_PASS_SUMMARY_CHARS = 160;
/** 失败项摘要最大保留行数与字节数 */
const MAX_FAIL_DIGEST_LINES = 25;
const MAX_FAIL_DIGEST_CHARS = 2400;

/** 匹配并清除 ANSI 终端颜色/光标控制序列 */
const ANSI_ESCAPE_REGEX =
  // eslint-disable-next-line no-control-regex
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

/** 常见报错信号正则（覆盖 JS/TS、Python、Go、Rust、C/C++ 与主流测试框架） */
const ERROR_SIGNAL_REGEX =
  /\b(error|failed|fail|exception|traceback|assertionerror|typeerror|syntaxerror|referenceerror|panic|fatal|segfault)\b|error\s+TS\d+:|^\s*(✗|×|✖|FAIL\b|ERR!|E\s+)/i;

/** 常见堆栈帧正则 */
const STACK_LINE_REGEX =
  /^\s+(at\s+|File\s+"|in\s+|\d+\s*\||\^+|~+|\|\s)/;

/**
 * 暴露给 MCP `tools/list` 的工具定义。
 */
export const toolDefinition = {
  name: 'run_checks',
  description:
    '并发执行最多 12 条本地检查命令（测试/构建/lint/类型检查）。通过项折叠为 1 行，失败项仅提取核心报错与堆栈摘要以极致节省上下文。',
  inputSchema: {
    type: 'object',
    properties: {
      checks: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_CHECKS,
        description: '待执行的检查命令列表（1~12 条）。',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '可选命令标识。' },
            name: { type: 'string', description: '展示名称（默认取 id 或 command）。' },
            command: { type: 'string', description: '可执行文件名或完整命令字符串。' },
            args: {
              type: 'array',
              items: { type: 'string' },
              description: '可选参数数组；提供时以 shell:false 直接执行，更安全。',
            },
            cwd: { type: 'string', description: '相对于顶层 cwd 的子工作目录。' },
            timeoutMs: { type: 'integer', minimum: MIN_TIMEOUT_MS, maximum: MAX_TIMEOUT_MS },
          },
          required: ['command'],
        },
      },
      cwd: { type: 'string', description: '默认工作目录，默认当前进程工作目录。' },
      concurrency: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_CHECKS,
        description: '最大并发数（默认 4，上限 12）。',
      },
      defaultTimeoutMs: {
        type: 'integer',
        minimum: MIN_TIMEOUT_MS,
        maximum: MAX_TIMEOUT_MS,
        description: '单条命令默认超时毫秒数（默认 60000）。',
      },
    },
    required: ['checks'],
  },
};

/**
 * 剥离 ANSI 转义码并按行清洗输出文本。
 *
 * @param {string} raw - 原始终端输出
 * @returns {string[]}
 */
function cleanOutputLines(raw) {
  return raw
    .replace(ANSI_ESCAPE_REGEX, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd());
}

/**
 * 将通过项折叠为单行摘要：优先提取最后一行有意义的统计信息。
 *
 * @param {string} label - 检查名称
 * @param {number} durationMs - 耗时（毫秒）
 * @param {string} combinedOutput - stdout + stderr 合并输出
 * @returns {string}
 */
function formatPassOneLiner(label, durationMs, combinedOutput) {
  const nonEmpty = cleanOutputLines(combinedOutput).filter((l) => l.trim().length > 0);
  const tail = nonEmpty.length > 0 ? nonEmpty[nonEmpty.length - 1].trim() : 'ok';
  const line = `[PASS] ${label} (${durationMs}ms) — ${tail}`;
  if (line.length <= MAX_PASS_SUMMARY_CHARS) {
    return line;
  }
  return `${line.slice(0, MAX_PASS_SUMMARY_CHARS - 1)}…`;
}

/**
 * 从失败命令的冗长日志中提取核心报错与紧邻堆栈摘要。
 * 为什么采用“信号窗口 + 尾部兜底”两级策略：
 *   主流编译器和测试框架都会输出明确错误信号与堆栈，提取窗口可过滤掉 90% 的构建过程日志；
 *   但某些自定义脚本仅打印简单提示后 `exit 1`，尾部兜底能确保不会返回空白摘要。
 *
 * @param {string} stdout - 标准输出
 * @param {string} stderr - 标准错误
 * @returns {string}
 */
function extractFailureDigest(stdout, stderr) {
  // 优先扫描 stderr，再拼接 stdout，确保核心报错优先出现
  const lines = [...cleanOutputLines(stderr), ...cleanOutputLines(stdout)].filter(
    (l) => l.trim().length > 0
  );

  if (lines.length === 0) {
    return '(无错误输出)';
  }

  const picked = [];
  const pickedIndexes = new Set();

  for (let i = 0; i < lines.length && picked.length < MAX_FAIL_DIGEST_LINES; i += 1) {
    if (!ERROR_SIGNAL_REGEX.test(lines[i])) continue;

    // 纳入信号行本身以及紧随其后的最多 4 行堆栈/上下文行
    for (let j = i; j < Math.min(lines.length, i + 5) && picked.length < MAX_FAIL_DIGEST_LINES; j += 1) {
      if (j > i && !STACK_LINE_REGEX.test(lines[j]) && !ERROR_SIGNAL_REGEX.test(lines[j]) && j > i + 1) {
        break;
      }
      if (!pickedIndexes.has(j)) {
        pickedIndexes.add(j);
        picked.push(lines[j]);
      }
    }
  }

  // 若未命中任何典型错误信号，兜底保留最后 15 行非空日志
  const finalLines = picked.length > 0 ? picked : lines.slice(-15);
  let digest = finalLines.join('\n');
  if (digest.length > MAX_FAIL_DIGEST_CHARS) {
    digest = `${digest.slice(0, MAX_FAIL_DIGEST_CHARS)}\n…[digest truncated]`;
  }
  return digest;
}

/**
 * 强杀超时子进程及其子孙进程（Windows 下用 taskkill /T /F 清理进程树）。
 *
 * @param {import('node:child_process').ChildProcess} child - 子进程句柄
 */
function killProcessTree(child) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 忽略已退出错误
        }
      });
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    // 进程已退出时忽略
  }
}

/**
 * 执行单条检查命令并收集折叠/精简结果。
 *
 * @param {object} check - 已校验的检查项配置
 * @param {string} baseDir - 基准目录
 * @returns {Promise<object>}
 */
function executeSingleCheck(check, baseDir) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const useShell = !Array.isArray(check.args);

    const workDir = check.cwd ? path.resolve(baseDir, check.cwd) : baseDir;
    const relCwd = path.relative(baseDir, workDir);
    if (relCwd.startsWith('..') || path.isAbsolute(relCwd)) {
      resolve({
        id: check.id,
        name: check.name,
        passed: false,
        exitCode: -1,
        timedOut: false,
        durationMs: 0,
        summary: `[FAIL] ${check.name} — 子目录 "${check.cwd}" 超出工作区范围`,
        failureDigest: `路径 "${check.cwd}" 超出基准目录范围，已拒绝执行。`,
      });
      return;
    }

    let child;
    try {
      child = useShell
        ? spawn(check.command, {
            cwd: workDir,
            shell: true,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawn(check.command, check.args, {
            cwd: workDir,
            shell: false,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
    } catch (err) {
      resolve({
        id: check.id,
        name: check.name,
        passed: false,
        exitCode: -1,
        timedOut: false,
        durationMs: Date.now() - startTime,
        summary: `[FAIL] ${check.name} — 进程启动失败`,
        failureDigest: err.message,
      });
      return;
    }

    let stdoutBuf = '';
    let stderrBuf = '';
    let capturedBytes = 0;
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, check.timeoutMs);

    const appendChunk = (target, chunk) => {
      if (capturedBytes >= MAX_CAPTURE_BYTES) return target;
      const text = chunk.toString('utf8');
      const remaining = MAX_CAPTURE_BYTES - capturedBytes;
      const slice = Buffer.byteLength(text, 'utf8') > remaining ? text.slice(0, remaining) : text;
      capturedBytes += Buffer.byteLength(slice, 'utf8');
      return target + slice;
    };

    child.stdout?.on('data', (chunk) => {
      stdoutBuf = appendChunk(stdoutBuf, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderrBuf = appendChunk(stderrBuf, chunk);
    });

    const finalize = (exitCode, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - startTime;

      if (!spawnError && !timedOut && exitCode === 0) {
        // 通过项严格折叠为 1 行，不回传冗余构建日志
        resolve({
          id: check.id,
          name: check.name,
          passed: true,
          exitCode: 0,
          durationMs,
          summary: formatPassOneLiner(check.name, durationMs, `${stdoutBuf}\n${stderrBuf}`),
        });
        return;
      }

      const reason = spawnError
        ? `启动失败: ${spawnError.message}`
        : timedOut
          ? `超时（>${check.timeoutMs}ms）已强制终止`
          : `退出码 ${exitCode}`;

      resolve({
        id: check.id,
        name: check.name,
        passed: false,
        exitCode: exitCode ?? -1,
        timedOut,
        durationMs,
        summary: `[FAIL] ${check.name} (${durationMs}ms) — ${reason}`,
        failureDigest: spawnError
          ? spawnError.message
          : extractFailureDigest(stdoutBuf, stderrBuf),
      });
    };

    child.on('error', (err) => finalize(-1, err));
    child.on('close', (code) => finalize(code, null));
  });
}

/**
 * 并发池调度器，保持返回顺序与输入 checks 一致。
 *
 * @template T, R
 * @param {T[]} items - 待执行数组
 * @param {number} limit - 并发数
 * @param {(item: T, idx: number) => Promise<R>} worker - 执行器
 * @returns {Promise<R[]>}
 */
async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  async function next() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

/**
 * run_checks 工具主入口。
 *
 * @param {Record<string, unknown>} args - 工具入参
 * @returns {Promise<object>} 结构化并发检查报告
 */
export async function executeRunChecks(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENTS', message: '参数必须为 JSON 对象。' },
    };
  }

  if (!Array.isArray(args.checks) || args.checks.length === 0 || args.checks.length > MAX_CHECKS) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENTS',
        message: `checks 必须为 1~${MAX_CHECKS} 项的非空数组。`,
      },
    };
  }

  const concurrency = args.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CHECKS) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENTS', message: `concurrency 必须为 1~${MAX_CHECKS} 的整数。` },
    };
  }

  const defaultTimeoutMs = args.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (
    !Number.isInteger(defaultTimeoutMs) ||
    defaultTimeoutMs < MIN_TIMEOUT_MS ||
    defaultTimeoutMs > MAX_TIMEOUT_MS
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENTS',
        message: `defaultTimeoutMs 必须为 ${MIN_TIMEOUT_MS}~${MAX_TIMEOUT_MS} 的整数。`,
      },
    };
  }

  const baseDir = path.resolve(typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : process.cwd());
  const normalized = [];
  const details = [];

  for (let i = 0; i < args.checks.length; i += 1) {
    const raw = args.checks[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      details.push(`checks[${i}] 必须为对象。`);
      continue;
    }
    if (typeof raw.command !== 'string' || !raw.command.trim()) {
      details.push(`checks[${i}].command 必须为非空字符串。`);
      continue;
    }
    if (raw.args !== undefined && (!Array.isArray(raw.args) || !raw.args.every((a) => typeof a === 'string'))) {
      details.push(`checks[${i}].args 必须为字符串数组。`);
      continue;
    }
    const timeoutMs = raw.timeoutMs ?? defaultTimeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
      details.push(`checks[${i}].timeoutMs 必须为 ${MIN_TIMEOUT_MS}~${MAX_TIMEOUT_MS} 的整数。`);
      continue;
    }

    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `c${i + 1}`;
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
    normalized.push({
      id,
      name,
      command: raw.command.trim(),
      args: raw.args,
      cwd: typeof raw.cwd === 'string' ? raw.cwd.trim() : '',
      timeoutMs,
    });
  }

  if (details.length > 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENTS', message: '存在无效的检查命令参数，已熔断执行。', details },
    };
  }

  const batchStart = Date.now();
  const results = await runWithConcurrency(normalized, concurrency, (check) =>
    executeSingleCheck(check, baseDir)
  );
  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;

  return {
    ok: failedCount === 0,
    totalChecks: results.length,
    passed: passedCount,
    failed: failedCount,
    totalDurationMs: Date.now() - batchStart,
    results,
  };
}
