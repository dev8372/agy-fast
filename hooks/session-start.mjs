#!/usr/bin/env node
/**
 * @file hooks/session-start.mjs
 * @description
 * 模块职责：
 *   Antigravity SessionStart 生命周期钩子脚本。
 *   在会话启动时以 ≤1.5KB（1536 字节 UTF-8）的紧凑体积输出工作区上下文快照，
 *   包含：Git 分支与状态摘要、2 层目录树、package.json 脚本清单，并附带自动过期的本地缓存。
 *
 * 输入输出：
 *   - 协议模式（Antigravity Hook 触发）：
 *     从 stdin 读取 JSON 载荷（如 `{ cwd, workspacePaths, hookEventName }`），
 *     向 stdout 输出严格符合 Antigravity SessionStart protojson 规范的对象：
 *     `{ "injectSteps": [{ "systemMessage": { "systemMessage": "..." } }] }`。
 *   - CLI 调试模式（终端直接执行或传入 `--raw`）：
 *     直接向 stdout 输出纯文本摘要；支持 `--no-cache`、`--local-cache`、`--cwd <dir>`。
 *   - 所有诊断日志严格写入 stderr，避免污染 stdout 协议帧。
 *
 * 核心设计思路与边界条件：
 *   1. 1.5KB 体积硬预算：
 *      SessionStart 注入内容会常驻会话上下文，若不设上限在大型 monorepo 中容易撑爆
 *      初始 prompt。本脚本先对目录树每层条目做限流折叠，再按 UTF-8 字节数安全裁剪，
 *      确保始终 ≤1536 字节。
 *   2. 零项目污染的外部缓存 + 自动清理（GC）：
 *      默认优先使用 Antigravity 注入的 `PLUGIN_DATA` 持久化目录，否则回退至系统临时目录
 *      `os.tmpdir()/agy-fast-session-cache/`，按工作区路径 SHA-256 哈希命名缓存文件，
 *      绝不在业务仓库中残留未跟踪文件（传 `--local-cache` 时才回退工作区 `.agy-fast-cache.json`）。
 *      写入缓存时自动清理超过 7 天的陈旧缓存文件，防止长期运行产生磁盘冗余。
 *   3. 实时性指纹 + 可调 TTL（默认 30 分钟）：
 *      默认缓存 30 分钟（可通过环境变量 `AGY_FAST_CACHE_TTL_MIN` 在 1~1440 分钟间调整），
 *      并并发采集工作区根目录、`package.json`、`.git/HEAD`、`.git/index`、`.git/logs/HEAD`
 *      的 mtime 作为轻量指纹：新增/删除顶层目录、切换分支、暂存/提交或修改 scripts 均会
 *      毫秒级触发失效刷新。
 *   4. 优雅降级：
 *      非 Git 仓库、未安装 git、无 package.json 或缓存目录只读均不报错中断。
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/** 摘要文本硬上限：1.5KB（UTF-8 字节） */
const MAX_SUMMARY_BYTES = 1536;
/** 默认缓存过期时间：30 分钟（毫秒），可通过 AGY_FAST_CACHE_TTL_MIN 覆盖 */
const DEFAULT_CACHE_TTL_MIN = 30;
const MIN_CACHE_TTL_MIN = 1;
const MAX_CACHE_TTL_MIN = 1440;
/** 外部缓存目录中陈旧缓存自动清理阈值：7 天（毫秒） */
const STALE_CACHE_GC_MS = 7 * 24 * 60 * 60 * 1000;
/** 单次 GC 最多扫描的文件数，避免阻塞会话启动 */
const MAX_GC_SCAN_FILES = 100;
/** 兼容模式（--local-cache）下的工作区缓存文件名 */
const LOCAL_CACHE_FILENAME = '.agy-fast-cache.json';
const CACHE_SCHEMA_VERSION = 2;

/** 2 层目录树必须忽略的目录与文件 */
const IGNORED_ENTRIES = new Set([
  'node_modules',
  '.git',
  'dist',
  '.venv',
  '.cache',
  LOCAL_CACHE_FILENAME,
]);

/** 目录树每层展示上限，避免大仓库把预算全部吃掉 */
const MAX_LEVEL1_ENTRIES = 16;
const MAX_LEVEL2_ENTRIES = 8;
/** 单条 package.json 脚本命令最大展示字符数 */
const MAX_SCRIPT_CMD_CHARS = 56;
/** 读取 Hook stdin 的超时保护（毫秒），防止非交互管道挂起 */
const STDIN_READ_TIMEOUT_MS = 150;

/**
 * 仅向 stderr 输出告警/诊断信息，避免破坏 Hook 的 stdout JSON 协议。
 *
 * @param {string} message - 告警消息
 */
function warnStderr(message) {
  process.stderr.write(`[agy-fast:session-start] ${message}\n`);
}

/**
 * 解析缓存有效期（毫秒）：优先读取环境变量 `AGY_FAST_CACHE_TTL_MIN`，非法值回退 30 分钟。
 *
 * @returns {number} TTL（毫秒）
 */
function resolveCacheTtlMs() {
  const raw = process.env.AGY_FAST_CACHE_TTL_MIN;
  if (raw !== undefined && raw.trim() !== '') {
    const minutes = Number(raw);
    if (Number.isFinite(minutes) && minutes >= MIN_CACHE_TTL_MIN && minutes <= MAX_CACHE_TTL_MIN) {
      return Math.round(minutes * 60 * 1000);
    }
  }
  return DEFAULT_CACHE_TTL_MIN * 60 * 1000;
}

/**
 * 解析命令行参数（支持 `--raw`、`--no-cache`、`--local-cache`、`--cwd <dir>`）。
 *
 * @param {string[]} argv - `process.argv.slice(2)`
 * @returns {{ raw: boolean, noCache: boolean, localCache: boolean, cliCwd: string }}
 */
function parseCliArgs(argv) {
  let raw = false;
  let noCache = false;
  let localCache = false;
  let cliCwd = '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--raw') {
      raw = true;
    } else if (arg === '--no-cache') {
      noCache = true;
    } else if (arg === '--local-cache') {
      localCache = true;
    } else if (arg === '--cwd' && argv[i + 1]) {
      cliCwd = argv[i + 1];
      i += 1;
    }
  }
  return { raw, noCache, localCache, cliCwd };
}

/**
 * 解析当前工作区对应的缓存文件路径与外部缓存目录。
 * 为什么默认不写入工作区根目录：全局挂载插件后，在其他仓库写入 `.agy-fast-cache.json`
 * 会产生 `git status` 未跟踪噪声；优先放入 `PLUGIN_DATA` 或系统临时目录可实现零项目污染。
 *
 * @param {string} workDir - 工作区绝对路径
 * @param {boolean} useLocalCache - 是否显式要求写入工作区目录
 * @returns {{ cachePath: string, gcDir: string | null }}
 */
function resolveCacheLocation(workDir, useLocalCache) {
  if (useLocalCache) {
    return {
      cachePath: path.join(workDir, LOCAL_CACHE_FILENAME),
      gcDir: null,
    };
  }

  const pluginData = typeof process.env.PLUGIN_DATA === 'string' ? process.env.PLUGIN_DATA.trim() : '';
  const cacheDir = pluginData
    ? path.join(pluginData, 'session-cache')
    : path.join(os.tmpdir(), 'agy-fast-session-cache');

  // Windows 路径大小写不敏感，统一规范后再计算哈希，避免同一项目产生多份缓存
  const normalizedKey = process.platform === 'win32' ? workDir.toLowerCase() : workDir;
  const hash = crypto.createHash('sha256').update(normalizedKey).digest('hex').slice(0, 16);
  return {
    cachePath: path.join(cacheDir, `${hash}.json`),
    gcDir: cacheDir,
  };
}

/**
 * 非阻塞读取 stdin 中的 Hook JSON 载荷（若 stdin 为 TTY 或超时则返回 null）。
 *
 * @returns {Promise<Record<string, unknown> | null>}
 */
function readHookStdinPayload() {
  if (process.stdin.isTTY) {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    let rawData = '';
    let settled = false;

    const finish = (text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
      try {
        process.stdin.pause();
      } catch {
        // 忽略 pause 异常
      }

      const trimmed = text.trim();
      if (!trimmed) {
        resolve(null);
        return;
      }
      try {
        const parsed = JSON.parse(trimmed);
        resolve(parsed && typeof parsed === 'object' ? parsed : null);
      } catch {
        resolve(null);
      }
    };

    const onData = (chunk) => {
      rawData += chunk.toString('utf8');
    };
    const onEnd = () => finish(rawData);
    const onError = () => finish('');

    const timer = setTimeout(() => finish(rawData), STDIN_READ_TIMEOUT_MS);
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
    process.stdin.resume();
  });
}

/**
 * 读取指定路径的 mtimeMs（不存在时返回 0），用于低成本构建缓存指纹。
 *
 * @param {string} targetPath - 文件或目录绝对路径
 * @returns {Promise<number>}
 */
async function safeMtimeMs(targetPath) {
  try {
    const st = await fs.stat(targetPath);
    return Math.floor(st.mtimeMs);
  } catch {
    return 0;
  }
}

/**
 * 生成轻量实时指纹：跟踪顶层目录增删、package.json 修改与 Git 分支/暂存/提交变更。
 * 为什么纳入工作区根目录与 `.git/logs/HEAD`：仅 5 次并发 stat（<1ms），即可覆盖
 * 绝大多数会导致 2 层目录树或 Git 状态过期的操作，避免等待 TTL 到期。
 *
 * @param {string} workDir - 工作区绝对路径
 * @returns {Promise<string>}
 */
async function computeFingerprint(workDir) {
  const [rootDirMtime, pkgMtime, gitHeadMtime, gitIndexMtime, gitLogsHeadMtime] = await Promise.all([
    safeMtimeMs(workDir),
    safeMtimeMs(path.join(workDir, 'package.json')),
    safeMtimeMs(path.join(workDir, '.git', 'HEAD')),
    safeMtimeMs(path.join(workDir, '.git', 'index')),
    safeMtimeMs(path.join(workDir, '.git', 'logs', 'HEAD')),
  ]);
  return `v${CACHE_SCHEMA_VERSION}:${rootDirMtime}:${pkgMtime}:${gitHeadMtime}:${gitIndexMtime}:${gitLogsHeadMtime}`;
}

/**
 * 尝试读取未过期的本地缓存摘要。
 *
 * @param {string} cachePath - 缓存文件路径
 * @param {string} workDir - 当前工作区路径
 * @param {string} fingerprint - 当前轻量指纹
 * @returns {Promise<string | null>} 命中时返回摘要文本，否则返回 null
 */
async function readValidCache(cachePath, workDir, fingerprint) {
  try {
    const raw = await fs.readFile(cachePath, 'utf8');
    const data = JSON.parse(raw);
    if (
      data &&
      data.version === CACHE_SCHEMA_VERSION &&
      data.cwd === workDir &&
      data.fingerprint === fingerprint &&
      typeof data.expiresAt === 'number' &&
      Date.now() < data.expiresAt &&
      typeof data.summary === 'string' &&
      data.summary.length > 0
    ) {
      return data.summary;
    }
  } catch {
    // 缓存不存在或损坏时静默回退重新生成
  }
  return null;
}

/**
 * 清理外部缓存目录中超过 7 天未更新的过期缓存文件，防止长期积累磁盘冗余。
 *
 * @param {string} gcDir - 外部缓存目录绝对路径
 * @param {string} currentCachePath - 本次刚写入的缓存文件路径（跳过清理）
 * @returns {Promise<void>}
 */
async function pruneStaleCacheFiles(gcDir, currentCachePath) {
  let entries;
  try {
    entries = await fs.readdir(gcDir, { withFileTypes: true });
  } catch {
    return;
  }

  const now = Date.now();
  let scanned = 0;

  for (const entry of entries) {
    if (scanned >= MAX_GC_SCAN_FILES) break;
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    scanned += 1;

    const fullPath = path.join(gcDir, entry.name);
    if (fullPath === currentCachePath) continue;

    try {
      const st = await fs.stat(fullPath);
      if (now - st.mtimeMs > STALE_CACHE_GC_MS) {
        await fs.unlink(fullPath);
      }
    } catch {
      // 并发删除或权限异常时静默跳过
    }
  }
}

/**
 * 写入本地缓存文件并按需触发陈旧缓存清理（失败时仅记 stderr 告警，不影响主流程）。
 *
 * @param {string} cachePath - 缓存文件路径
 * @param {string | null} gcDir - 外部缓存目录（null 表示不执行目录级 GC）
 * @param {string} workDir - 工作区路径
 * @param {string} fingerprint - 轻量指纹
 * @param {string} summary - 最终生成的摘要文本
 * @param {number} ttlMs - 缓存有效期（毫秒）
 * @returns {Promise<void>}
 */
async function writeCache(cachePath, gcDir, workDir, fingerprint, summary, ttlMs) {
  const now = Date.now();
  const payload = {
    version: CACHE_SCHEMA_VERSION,
    cwd: workDir,
    fingerprint,
    createdAt: now,
    expiresAt: now + ttlMs,
    summary,
  };
  try {
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(cachePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    if (gcDir) {
      await pruneStaleCacheFiles(gcDir, cachePath);
    }
  } catch (err) {
    warnStderr(`跳过写入缓存文件（目录可能只读）: ${err.message}`);
  }
}

/**
 * 安全执行只读 git 子命令。
 *
 * @param {string[]} args - git 参数
 * @param {string} cwd - 工作目录
 * @returns {string | null}
 */
function runGit(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2500,
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

/**
 * 采集 Git 分支与工作区变更计数摘要。
 *
 * @param {string} workDir - 工作区路径
 * @returns {string}
 */
function collectGitSummary(workDir) {
  const inside = runGit(['rev-parse', '--is-inside-work-tree'], workDir);
  if (inside !== 'true') {
    return 'not a git repository';
  }

  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], workDir) || 'unknown';
  const shortSha = runGit(['rev-parse', '--short', 'HEAD'], workDir) || 'no-commits';
  const porcelain = runGit(['status', '--porcelain=v1', '-b'], workDir);

  if (porcelain === null) {
    return `${branch} (${shortSha})`;
  }

  const lines = porcelain.split(/\r?\n/).filter(Boolean);
  let aheadBehind = '';
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;

  for (const line of lines) {
    if (line.startsWith('## ')) {
      const m = /\[([^\]]+)\]/.exec(line);
      if (m) aheadBehind = ` [${m[1]}]`;
      continue;
    }
    if (line.startsWith('??')) {
      untracked += 1;
      continue;
    }
    const x = line[0];
    const y = line[1];
    if (x && x !== ' ') staged += 1;
    if (y && y !== ' ') unstaged += 1;
  }

  const statePart =
    staged === 0 && unstaged === 0 && untracked === 0
      ? 'clean'
      : `staged:${staged} modified:${unstaged} untracked:${untracked}`;

  return `${branch}@${shortSha}${aheadBehind} | ${statePart}`;
}

/**
 * 生成 2 层紧凑目录树（忽略 node_modules/.git/dist/.venv 等高噪声目录）。
 *
 * @param {string} workDir - 工作区路径
 * @returns {Promise<string[]>}
 */
async function collectTwoLevelTree(workDir) {
  let rootEntries;
  try {
    rootEntries = await fs.readdir(workDir, { withFileTypes: true });
  } catch {
    return ['(unreadable directory)'];
  }

  const filteredRoot = rootEntries
    .filter((e) => !IGNORED_ENTRIES.has(e.name))
    .sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

  if (filteredRoot.length === 0) {
    return ['(empty directory)'];
  }

  const lines = [];
  const visibleRoot = filteredRoot.slice(0, MAX_LEVEL1_ENTRIES);

  for (const entry of visibleRoot) {
    if (entry.isDirectory()) {
      lines.push(`${entry.name}/`);
      let children;
      try {
        children = await fs.readdir(path.join(workDir, entry.name), { withFileTypes: true });
      } catch {
        continue;
      }
      const filteredChildren = children
        .filter((c) => !IGNORED_ENTRIES.has(c.name))
        .sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
          return a.name.localeCompare(b.name);
        });

      const visibleChildren = filteredChildren.slice(0, MAX_LEVEL2_ENTRIES);
      for (const child of visibleChildren) {
        lines.push(`  ${child.name}${child.isDirectory() ? '/' : ''}`);
      }
      if (filteredChildren.length > visibleChildren.length) {
        lines.push(`  ... (+${filteredChildren.length - visibleChildren.length} more)`);
      }
    } else {
      lines.push(entry.name);
    }
  }

  if (filteredRoot.length > visibleRoot.length) {
    lines.push(`... (+${filteredRoot.length - visibleRoot.length} more at root)`);
  }

  return lines;
}

/**
 * 提取工作区 `package.json` 的 scripts 清单。
 *
 * @param {string} workDir - 工作区路径
 * @returns {Promise<string[]>}
 */
async function collectPackageScripts(workDir) {
  const pkgPath = path.join(workDir, 'package.json');
  try {
    const raw = await fs.readFile(pkgPath, 'utf8');
    const pkg = JSON.parse(raw);
    if (!pkg || typeof pkg.scripts !== 'object' || !pkg.scripts) {
      return [];
    }
    return Object.entries(pkg.scripts).map(([name, cmd]) => {
      const text = String(cmd).replace(/\s+/g, ' ').trim();
      const compact =
        text.length > MAX_SCRIPT_CMD_CHARS
          ? `${text.slice(0, MAX_SCRIPT_CMD_CHARS - 1)}…`
          : text;
      return `${name}: ${compact}`;
    });
  } catch {
    return [];
  }
}

/**
 * 按字节预算严格裁剪摘要，确保最终 UTF-8 长度始终 ≤ MAX_SUMMARY_BYTES（1536B）。
 *
 * @param {string} text - 原始组装文本
 * @param {number} maxBytes - 最大字节数
 * @returns {string}
 */
function clampToUtf8Bytes(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  const suffix = '\n...[trimmed to 1.5KB budget]';
  const targetBytes = Math.max(64, maxBytes - Buffer.byteLength(suffix, 'utf8'));

  // 按字符二分回退，保证不会切坏多字节 UTF-8 中文字符
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= targetBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return `${text.slice(0, low).trimEnd()}${suffix}`;
}

/**
 * 组装完整会话启动摘要，并控制总字节数在约 1.5KB 以内。
 *
 * @param {string} workDir - 工作区绝对路径
 * @returns {Promise<string>}
 */
async function buildSessionSummary(workDir) {
  const projectName = path.basename(workDir) || 'workspace';
  const gitSummary = collectGitSummary(workDir);
  const [treeLines, scriptLines] = await Promise.all([
    collectTwoLevelTree(workDir),
    collectPackageScripts(workDir),
  ]);

  const scriptsBlock =
    scriptLines.length > 0 ? scriptLines.map((s) => `- ${s}`).join('\n') : '- none';

  // 先预留固定头尾（项目名、Git、scripts）的字节开销，再决定目录树可展示多少行
  const header = `[agy-fast session context]\nProject: ${projectName}\nGit: ${gitSummary}\n`;
  const scriptsSection = `\nScripts:\n${scriptsBlock}`;
  const treeHeader = '\nTree (depth 2):\n';

  const fixedBytes =
    Buffer.byteLength(header, 'utf8') +
    Buffer.byteLength(treeHeader, 'utf8') +
    Buffer.byteLength(scriptsSection, 'utf8') +
    40;

  const treeBudget = Math.max(120, MAX_SUMMARY_BYTES - fixedBytes);
  const keptTree = [];
  let treeUsed = 0;

  for (let i = 0; i < treeLines.length; i += 1) {
    const line = treeLines[i];
    const lineBytes = Buffer.byteLength(`${line}\n`, 'utf8');
    if (treeUsed + lineBytes > treeBudget) {
      const remaining = treeLines.length - i;
      keptTree.push(`... (+${remaining} entries omitted)`);
      break;
    }
    keptTree.push(line);
    treeUsed += lineBytes;
  }

  const assembled = `${header}${treeHeader}${keptTree.join('\n')}${scriptsSection}`;
  return clampToUtf8Bytes(assembled, MAX_SUMMARY_BYTES);
}

/**
 * 脚本主入口。
 */
async function main() {
  const { raw, noCache, localCache, cliCwd } = parseCliArgs(process.argv.slice(2));
  const hookPayload = await readHookStdinPayload();

  // 决定目标工作区：优先 CLI --cwd，其次 Hook 传入的 cwd / workspacePaths[0]，最后 process.cwd()
  let targetDir = process.cwd();
  if (cliCwd) {
    targetDir = path.resolve(cliCwd);
  } else if (hookPayload && typeof hookPayload.cwd === 'string' && hookPayload.cwd.trim()) {
    targetDir = path.resolve(hookPayload.cwd);
  } else if (
    hookPayload &&
    Array.isArray(hookPayload.workspacePaths) &&
    typeof hookPayload.workspacePaths[0] === 'string' &&
    hookPayload.workspacePaths[0].trim()
  ) {
    targetDir = path.resolve(hookPayload.workspacePaths[0]);
  }

  const { cachePath, gcDir } = resolveCacheLocation(targetDir, localCache);
  const fingerprint = await computeFingerprint(targetDir);
  const ttlMs = resolveCacheTtlMs();

  let summary = null;
  if (!noCache) {
    summary = await readValidCache(cachePath, targetDir, fingerprint);
  }

  if (!summary) {
    summary = await buildSessionSummary(targetDir);
    await writeCache(cachePath, gcDir, targetDir, fingerprint, summary, ttlMs);
  }

  // 若来自 Antigravity Hook 协议调用且未指定 --raw，输出严格符合 SessionStart 规范的 JSON
  if (hookPayload && !raw) {
    const hookResult = {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: summary,
          },
        },
      ],
    };
    process.stdout.write(`${JSON.stringify(hookResult)}\n`);
    return;
  }

  // CLI 独立运行模式：直接输出纯文本摘要
  process.stdout.write(`${summary}\n`);
}

main().catch((err) => {
  warnStderr(`执行异常: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
