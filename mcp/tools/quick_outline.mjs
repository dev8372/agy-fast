/**
 * @file mcp/tools/quick_outline.mjs
 * @description
 * 模块职责：
 *   提供快速符号大纲提取与按行号切片读取工具（quick_outline）。
 *   面向 ≥300 行的大文件或多文件探索场景，先用极低开销提取函数/类/章节的起止行号，
 *   再精准按行切片（read_slices）读取目标区间，避免整文件灌入上下文。
 *
 * 输入（args）：
 *   - mode: 'outline' | 'read_slices' | 'both'（可选，默认 'outline'；若仅传 slices 则自动切为 'read_slices'）
 *   - files: Array<string | { path, maxSymbols?, slices?: Array<{ startLine, endLine }> }>（1~20 项）
 *   - path / slices: 单文件调用快捷字段（与 files 二选一）
 *   - cwd: string（可选，默认 process.cwd()）
 *   - maxSliceLines: number（可选，1~500，默认 200）
 *
 * 输出：
 *   每个文件的语言识别结果、总行数、符号大纲列表（kind/name/startLine/endLine/depth）
 *   以及按请求切片返回的带行号文本内容。
 *
 * 核心设计思路与边界条件：
 *   1. 零依赖正则 + 轻量词法块边界扫描：
 *      不引入 Tree-sitter/Babel 等重型 AST 依赖；针对 JS/TS、C/C++ 通过跳过字符串与注释的
 *      大括号深度扫描计算精确 endLine；针对 Python 通过缩进回退计算块结束行；
 *      针对 Markdown 通过跳过代码围栏（```/~~~）与标题层级推导章节结束行。
 *   2. 切片越界与体积保护：
 *      对 startLine/endLine 自动钳制到 [1, totalLines]，并强制执行 maxSliceLines 上限，
 *      超限时截断并标注 truncated: true，防止一次性读出数千行。
 *   3. 路径越界防护：
 *      所有目标文件必须在 cwd 目录内，防止目录穿越。
 */

import fs from 'node:fs/promises';
import path from 'node:path';

/** 单次最多处理文件数 */
const MAX_FILES = 20;
/** 单文件默认与最大符号数 */
const DEFAULT_MAX_SYMBOLS = 200;
const HARD_MAX_SYMBOLS = 500;
/** 单切片默认与最大行数 */
const DEFAULT_MAX_SLICE_LINES = 200;
const HARD_MAX_SLICE_LINES = 500;
/** 单文件体积读取上限（5MB） */
const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** C/C++ 控制流关键字集合，避免将 `if (...) {` 误识别为函数定义 */
const C_CONTROL_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'sizeof',
  'typedef',
  'delete',
]);

/** JS/TS 控制流关键字集合，避免将类内控制流误识别为方法 */
const JS_CONTROL_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'while',
  'switch',
  'catch',
  'finally',
  'do',
  'try',
  'return',
  'throw',
  'new',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
]);

/**
 * 暴露给 MCP `tools/list` 的工具定义。
 */
export const toolDefinition = {
  name: 'quick_outline',
  description:
    '零依赖提取 JS/TS、Python、C/C++、Markdown 的符号大纲（含 1-based 起止行号），并支持 read_slices 按行号精准切片读取（单次最多 20 个文件）。',
  inputSchema: {
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        enum: ['outline', 'read_slices', 'both'],
        description: '执行模式：outline（大纲）、read_slices（仅切片读取）或 both（两者兼得）。',
      },
      files: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_FILES,
        description: '待处理文件列表（1~20 项），支持字符串路径或配置对象。',
        items: {
          oneOf: [
            { type: 'string' },
            {
              type: 'object',
              properties: {
                path: { type: 'string', description: '相对于 cwd 的文件路径。' },
                maxSymbols: { type: 'integer', minimum: 1, maximum: HARD_MAX_SYMBOLS },
                slices: {
                  type: 'array',
                  description: '需要读取的 1-based 闭区间行切片列表。',
                  items: {
                    type: 'object',
                    properties: {
                      startLine: { type: 'integer', minimum: 1 },
                      endLine: { type: 'integer', minimum: 1 },
                    },
                    required: ['startLine', 'endLine'],
                  },
                },
              },
              required: ['path'],
            },
          ],
        },
      },
      path: { type: 'string', description: '单文件快捷路径（与 files 二选一）。' },
      slices: {
        type: 'array',
        description: '配合单文件 path 使用的行切片列表。',
        items: {
          type: 'object',
          properties: {
            startLine: { type: 'integer', minimum: 1 },
            endLine: { type: 'integer', minimum: 1 },
          },
          required: ['startLine', 'endLine'],
        },
      },
      cwd: { type: 'string', description: '基准目录，默认当前进程工作目录。' },
      maxSliceLines: {
        type: 'integer',
        minimum: 1,
        maximum: HARD_MAX_SLICE_LINES,
        description: '单个切片最大返回行数（默认 200，上限 500）。',
      },
    },
  },
};

/**
 * 校验相对路径是否安全落在 baseDir 内部。
 *
 * @param {string} baseDir - 基准目录绝对路径
 * @param {string} filePath - 用户传入的文件路径
 * @returns {{ ok: true, fullPath: string, relPath: string } | { ok: false, error: string }}
 */
function resolveSafeFilePath(baseDir, filePath) {
  const fullPath = path.resolve(baseDir, filePath);
  const rel = path.relative(baseDir, fullPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, error: `路径 "${filePath}" 超出基准目录范围，已拒绝读取。` };
  }
  return { ok: true, fullPath, relPath: rel.replace(/\\/g, '/') };
}

/**
 * 根据文件扩展名推断大纲解析语言。
 *
 * @param {string} filePath - 文件路径
 * @returns {'js' | 'python' | 'cpp' | 'markdown' | 'unknown'}
 */
function detectLanguage(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'].includes(ext)) {
    return 'js';
  }
  if (['.py', '.pyw'].includes(ext)) {
    return 'python';
  }
  if (['.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx'].includes(ext)) {
    return 'cpp';
  }
  if (['.md', '.mdx', '.markdown'].includes(ext)) {
    return 'markdown';
  }
  return 'unknown';
}

/**
 * 从指定起始行向后扫描大括号配对（用于 JS/TS 与 C/C++），返回块的 1-based 结束行号。
 * 为什么用轻量词法状态机：直接用正则找 `}` 很容易被注释或字符串字面量里的 `}` 误导，
 * 状态机跳过单行注释、块注释和字符串引号，可在零依赖前提下保持高准确率。
 *
 * @param {string[]} lines - 按行拆分后的源码数组
 * @param {number} startIndex - 0-based 定义起始行索引
 * @param {boolean} allowTemplateLiteral - 是否识别 JS 模板字符串反引号
 * @returns {number} 1-based 结束行号
 */
function findBraceBlockEndLine(lines, startIndex, allowTemplateLiteral) {
  let depth = 0;
  let foundOpenBrace = false;
  let inBlockComment = false;
  let quote = '';
  // 允许跨行签名（例如参数换行的函数声明）最多向下搜寻 8 行找到开括号
  const maxHeaderLookahead = Math.min(lines.length - 1, startIndex + 8);

  for (let i = startIndex; i < lines.length; i += 1) {
    const line = lines[i];
    let inLineComment = false;

    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      const next = line[j + 1];

      if (inLineComment) break;

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          j += 1;
        }
        continue;
      }

      if (quote) {
        if (ch === '\\') {
          j += 1; // 跳过转义字符
          continue;
        }
        if (ch === quote) {
          quote = '';
        }
        continue;
      }

      if (ch === '/' && next === '/') {
        inLineComment = true;
        break;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        j += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || (allowTemplateLiteral && ch === '`')) {
        quote = ch;
        continue;
      }

      if (ch === '{') {
        depth += 1;
        foundOpenBrace = true;
      } else if (ch === '}') {
        if (foundOpenBrace) {
          depth -= 1;
          if (depth === 0) {
            return i + 1;
          }
        }
      } else if (ch === ';' && !foundOpenBrace) {
        // 尚未遇到 `{` 就遇到分号（如 TS type 别名、函数前向声明），说明是无块语句
        return i + 1;
      }
    }

    // 多行头部内仍未遇到 `{`，按单行或头部截止行返回
    if (!foundOpenBrace && i >= maxHeaderLookahead) {
      return startIndex + 1;
    }
  }

  return foundOpenBrace ? lines.length : startIndex + 1;
}

/**
 * 提取 JS/TS 文件的符号大纲。
 *
 * @param {string[]} lines - 源码行数组
 * @param {number} maxSymbols - 最大符号条数
 * @returns {Array<object>}
 */
function extractJsTsOutline(lines, maxSymbols) {
  const symbols = [];
  let inBlockComment = false;

  const patterns = [
    {
      kind: 'class',
      regex: /^(\s*)(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
    },
    {
      kind: 'interface',
      regex: /^(\s*)(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/,
    },
    {
      kind: 'type',
      regex: /^(\s*)(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/,
    },
    {
      kind: 'enum',
      regex: /^(\s*)(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/,
    },
    {
      kind: 'function',
      regex: /^(\s*)(?:export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*\(/,
    },
    {
      kind: 'arrow_function',
      regex:
        /^(\s*)(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
    },
    {
      // 类方法（缩进至少 2 空格或 1 Tab，且避免匹配控制流关键字）
      kind: 'method',
      regex:
        /^(\s{2,}|\t+)(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?::[^{;]+)?\{/,
    },
  ];

  for (let i = 0; i < lines.length && symbols.length < maxSymbols; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) {
      continue;
    }

    for (const rule of patterns) {
      const m = rule.regex.exec(line);
      if (!m) continue;

      const indent = m[1] || '';
      const name = m[2];
      if (rule.kind === 'method' && JS_CONTROL_KEYWORDS.has(name)) {
        continue;
      }

      const endLine = findBraceBlockEndLine(lines, i, true);
      symbols.push({
        kind: rule.kind,
        name,
        startLine: i + 1,
        endLine,
        depth: indent.replace(/\t/g, '  ').length > 0 ? 1 : 0,
      });
      break;
    }
  }

  return symbols;
}

/**
 * 计算行首缩进宽度（将 Tab 规范为 4 个空格，便于 Python 块结束判定）。
 *
 * @param {string} line - 单行文本
 * @returns {number}
 */
function measureIndent(line) {
  let width = 0;
  for (const ch of line) {
    if (ch === ' ') width += 1;
    else if (ch === '\t') width += 4;
    else break;
  }
  return width;
}

/**
 * 提取 Python 文件的符号大纲（class / def / async def），基于缩进计算起止行号。
 *
 * @param {string[]} lines - 源码行数组
 * @param {number} maxSymbols - 最大符号条数
 * @returns {Array<object>}
 */
function extractPythonOutline(lines, maxSymbols) {
  const symbols = [];
  const defRegex = /^([ \t]*)(?:(async)\s+)?(class|def)\s+([A-Za-z_]\w*)/;

  for (let i = 0; i < lines.length && symbols.length < maxSymbols; i += 1) {
    const line = lines[i];
    const m = defRegex.exec(line);
    if (!m) continue;

    const baseIndent = measureIndent(m[1]);
    const isAsync = Boolean(m[2]);
    const keyword = m[3];
    const name = m[4];

    // 向后查找缩进回到 <= baseIndent 的下一个有效语句行，回退得出块尾行号
    let endLine = i + 1;
    for (let j = i + 1; j < lines.length; j += 1) {
      const nextLine = lines[j];
      const trimmed = nextLine.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }
      const nextIndent = measureIndent(nextLine);
      if (nextIndent <= baseIndent) {
        break;
      }
      endLine = j + 1;
    }

    symbols.push({
      kind: keyword === 'class' ? 'class' : isAsync ? 'async_function' : 'function',
      name,
      startLine: i + 1,
      endLine,
      depth: baseIndent > 0 ? 1 : 0,
    });
  }

  return symbols;
}

/**
 * 提取 C/C++ 文件的符号大纲（namespace / class / struct / enum / #define / 函数定义）。
 *
 * @param {string[]} lines - 源码行数组
 * @param {number} maxSymbols - 最大符号条数
 * @returns {Array<object>}
 */
function extractCppOutline(lines, maxSymbols) {
  const symbols = [];
  let inBlockComment = false;

  const macroRegex = /^\s*#\s*define\s+([A-Za-z_]\w*)/;
  const typeRegex = /^(\s*)(?:template\s*<[^>]*>\s*)?(namespace|class|struct|enum(?:\s+class)?)\s+([A-Za-z_]\w*)/;
  const funcRegex =
    /^(\s*)(?:(?:static|inline|virtual|extern|constexpr|consteval|friend|explicit)\s+)*[A-Za-z_][\w:<>*&\s~]*?\b([A-Za-z_~][\w:~]*)\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept(?:\([^)]*\))?\s*)?(?:override\s*)?(?:final\s*)?\{/;

  for (let i = 0; i < lines.length && symbols.length < maxSymbols; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    if (!trimmed || trimmed.startsWith('//')) continue;

    const macroMatch = macroRegex.exec(line);
    if (macroMatch) {
      // 处理反斜杠续行的多行宏定义
      let endLine = i + 1;
      while (endLine < lines.length && lines[endLine - 1].trimEnd().endsWith('\\')) {
        endLine += 1;
      }
      symbols.push({
        kind: 'macro',
        name: macroMatch[1],
        startLine: i + 1,
        endLine,
        depth: 0,
      });
      continue;
    }

    const typeMatch = typeRegex.exec(line);
    if (typeMatch) {
      const kind = typeMatch[2].replace(/\s+/g, '_');
      const name = typeMatch[3];
      const endLine = findBraceBlockEndLine(lines, i, false);
      symbols.push({
        kind,
        name,
        startLine: i + 1,
        endLine,
        depth: typeMatch[1].length > 0 ? 1 : 0,
      });
      continue;
    }

    const funcMatch = funcRegex.exec(line);
    if (funcMatch) {
      const name = funcMatch[2];
      if (C_CONTROL_KEYWORDS.has(name)) continue;
      const endLine = findBraceBlockEndLine(lines, i, false);
      symbols.push({
        kind: 'function',
        name,
        startLine: i + 1,
        endLine,
        depth: funcMatch[1].length > 0 ? 1 : 0,
      });
    }
  }

  return symbols;
}

/**
 * 提取 Markdown 标题大纲，自动跳过代码围栏内部的 `#` 注释并推导章节结束行。
 *
 * @param {string[]} lines - Markdown 行数组
 * @param {number} maxSymbols - 最大标题条数
 * @returns {Array<object>}
 */
function extractMarkdownOutline(lines, maxSymbols) {
  const headings = [];
  let fenceMarker = '';
  const headingRegex = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();

    // 追踪 ``` 或 ~~~ 代码围栏状态，避免把示例代码里的 Python/Shell 注释当成标题
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const markerChar = fenceMatch[1][0];
      if (!fenceMarker) {
        fenceMarker = markerChar;
      } else if (fenceMarker === markerChar) {
        fenceMarker = '';
      }
      continue;
    }
    if (fenceMarker) continue;

    const m = headingRegex.exec(lines[i]);
    if (m) {
      headings.push({
        kind: `h${m[1].length}`,
        level: m[1].length,
        name: m[2],
        startLine: i + 1,
        endLine: lines.length,
        depth: m[1].length - 1,
      });
    }
  }

  // 计算每个章节的结束行：延续至下一个同级或更高级标题的前一行
  for (let i = 0; i < headings.length; i += 1) {
    for (let j = i + 1; j < headings.length; j += 1) {
      if (headings[j].level <= headings[i].level) {
        headings[i].endLine = Math.max(headings[i].startLine, headings[j].startLine - 1);
        break;
      }
    }
  }

  return headings.slice(0, maxSymbols).map(({ level: _level, ...rest }) => rest);
}

/**
 * 按 1-based 行号闭区间切片读取文件内容，带越界钳制与行数上限熔断。
 *
 * @param {string[]} lines - 文件全部行
 * @param {Array<{ startLine: number, endLine: number }>} slices - 切片请求列表
 * @param {number} maxSliceLines - 单切片最大行数
 * @returns {Array<object>}
 */
function readLineSlices(lines, slices, maxSliceLines) {
  const totalLines = lines.length;

  return slices.map((req) => {
    if (totalLines === 0) {
      return {
        requestedStartLine: req.startLine,
        requestedEndLine: req.endLine,
        actualStartLine: 0,
        actualEndLine: 0,
        truncated: false,
        content: '',
      };
    }

    const clampedStart = Math.max(1, Math.min(req.startLine, totalLines));
    const clampedEnd = Math.max(clampedStart, Math.min(req.endLine, totalLines));
    const limitedEnd = Math.min(clampedEnd, clampedStart + maxSliceLines - 1);
    const truncated = limitedEnd < clampedEnd;

    const numberedLines = [];
    for (let ln = clampedStart; ln <= limitedEnd; ln += 1) {
      numberedLines.push(`${ln}: ${lines[ln - 1]}`);
    }

    return {
      requestedStartLine: req.startLine,
      requestedEndLine: req.endLine,
      actualStartLine: clampedStart,
      actualEndLine: limitedEnd,
      truncated,
      content: numberedLines.join('\n'),
    };
  });
}

/**
 * 校验并规范化文件任务列表。
 *
 * @param {Record<string, unknown>} args - 原始工具入参
 * @returns {{ ok: true, mode: string, tasks: Array<object> } | { ok: false, error: object }}
 */
function validateAndNormalizeInput(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENTS', message: '参数必须为 JSON 对象。' },
    };
  }

  let rawFiles = [];
  if (Array.isArray(args.files)) {
    rawFiles = args.files;
  } else if (typeof args.path === 'string' && args.path.trim()) {
    rawFiles = [{ path: args.path.trim(), slices: args.slices }];
  } else {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENTS', message: '必须提供非空 files 数组或单文件 path。' },
    };
  }

  if (rawFiles.length === 0 || rawFiles.length > MAX_FILES) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENTS', message: `files 数量必须在 1~${MAX_FILES} 之间。` },
    };
  }

  const hasExplicitSlices = rawFiles.some(
    (f) => f && typeof f === 'object' && Array.isArray(f.slices) && f.slices.length > 0
  );
  const mode = args.mode ?? (hasExplicitSlices ? 'read_slices' : 'outline');
  if (!['outline', 'read_slices', 'both'].includes(mode)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENTS', message: 'mode 仅支持 outline、read_slices 或 both。' },
    };
  }

  const tasks = [];
  const details = [];

  for (let i = 0; i < rawFiles.length; i += 1) {
    const item = rawFiles[i];
    if (typeof item === 'string') {
      if (!item.trim()) {
        details.push(`files[${i}] 路径不能为空。`);
        continue;
      }
      tasks.push({ path: item.trim(), maxSymbols: DEFAULT_MAX_SYMBOLS, slices: [] });
      continue;
    }

    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      details.push(`files[${i}] 必须为字符串或对象。`);
      continue;
    }
    if (typeof item.path !== 'string' || !item.path.trim()) {
      details.push(`files[${i}].path 必须为非空字符串。`);
      continue;
    }

    const maxSymbols = item.maxSymbols ?? DEFAULT_MAX_SYMBOLS;
    if (!Number.isInteger(maxSymbols) || maxSymbols < 1 || maxSymbols > HARD_MAX_SYMBOLS) {
      details.push(`files[${i}].maxSymbols 必须为 1~${HARD_MAX_SYMBOLS} 的整数。`);
      continue;
    }

    const slices = [];
    if (item.slices !== undefined) {
      if (!Array.isArray(item.slices)) {
        details.push(`files[${i}].slices 必须为数组。`);
        continue;
      }
      for (let s = 0; s < item.slices.length; s += 1) {
        const sl = item.slices[s];
        if (
          !sl ||
          typeof sl !== 'object' ||
          !Number.isInteger(sl.startLine) ||
          !Number.isInteger(sl.endLine) ||
          sl.startLine < 1 ||
          sl.endLine < sl.startLine
        ) {
          details.push(`files[${i}].slices[${s}] 必须包含合法的 startLine (>=1) 与 endLine (>=startLine)。`);
        } else {
          slices.push({ startLine: sl.startLine, endLine: sl.endLine });
        }
      }
    }

    if (mode === 'read_slices' && slices.length === 0) {
      details.push(`files[${i}] 在 read_slices 模式下必须提供非空 slices。`);
      continue;
    }

    tasks.push({ path: item.path.trim(), maxSymbols, slices });
  }

  if (details.length > 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENTS', message: '存在无效参数，已熔断执行。', details },
    };
  }

  return { ok: true, mode, tasks };
}

/**
 * quick_outline 工具主入口。
 *
 * @param {Record<string, unknown>} args - 工具入参
 * @returns {Promise<object>} 结构化大纲/切片读取结果
 */
export async function executeQuickOutline(args) {
  const validated = validateAndNormalizeInput(args);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }

  const maxSliceLines = args.maxSliceLines ?? DEFAULT_MAX_SLICE_LINES;
  if (!Number.isInteger(maxSliceLines) || maxSliceLines < 1 || maxSliceLines > HARD_MAX_SLICE_LINES) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENTS',
        message: `maxSliceLines 必须为 1~${HARD_MAX_SLICE_LINES} 的整数。`,
      },
    };
  }

  const baseDir = path.resolve(typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : process.cwd());
  const { mode, tasks } = validated;

  const results = await Promise.all(
    tasks.map(async (task) => {
      const safe = resolveSafeFilePath(baseDir, task.path);
      if (!safe.ok) {
        return { path: task.path, ok: false, error: safe.error };
      }

      let stat;
      try {
        stat = await fs.stat(safe.fullPath);
        if (!stat.isFile()) {
          return { path: safe.relPath, ok: false, error: '目标不是普通文件。' };
        }
        if (stat.size > MAX_FILE_BYTES) {
          return {
            path: safe.relPath,
            ok: false,
            error: `文件体积（${stat.size} 字节）超过上限（${MAX_FILE_BYTES} 字节）。`,
          };
        }
      } catch (err) {
        return { path: safe.relPath, ok: false, error: `读取文件失败: ${err.message}` };
      }

      let text;
      try {
        text = await fs.readFile(safe.fullPath, 'utf8');
      } catch (err) {
        return { path: safe.relPath, ok: false, error: `解码文件内容失败: ${err.message}` };
      }

      const lines = text.length === 0 ? [] : text.split(/\r?\n/);
      const language = detectLanguage(safe.fullPath);
      const entry = {
        path: safe.relPath,
        ok: true,
        language,
        totalLines: lines.length,
      };

      if (mode === 'outline' || mode === 'both') {
        let symbols = [];
        if (language === 'js') {
          symbols = extractJsTsOutline(lines, task.maxSymbols);
        } else if (language === 'python') {
          symbols = extractPythonOutline(lines, task.maxSymbols);
        } else if (language === 'cpp') {
          symbols = extractCppOutline(lines, task.maxSymbols);
        } else if (language === 'markdown') {
          symbols = extractMarkdownOutline(lines, task.maxSymbols);
        } else {
          entry.note = '当前扩展名暂不支持自动大纲提取（仅支持 JS/TS、Python、C/C++、Markdown），可使用 read_slices 按行读取。';
        }
        entry.symbolCount = symbols.length;
        entry.symbols = symbols;
      }

      if ((mode === 'read_slices' || mode === 'both') && task.slices.length > 0) {
        entry.slices = readLineSlices(lines, task.slices, maxSliceLines);
      }

      return entry;
    })
  );

  return {
    ok: true,
    mode,
    fileCount: results.length,
    results,
  };
}
