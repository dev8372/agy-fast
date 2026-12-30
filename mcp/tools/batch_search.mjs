/**
 * @file mcp/tools/batch_search.mjs
 * @description
 * 模块职责：
 *   提供合批文本/正则搜索工具（batch_search），单次调用支持 1~20 条查询并发执行，
 *   显著减少大模型多关键词探索时的工具往返次数。
 *
 * 输入（args）：
 *   - queries: Array<string | { id?, pattern, path?, glob?, isRegex?, caseSensitive?, maxMatches? }>（必填，1~20 条）
 *   - cwd: string（可选，默认 process.cwd()）
 *   - maxMatchesPerQuery: number（可选，1~200，默认 50）
 *   - maxBytesPerQuery: number（可选，512~32768，默认 8192）
 *   - engine: 'auto' | 'rg' | 'node'（可选，默认 'auto'）
 *
 * 输出：
 *   结构化 JSON 对象，包含实际执行引擎（rg/node）、汇总计数以及每条查询的命中列表、
 *   是否截断（truncated）与单条局部错误信息（不因单条正则错误拖垮整批查询）。
 *
 * 核心设计思路与边界条件：
 *   1. rg 优先 + Node 自动回退策略：
 *      本地存在 ripgrep（rg）时，性能比纯 JS 遍历高一个数量级且原生支持 .gitignore；
 *      但为了保证插件“开箱即用、零外部硬依赖”，首次调用时探测 rg 可用性并缓存结果，
 *      若系统未安装 rg 则无缝回退到基于 Node.js fs/promises 的异步遍历 + 正则引擎。
 *   2. 体积硬限流：
 *      单行（如压缩后的 minified JS）可能高达数十 KB，因此同时对单行文本长度、单条查询
 *      命中条数（maxMatches）以及单条结果总字节数（maxBytesPerQuery）做三重熔断，
 *      达到上限后立刻终止该查询（rg 路径直接 kill 子进程），防止上下文窗口被撑爆。
 *   3. 路径越界防护：
 *      所有查询子路径必须位于 cwd 内，拒绝通过 `..` 穿越读取工作区外文件。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

/** 默认跳过的噪声目录，既减少 IO 也避免搜索第三方依赖或构建产物 */
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.venv',
  'venv',
  '.cache',
  '.next',
  'coverage',
]);

/** 单次合批允许的最大查询数量 */
const MAX_QUERIES = 20;
/** 单条查询默认及最大命中数 */
const DEFAULT_MAX_MATCHES = 50;
const HARD_MAX_MATCHES = 200;
/** 单条查询结果默认及最大字节体积 */
const DEFAULT_MAX_BYTES = 8192;
const MIN_MAX_BYTES = 512;
const HARD_MAX_BYTES = 32768;
/** 单行文本截断长度，避免单行压缩代码占满配额 */
const MAX_LINE_CHARS = 300;
/** Node 回退扫描时跳过的单文件体积上限（2MB），防止误读超大二进制或日志文件 */
const MAX_NODE_FILE_BYTES = 2 * 1024 * 1024;
/** 并发执行查询的最大并发度，防止瞬时拉起过多 rg 子进程 */
const SEARCH_CONCURRENCY = 6;

/** 缓存本机 rg 可用性探测结果（null 表示尚未探测） */
let cachedRgAvailable = null;

/**
 * 暴露给 MCP `tools/list` 的工具定义。
 */
export const toolDefinition = {
  name: 'batch_search',
  description:
    '批量执行最多 20 条文本或正则搜索。自动优先调用本地 ripgrep (rg)，未安装时无缝回退至纯 Node.js 异步遍历，并对单条结果条数与字节体积做熔断限制。',
  inputSchema: {
    type: 'object',
    properties: {
      queries: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_QUERIES,
        description: '查询列表（1~20 条），元素可为字符串或查询配置对象。',
        items: {
          oneOf: [
            { type: 'string' },
            {
              type: 'object',
              properties: {
                id: { type: 'string', description: '可选查询标识，便于结果对齐。' },
                pattern: { type: 'string', description: '搜索关键词或正则表达式。' },
                path: { type: 'string', description: '相对于 cwd 的子目录或单文件路径。' },
                glob: { type: 'string', description: '文件过滤 glob（如 "*.mjs" 或 "src/**/*.ts"）。' },
                isRegex: { type: 'boolean', description: '是否作为正则表达式匹配，默认 false（字面量）。' },
                caseSensitive: { type: 'boolean', description: '是否区分大小写，默认 false。' },
                maxMatches: { type: 'integer', minimum: 1, maximum: HARD_MAX_MATCHES },
              },
              required: ['pattern'],
            },
          ],
        },
      },
      cwd: { type: 'string', description: '搜索基准目录，默认当前进程工作目录。' },
      maxMatchesPerQuery: {
        type: 'integer',
        minimum: 1,
        maximum: HARD_MAX_MATCHES,
        description: '单条查询最大命中条数（默认 50，上限 200）。',
      },
      maxBytesPerQuery: {
        type: 'integer',
        minimum: MIN_MAX_BYTES,
        maximum: HARD_MAX_BYTES,
        description: '单条查询结果最大字节体积（默认 8192，上限 32768）。',
      },
      engine: {
        type: 'string',
        enum: ['auto', 'rg', 'node'],
        description: '执行引擎选择：auto（默认优先 rg）、rg 或 node。',
      },
    },
    required: ['queries'],
  },
};

/**
 * 探测本机 PATH 中是否可用 ripgrep（rg），结果在进程生命周期内缓存。
 * 为什么缓存：单次批量搜索可能包含 20 条查询，缓存可避免重复 fork 探测进程。
 *
 * @returns {boolean} 是否检测到可用的 rg 命令
 */
function isRgAvailable() {
  if (cachedRgAvailable !== null) {
    return cachedRgAvailable;
  }
  try {
    const res = spawnSync('rg', ['--version'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 3000,
    });
    cachedRgAvailable = !res.error && res.status === 0;
  } catch {
    cachedRgAvailable = false;
  }
  return cachedRgAvailable;
}

/**
 * 校验并解析位于 baseDir 之内的安全路径，防止 `..` 目录穿越。
 *
 * @param {string} baseDir - 已解析的绝对基准目录
 * @param {string} [subPath] - 可选相对子路径
 * @returns {{ ok: true, targetPath: string } | { ok: false, error: string }}
 */
function resolveSafeSubPath(baseDir, subPath) {
  if (!subPath || subPath === '.') {
    return { ok: true, targetPath: baseDir };
  }
  const targetPath = path.resolve(baseDir, subPath);
  const rel = path.relative(baseDir, targetPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, error: `路径 "${subPath}" 超出基准工作目录范围，已拒绝访问。` };
  }
  return { ok: true, targetPath };
}

/**
 * 将简易 glob 模式转换为正则表达式（零依赖实现，支持 `**`、`*`、`?`）。
 * 为什么自定义转换：保持零第三方依赖，不引入 minimatch/picomatch。
 *
 * @param {string} globPattern - 如 "*.mjs" 或 "mcp/**\/*.mjs"
 * @returns {RegExp}
 */
function globToRegExp(globPattern) {
  const normalized = globPattern.replace(/\\/g, '/').trim();
  const hasSlash = normalized.includes('/');
  let regexStr = '';

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        // 匹配任意层级目录
        if (normalized[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 2;
        } else {
          regexStr += '.*';
          i += 1;
        }
      } else {
        regexStr += '[^/]*';
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }

  // 不含路径分隔符的 glob（例如 "*.mjs"）既匹配根目录文件，也匹配子目录文件名
  const anchored = hasSlash ? `^${regexStr}$` : `(?:^|/)${regexStr}$`;
  return new RegExp(anchored, 'i');
}

/**
 * 转义正则表达式特殊字符，用于字面量搜索模式。
 *
 * @param {string} literal - 原始字面量文本
 * @returns {string}
 */
function escapeRegExp(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 裁剪单行命中文本，去掉行尾换行并防止超长单行撑爆结果体积。
 *
 * @param {string} lineText - 原始行内容
 * @returns {string}
 */
function formatLineSnippet(lineText) {
  const clean = lineText.replace(/\r?\n$/, '');
  if (clean.length <= MAX_LINE_CHARS) {
    return clean;
  }
  return `${clean.slice(0, MAX_LINE_CHARS)}…[truncated]`;
}

/**
 * 规范化单个查询对象并做参数合法性校验。
 *
 * @param {unknown} raw - 用户传入的单条查询项
 * @param {number} index - 查询在数组中的索引
 * @param {number} defaultMaxMatches - 默认单条最大命中数
 * @returns {{ ok: true, query: object } | { ok: false, error: string }}
 */
function normalizeQuery(raw, index, defaultMaxMatches) {
  if (typeof raw === 'string') {
    if (!raw.length) {
      return { ok: false, error: `queries[${index}] 不能为空字符串。` };
    }
    return {
      ok: true,
      query: {
        id: `q${index + 1}`,
        pattern: raw,
        path: '.',
        glob: '',
        isRegex: false,
        caseSensitive: false,
        maxMatches: defaultMaxMatches,
      },
    };
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: `queries[${index}] 必须为字符串或对象。` };
  }

  if (typeof raw.pattern !== 'string' || raw.pattern.length === 0) {
    return { ok: false, error: `queries[${index}].pattern 必须为非空字符串。` };
  }

  let maxMatches = defaultMaxMatches;
  if (raw.maxMatches !== undefined) {
    if (!Number.isInteger(raw.maxMatches) || raw.maxMatches < 1 || raw.maxMatches > HARD_MAX_MATCHES) {
      return {
        ok: false,
        error: `queries[${index}].maxMatches 必须为 1~${HARD_MAX_MATCHES} 的整数。`,
      };
    }
    maxMatches = raw.maxMatches;
  }

  return {
    ok: true,
    query: {
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `q${index + 1}`,
      pattern: raw.pattern,
      path: typeof raw.path === 'string' && raw.path.trim() ? raw.path.trim() : '.',
      glob: typeof raw.glob === 'string' ? raw.glob.trim() : '',
      isRegex: Boolean(raw.isRegex),
      caseSensitive: Boolean(raw.caseSensitive),
      maxMatches,
    },
  };
}

/**
 * 使用本地 ripgrep (`rg --json`) 执行单条查询，并在触达条数或字节上限时立刻终止子进程。
 *
 * @param {object} query - 规范化后的查询配置
 * @param {string} baseDir - 基准目录
 * @param {string} targetPath - 已校验安全的搜索目标路径
 * @param {number} maxBytes - 单条结果字节上限
 * @returns {Promise<object>}
 */
function runSingleQueryWithRg(query, baseDir, targetPath, maxBytes) {
  return new Promise((resolve) => {
    const args = [
      '--json',
      '--no-heading',
      '--line-number',
      '--column',
      '--color=never',
    ];

    if (!query.isRegex) {
      args.push('--fixed-strings');
    }
    args.push(query.caseSensitive ? '--case-sensitive' : '--ignore-case');

    // 显式排除常见高噪声目录（即使目标目录不是 Git 仓库也生效）
    for (const dir of IGNORED_DIRS) {
      args.push('--glob', `!**/${dir}/**`);
    }
    if (query.glob) {
      args.push('--glob', query.glob);
    }

    args.push('--', query.pattern, targetPath);

    const child = spawn('rg', args, {
      cwd: baseDir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const matches = [];
    let usedBytes = 0;
    let truncated = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;

    const finish = (errorMsg) => {
      if (settled) return;
      settled = true;
      const result = {
        id: query.id,
        pattern: query.pattern,
        count: matches.length,
        truncated,
        matches,
      };
      if (errorMsg) {
        result.error = errorMsg;
      }
      resolve(result);
    };

    const stopEarly = () => {
      truncated = true;
      try {
        child.kill();
      } catch {
        // 进程已退出时忽略 kill 错误
      }
    };

    child.stdout.on('data', (chunk) => {
      if (truncated) return;
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';

      for (const line of lines) {
        if (!line.trim()) continue;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          continue;
        }
        if (evt.type !== 'match' || !evt.data) continue;

        const rawFile = evt.data.path?.text ?? '';
        const relFile = path.isAbsolute(rawFile)
          ? path.relative(baseDir, rawFile)
          : rawFile;
        const firstSub = Array.isArray(evt.data.submatches) ? evt.data.submatches[0] : null;
        const item = {
          file: relFile.replace(/\\/g, '/'),
          line: evt.data.line_number ?? 1,
          column: (firstSub?.start ?? 0) + 1,
          text: formatLineSnippet(evt.data.lines?.text ?? ''),
        };

        const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
        if (matches.length >= query.maxMatches || usedBytes + itemBytes > maxBytes) {
          stopEarly();
          return;
        }
        matches.push(item);
        usedBytes += itemBytes;
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 1024) {
        stderrBuf += chunk.toString('utf8');
      }
    });

    child.on('error', (err) => {
      finish(`rg 启动失败: ${err.message}`);
    });

    child.on('close', (code) => {
      // rg 退出码约定：0=有命中，1=无命中，2=发生错误（如非法正则或路径不存在）
      if (!truncated && code !== 0 && code !== 1) {
        finish(stderrBuf.trim() || `rg 异常退出（code=${code}）`);
        return;
      }
      finish(null);
    });
  });
}

/**
 * 收集目标路径下的待扫描文件列表（Node 回退路径使用）。
 * 自动跳过忽略目录、符号链接循环，并支持 glob 过滤。
 *
 * @param {string} baseDir - 基准目录
 * @param {string} targetPath - 目标文件或目录
 * @param {RegExp | null} globRegex - 可选 glob 正则
 * @returns {Promise<string[]>}
 */
async function collectFilesForNodeSearch(baseDir, targetPath, globRegex) {
  const stat = await fs.stat(targetPath);
  if (stat.isFile()) {
    const rel = path.relative(baseDir, targetPath).replace(/\\/g, '/');
    if (globRegex && !globRegex.test(rel)) {
      return [];
    }
    return [targetPath];
  }

  const files = [];
  const stack = [targetPath];

  while (stack.length > 0) {
    const currentDir = stack.pop();
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    // 排序以保证跨平台返回顺序稳定
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (entry.isSymbolicLink()) continue;

      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        stack.push(fullPath);
      } else if (entry.isFile()) {
        const rel = path.relative(baseDir, fullPath).replace(/\\/g, '/');
        if (!globRegex || globRegex.test(rel)) {
          files.push(fullPath);
        }
      }
    }
  }

  return files;
}

/**
 * 纯 Node.js 回退引擎：遍历文件并按行执行正则/字面量匹配。
 * 为什么这样设计：在无 rg 的精简容器或 Windows 裸机环境中仍能提供一致的接口与体积限制。
 *
 * @param {object} query - 规范化后的查询配置
 * @param {string} baseDir - 基准目录
 * @param {string} targetPath - 已校验安全的搜索目标路径
 * @param {number} maxBytes - 单条结果字节上限
 * @returns {Promise<object>}
 */
async function runSingleQueryWithNode(query, baseDir, targetPath, maxBytes) {
  let matcher;
  try {
    const source = query.isRegex ? query.pattern : escapeRegExp(query.pattern);
    matcher = new RegExp(source, query.caseSensitive ? '' : 'i');
  } catch (err) {
    return {
      id: query.id,
      pattern: query.pattern,
      count: 0,
      truncated: false,
      matches: [],
      error: `正则表达式语法无效: ${err.message}`,
    };
  }

  let files;
  try {
    const globRegex = query.glob ? globToRegExp(query.glob) : null;
    files = await collectFilesForNodeSearch(baseDir, targetPath, globRegex);
  } catch (err) {
    return {
      id: query.id,
      pattern: query.pattern,
      count: 0,
      truncated: false,
      matches: [],
      error: `无法访问目标路径 "${query.path}": ${err.message}`,
    };
  }

  const matches = [];
  let usedBytes = 0;
  let truncated = false;

  for (const filePath of files) {
    if (truncated) break;

    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch {
      continue;
    }
    // 跳过超大文件与空文件，避免读取二进制大包拖慢响应
    if (stat.size === 0 || stat.size > MAX_NODE_FILE_BYTES) continue;

    let buffer;
    try {
      buffer = await fs.readFile(filePath);
    } catch {
      continue;
    }

    // 快速二进制探测：检查前 4KB 是否包含 NUL 字节，若是则视为二进制文件直接跳过
    const probeLen = Math.min(buffer.length, 4096);
    if (buffer.subarray(0, probeLen).includes(0)) {
      continue;
    }

    const content = buffer.toString('utf8');
    const lines = content.split(/\r?\n/);
    const relFile = path.relative(baseDir, filePath).replace(/\\/g, '/');

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const lineText = lines[lineIdx];
      const hit = matcher.exec(lineText);
      if (!hit) continue;

      const item = {
        file: relFile,
        line: lineIdx + 1,
        column: hit.index + 1,
        text: formatLineSnippet(lineText),
      };

      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
      if (matches.length >= query.maxMatches || usedBytes + itemBytes > maxBytes) {
        truncated = true;
        break;
      }

      matches.push(item);
      usedBytes += itemBytes;
    }
  }

  return {
    id: query.id,
    pattern: query.pattern,
    count: matches.length,
    truncated,
    matches,
  };
}

/**
 * 带并发上限的异步任务执行器（按原始顺序返回结果）。
 *
 * @template T, R
 * @param {T[]} items - 待处理任务数组
 * @param {number} limit - 最大并发数
 * @param {(item: T, index: number) => Promise<R>} worker - 单个任务执行函数
 * @returns {Promise<R[]>}
 */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  async function next() {
    while (cursor < items.length) {
      const current = cursor;
      cursor += 1;
      results[current] = await worker(items[current], current);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

/**
 * batch_search 工具主入口。
 *
 * @param {Record<string, unknown>} args - 工具入参
 * @returns {Promise<object>} 结构化搜索结果或错误对象
 */
export async function executeBatchSearch(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENTS', message: '参数必须为 JSON 对象。' },
    };
  }

  if (!Array.isArray(args.queries) || args.queries.length === 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENTS', message: 'queries 必须为非空数组（1~20 条）。' },
    };
  }

  if (args.queries.length > MAX_QUERIES) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENTS',
        message: `queries 数量超限：当前 ${args.queries.length} 条，最多允许 ${MAX_QUERIES} 条。`,
      },
    };
  }

  const maxMatchesPerQuery = args.maxMatchesPerQuery ?? DEFAULT_MAX_MATCHES;
  if (
    !Number.isInteger(maxMatchesPerQuery) ||
    maxMatchesPerQuery < 1 ||
    maxMatchesPerQuery > HARD_MAX_MATCHES
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENTS',
        message: `maxMatchesPerQuery 必须为 1~${HARD_MAX_MATCHES} 的整数。`,
      },
    };
  }

  const maxBytesPerQuery = args.maxBytesPerQuery ?? DEFAULT_MAX_BYTES;
  if (
    !Number.isInteger(maxBytesPerQuery) ||
    maxBytesPerQuery < MIN_MAX_BYTES ||
    maxBytesPerQuery > HARD_MAX_BYTES
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENTS',
        message: `maxBytesPerQuery 必须为 ${MIN_MAX_BYTES}~${HARD_MAX_BYTES} 的整数。`,
      },
    };
  }

  const requestedEngine = args.engine ?? 'auto';
  if (!['auto', 'rg', 'node'].includes(requestedEngine)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENTS', message: 'engine 仅支持 auto、rg 或 node。' },
    };
  }

  const baseDir = path.resolve(typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : process.cwd());
  try {
    const stat = await fs.stat(baseDir);
    if (!stat.isDirectory()) {
      return {
        ok: false,
        error: { code: 'INVALID_CWD', message: 'cwd 必须指向已存在的目录。' },
      };
    }
  } catch (err) {
    return {
      ok: false,
      error: { code: 'INVALID_CWD', message: `无法访问 cwd 目录: ${err.message}` },
    };
  }

  // 逐条校验查询参数，发现结构损坏立刻熔断
  const normalizedQueries = [];
  const validationErrors = [];
  for (let i = 0; i < args.queries.length; i += 1) {
    const parsed = normalizeQuery(args.queries[i], i, maxMatchesPerQuery);
    if (!parsed.ok) {
      validationErrors.push(parsed.error);
    } else {
      normalizedQueries.push(parsed.query);
    }
  }

  if (validationErrors.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENTS',
        message: '存在损坏的查询参数，已熔断执行。',
        details: validationErrors,
      },
    };
  }

  // 决定最终使用的执行引擎：auto 下优先 rg，无 rg 自动降级到 node
  let activeEngine = 'node';
  let fallbackNote;
  if (requestedEngine === 'rg') {
    if (isRgAvailable()) {
      activeEngine = 'rg';
    } else {
      activeEngine = 'node';
      fallbackNote = '本机未检测到 rg，已自动回退至 Node.js 遍历引擎。';
    }
  } else if (requestedEngine === 'auto') {
    activeEngine = isRgAvailable() ? 'rg' : 'node';
  }

  const results = await mapWithConcurrency(normalizedQueries, SEARCH_CONCURRENCY, async (query) => {
    const safePath = resolveSafeSubPath(baseDir, query.path);
    if (!safePath.ok) {
      return {
        id: query.id,
        pattern: query.pattern,
        count: 0,
        truncated: false,
        matches: [],
        error: safePath.error,
      };
    }

    return activeEngine === 'rg'
      ? runSingleQueryWithRg(query, baseDir, safePath.targetPath, maxBytesPerQuery)
      : runSingleQueryWithNode(query, baseDir, safePath.targetPath, maxBytesPerQuery);
  });

  const response = {
    ok: true,
    engine: activeEngine,
    totalQueries: results.length,
    totalMatches: results.reduce((sum, item) => sum + item.count, 0),
    results,
  };
  if (fallbackNote) {
    response.note = fallbackNote;
  }
  return response;
}
