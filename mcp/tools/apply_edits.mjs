/**
 * @file mcp/tools/apply_edits.mjs
 * @description
 * 模块职责：
 *   提供跨文件批量编辑工具（apply_edits），支持 `atomic`（全成或全回滚）与
 *   `bestEffort`（单文件独立提交）两种事务模式，并支持 `dryRun` 预演校验。
 *
 * 输入（args）：
 *   - mode: 'atomic' | 'bestEffort'（可选，默认 'atomic'）
 *   - dryRun: boolean（可选，默认 false）
 *   - cwd: string（可选，默认 process.cwd()）
 *   - edits: Array<EditItem>（必填，1~50 项；支持同文件多操作分组或单条简写）
 *
 * 输出：
 *   结构化 JSON 报告，包含成功列表（保留的换行符格式、应用操作数、行变化统计）与
 *   失败明细；在 atomic 落盘异常时附带回滚状态（rolledBack）。
 *
 * 核心设计思路与边界条件：
 *   1. 为什么无损保留 CRLF/LF 换行符与 UTF-8 BOM：
 *      大模型生成的补丁片段通常使用 LF (`\n`)。如果在 Windows/跨平台仓库中直接用 LF
 *      覆盖原 CRLF 文件，不仅会产生整文件 git diff 噪声，还会破坏批处理脚本（.bat/.cmd）
 *      或 Shell 脚本（.sh）。因此本模块在读取时统计原文件主换行符并记录 BOM，在内存中
 *      统一归一化为 LF 执行精准匹配替换，写回前再完整还原为原文件换行符与 BOM。
 *   2. 为什么保留原文件权限（mode）并采用同目录临时文件重命名：
 *      直接覆写或跨目录移动在 POSIX 系统下容易丢失可执行位（如 0o755 退化为 0o644），
 *      且中途崩溃会留下截断的损坏文件。通过同目录临时文件 + chmod(origMode) + rename
 *      可实现单文件级原子替换并保留原始权限位。
 *   3. atomic 两阶段提交：
 *      Phase 1 在内存中校验并预演全部文件（发现任一缺失、未命中或歧义匹配立刻中止，
 *      零磁盘改动）；Phase 2 落盘时若发生 I/O 异常，利用 Phase 1 备份的原始 Buffer
 *      逆序恢复所有已写入文件。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

/** 单次最多接受的编辑项数 */
const MAX_EDITS = 50;
/** 单文件允许的最大操作步数 */
const MAX_OPS_PER_FILE = 100;

/**
 * 暴露给 MCP `tools/list` 的工具定义。
 */
export const toolDefinition = {
  name: 'apply_edits',
  description:
    '跨文件批量编辑工具。支持 atomic（两阶段全成或全回滚）与 bestEffort 模式，无损保留原有 CRLF/LF 换行符、UTF-8 BOM 与文件权限位。',
  inputSchema: {
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        enum: ['atomic', 'bestEffort'],
        description: '事务模式：atomic（默认，任一失败则全部不落盘/回滚）或 bestEffort（尽力提交）。',
      },
      dryRun: {
        type: 'boolean',
        description: '仅在内存中校验与预览变更，不写入磁盘（默认 false）。',
      },
      cwd: { type: 'string', description: '基准工作目录，默认当前进程工作目录。' },
      edits: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_EDITS,
        description: '编辑任务列表（1~50 项）。同文件多项会自动合并按序执行。',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对于 cwd 的目标文件路径。' },
            operations: {
              type: 'array',
              description: '针对该文件的操作序列。',
              items: {
                type: 'object',
                properties: {
                  type: {
                    type: 'string',
                    enum: ['replace', 'replaceRange', 'insertAfter', 'insertBefore'],
                    description: '操作类型，默认 replace。',
                  },
                  oldText: { type: 'string', description: '定位文本（replace / insertAfter / insertBefore 必填）。' },
                  newText: { type: 'string', description: '替换或插入的新文本。' },
                  replaceAll: { type: 'boolean', description: '仅 replace 有效：是否替换所有匹配项，默认 false。' },
                  startLine: { type: 'integer', minimum: 1, description: 'replaceRange 的 1-based 起始行。' },
                  endLine: { type: 'integer', minimum: 1, description: 'replaceRange 的 1-based 结束行。' },
                },
                required: ['newText'],
              },
            },
            // 兼容单文件简写字段，减少小改动时的 JSON 嵌套层级
            type: { type: 'string', enum: ['replace', 'replaceRange', 'insertAfter', 'insertBefore'] },
            oldText: { type: 'string' },
            newText: { type: 'string' },
            replaceAll: { type: 'boolean' },
            startLine: { type: 'integer', minimum: 1 },
            endLine: { type: 'integer', minimum: 1 },
          },
          required: ['path'],
        },
      },
    },
    required: ['edits'],
  },
};

/**
 * 校验目标路径是否在 baseDir 工作区内，防目录穿越。
 *
 * @param {string} baseDir - 基准目录绝对路径
 * @param {string} targetPath - 用户传入路径
 * @returns {{ ok: true, fullPath: string, relPath: string } | { ok: false, error: string }}
 */
function resolveSafePath(baseDir, targetPath) {
  const fullPath = path.resolve(baseDir, targetPath);
  const rel = path.relative(baseDir, fullPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, error: `路径 "${targetPath}" 超出基准目录范围，已拒绝修改。` };
  }
  return { ok: true, fullPath, relPath: rel.replace(/\\/g, '/') };
}

/**
 * 检测原始文本的换行风格（CRLF 或 LF）与 UTF-8 BOM。
 *
 * @param {string} rawText - 文件原始 UTF-8 字符串
 * @returns {{ eol: '\r\n' | '\n', hasBom: boolean, normalized: string }}
 */
function analyzeLineEndingAndBom(rawText) {
  const hasBom = rawText.startsWith('\uFEFF');
  const body = hasBom ? rawText.slice(1) : rawText;

  let crlfCount = 0;
  let lfOnlyCount = 0;
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === '\n') {
      if (i > 0 && body[i - 1] === '\r') {
        crlfCount += 1;
      } else {
        lfOnlyCount += 1;
      }
    }
  }

  const eol = crlfCount > lfOnlyCount ? '\r\n' : '\n';
  // 统一归一化为 LF，确保无论外部传入 LF 还是 CRLF 片段都能稳定匹配
  const normalized = body.replace(/\r\n/g, '\n');
  return { eol, hasBom, normalized };
}

/**
 * 将内存中的 LF 文本无损还原为原文件的换行符风格与 BOM。
 *
 * @param {string} lfText - 已完成编辑的 LF 文本
 * @param {'\r\n' | '\n'} eol - 原文件换行符
 * @param {boolean} hasBom - 原文件是否包含 UTF-8 BOM
 * @returns {string}
 */
function restoreLineEndingAndBom(lfText, eol, hasBom) {
  const restored = eol === '\r\n' ? lfText.replace(/\n/g, '\r\n') : lfText;
  return hasBom ? `\uFEFF${restored}` : restored;
}

/**
 * 统计字符串在内容中出现的次数，用于防止非 replaceAll 时的歧义替换。
 *
 * @param {string} content - 文本内容
 * @param {string} needle - 待查找子串
 * @returns {number}
 */
function countOccurrences(content, needle) {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = content.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

/**
 * 在内存中对单个文件执行一条编辑操作。
 *
 * @param {string} content - 当前 LF 归一化后的文件内容
 * @param {object} op - 已校验的编辑操作
 * @param {number} opIndex - 操作序号（用于错误定位）
 * @returns {{ ok: true, content: string, replacements: number } | { ok: false, error: string }}
 */
function applySingleOperation(content, op, opIndex) {
  const type = op.type;
  const newText = op.newText.replace(/\r\n/g, '\n');

  if (type === 'replaceRange') {
    const lines = content.split('\n');
    if (op.startLine > lines.length || op.endLine > lines.length) {
      return {
        ok: false,
        error: `操作 #${opIndex + 1} (replaceRange): 行范围 ${op.startLine}-${op.endLine} 超出当前总行数 ${lines.length}。`,
      };
    }
    const replacementLines = newText.length === 0 ? [] : newText.split('\n');
    lines.splice(op.startLine - 1, op.endLine - op.startLine + 1, ...replacementLines);
    return { ok: true, content: lines.join('\n'), replacements: 1 };
  }

  const oldText = op.oldText.replace(/\r\n/g, '\n');
  const hits = countOccurrences(content, oldText);
  if (hits === 0) {
    return {
      ok: false,
      error: `操作 #${opIndex + 1} (${type}): 未找到匹配的 oldText。`,
    };
  }

  if (type === 'replace') {
    if (!op.replaceAll && hits > 1) {
      return {
        ok: false,
        error: `操作 #${opIndex + 1} (replace): oldText 匹配到 ${hits} 处，存在歧义；请提供更长上下文或显式设置 replaceAll: true。`,
      };
    }
    const nextContent = op.replaceAll
      ? content.split(oldText).join(newText)
      : (() => {
          const idx = content.indexOf(oldText);
          return content.slice(0, idx) + newText + content.slice(idx + oldText.length);
        })();
    return { ok: true, content: nextContent, replacements: op.replaceAll ? hits : 1 };
  }

  if (hits > 1) {
    return {
      ok: false,
      error: `操作 #${opIndex + 1} (${type}): 锚点 oldText 匹配到 ${hits} 处，无法确定唯一插入位置。`,
    };
  }

  const idx = content.indexOf(oldText);
  if (type === 'insertAfter') {
    const pos = idx + oldText.length;
    return {
      ok: true,
      content: content.slice(0, pos) + newText + content.slice(pos),
      replacements: 1,
    };
  }

  // insertBefore
  return {
    ok: true,
    content: content.slice(0, idx) + newText + content.slice(idx),
    replacements: 1,
  };
}

/**
 * 校验并按目标文件合并编辑任务，避免同一文件在单次调用中被重复覆盖。
 *
 * @param {unknown[]} rawEdits - 原始 edits 数组
 * @param {string} baseDir - 基准目录
 * @returns {{ ok: true, filePlans: Array<object> } | { ok: false, details: string[] }}
 */
function parseAndGroupEdits(rawEdits, baseDir) {
  const details = [];
  const grouped = new Map();

  for (let i = 0; i < rawEdits.length; i += 1) {
    const item = rawEdits[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      details.push(`edits[${i}] 必须为对象。`);
      continue;
    }
    if (typeof item.path !== 'string' || !item.path.trim()) {
      details.push(`edits[${i}].path 必须为非空字符串。`);
      continue;
    }

    const safe = resolveSafePath(baseDir, item.path.trim());
    if (!safe.ok) {
      details.push(`edits[${i}]: ${safe.error}`);
      continue;
    }

    let rawOps;
    if (Array.isArray(item.operations)) {
      rawOps = item.operations;
    } else if (typeof item.newText === 'string') {
      // 兼容单条简写格式：{ path, oldText, newText }
      rawOps = [
        {
          type: item.type,
          oldText: item.oldText,
          newText: item.newText,
          replaceAll: item.replaceAll,
          startLine: item.startLine,
          endLine: item.endLine,
        },
      ];
    } else {
      details.push(`edits[${i}] 必须提供 operations 数组或简写字段 newText。`);
      continue;
    }

    if (rawOps.length === 0) {
      details.push(`edits[${i}].operations 不能为空数组。`);
      continue;
    }

    const validOps = [];
    for (let j = 0; j < rawOps.length; j += 1) {
      const op = rawOps[j];
      if (!op || typeof op !== 'object' || Array.isArray(op)) {
        details.push(`edits[${i}].operations[${j}] 必须为对象。`);
        continue;
      }
      const type = op.type ?? 'replace';
      if (!['replace', 'replaceRange', 'insertAfter', 'insertBefore'].includes(type)) {
        details.push(`edits[${i}].operations[${j}].type 无效（仅支持 replace/replaceRange/insertAfter/insertBefore）。`);
        continue;
      }
      if (typeof op.newText !== 'string') {
        details.push(`edits[${i}].operations[${j}].newText 必须为字符串。`);
        continue;
      }
      if (type === 'replaceRange') {
        if (
          !Number.isInteger(op.startLine) ||
          !Number.isInteger(op.endLine) ||
          op.startLine < 1 ||
          op.endLine < op.startLine
        ) {
          details.push(`edits[${i}].operations[${j}] (replaceRange) 需要合法的 startLine (>=1) 和 endLine (>=startLine)。`);
          continue;
        }
        validOps.push({ type, startLine: op.startLine, endLine: op.endLine, newText: op.newText });
      } else {
        if (typeof op.oldText !== 'string' || op.oldText.length === 0) {
          details.push(`edits[${i}].operations[${j}] (${type}) 的 oldText 必须为非空字符串。`);
          continue;
        }
        validOps.push({
          type,
          oldText: op.oldText,
          newText: op.newText,
          replaceAll: Boolean(op.replaceAll),
        });
      }
    }

    // Windows 路径大小写不敏感，统一用小写 key 合并同一文件的多组操作
    const mapKey = process.platform === 'win32' ? safe.fullPath.toLowerCase() : safe.fullPath;
    if (!grouped.has(mapKey)) {
      grouped.set(mapKey, {
        fullPath: safe.fullPath,
        relPath: safe.relPath,
        operations: [],
      });
    }
    const plan = grouped.get(mapKey);
    plan.operations.push(...validOps);
    if (plan.operations.length > MAX_OPS_PER_FILE) {
      details.push(`文件 "${safe.relPath}" 累计操作数超过上限（${MAX_OPS_PER_FILE}）。`);
    }
  }

  if (details.length > 0) {
    return { ok: false, details };
  }
  return { ok: true, filePlans: Array.from(grouped.values()) };
}

/**
 * 内存预演单个文件的全部编辑操作，收集原始 Buffer、权限位、换行符和最终产物。
 *
 * @param {object} plan - 合并后的单文件编辑计划
 * @returns {Promise<object>}
 */
async function stageFilePlan(plan) {
  let stat;
  let originalBuffer;
  try {
    stat = await fs.stat(plan.fullPath);
    if (!stat.isFile()) {
      return { ok: false, path: plan.relPath, error: '目标不是普通文件。' };
    }
    originalBuffer = await fs.readFile(plan.fullPath);
  } catch (err) {
    return { ok: false, path: plan.relPath, error: `读取原文件失败: ${err.message}` };
  }

  const rawText = originalBuffer.toString('utf8');
  const { eol, hasBom, normalized } = analyzeLineEndingAndBom(rawText);

  let current = normalized;
  let totalReplacements = 0;

  for (let i = 0; i < plan.operations.length; i += 1) {
    const res = applySingleOperation(current, plan.operations[i], i);
    if (!res.ok) {
      return { ok: false, path: plan.relPath, error: res.error };
    }
    current = res.content;
    totalReplacements += res.replacements;
  }

  const finalText = restoreLineEndingAndBom(current, eol, hasBom);
  const finalBuffer = Buffer.from(finalText, 'utf8');
  const beforeLines = normalized.split('\n').length;
  const afterLines = current.split('\n').length;

  return {
    ok: true,
    fullPath: plan.fullPath,
    relPath: plan.relPath,
    originalBuffer,
    finalBuffer,
    mode: stat.mode,
    eol: eol === '\r\n' ? 'CRLF' : 'LF',
    hasBom,
    changed: !originalBuffer.equals(finalBuffer),
    appliedOperations: plan.operations.length,
    totalReplacements,
    lineDelta: afterLines - beforeLines,
  };
}

/**
 * 通过同目录临时文件 + 权限恢复 + 原子重命名写入磁盘，保留原文件权限位且防写半截。
 *
 * @param {string} fullPath - 目标文件绝对路径
 * @param {Buffer} buffer - 待写入字节内容
 * @param {number} mode - 原文件 stat.mode 权限位
 * @returns {Promise<void>}
 */
async function writeFilePreservingMode(fullPath, buffer, mode) {
  const dir = path.dirname(fullPath);
  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.agy-fast-tmp-${process.pid}-${rand}`);

  try {
    await fs.writeFile(tmpPath, buffer, { mode });
    // 显式 chmod 抵消进程 umask 对可执行位的影响
    await fs.chmod(tmpPath, mode & 0o7777);
    await fs.rename(tmpPath, fullPath);
  } catch (err) {
    // 清理残留临时文件
    try {
      await fs.unlink(tmpPath);
    } catch {
      // 忽略清理异常
    }
    throw err;
  }
}

/**
 * apply_edits 工具主入口。
 *
 * @param {Record<string, unknown>} args - 工具入参
 * @returns {Promise<object>} 结构化修改报告
 */
export async function executeApplyEdits(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENTS', message: '参数必须为 JSON 对象。' },
    };
  }

  const mode = args.mode ?? 'atomic';
  if (mode !== 'atomic' && mode !== 'bestEffort') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENTS', message: 'mode 仅支持 atomic 或 bestEffort。' },
    };
  }

  const dryRun = Boolean(args.dryRun);
  if (!Array.isArray(args.edits) || args.edits.length === 0 || args.edits.length > MAX_EDITS) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENTS',
        message: `edits 必须为 1~${MAX_EDITS} 项的非空数组。`,
      },
    };
  }

  const baseDir = path.resolve(typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : process.cwd());
  const parsed = parseAndGroupEdits(args.edits, baseDir);
  if (!parsed.ok) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENTS',
        message: '存在损坏的编辑参数，已熔断执行。',
        details: parsed.details,
      },
    };
  }

  // Phase 1：所有目标文件在内存中预演与校验
  const stagedResults = await Promise.all(parsed.filePlans.map((plan) => stageFilePlan(plan)));
  const stagedOk = stagedResults.filter((r) => r.ok);
  const stagedFailed = stagedResults.filter((r) => !r.ok);

  // atomic 模式下，只要有任意一个文件预演失败，直接中止且零磁盘写入
  if (mode === 'atomic' && stagedFailed.length > 0) {
    return {
      ok: false,
      mode,
      dryRun,
      committed: false,
      error: {
        code: 'ATOMIC_PREFLIGHT_FAILED',
        message: `atomic 预检失败（${stagedFailed.length}/${stagedResults.length} 个文件未通过），磁盘未发生任何修改。`,
        details: stagedFailed.map((f) => ({ path: f.path, error: f.error })),
      },
    };
  }

  // dryRun 模式直接返回预演报告
  if (dryRun) {
    return {
      ok: stagedFailed.length === 0,
      mode,
      dryRun: true,
      committed: false,
      succeeded: stagedOk.map((s) => ({
        path: s.relPath,
        eol: s.eol,
        hasBom: s.hasBom,
        changed: s.changed,
        appliedOperations: s.appliedOperations,
        totalReplacements: s.totalReplacements,
        lineDelta: s.lineDelta,
      })),
      failed: stagedFailed.map((f) => ({ path: f.path, error: f.error })),
    };
  }

  // Phase 2：落盘提交（atomic 失败时自动回滚已写入文件）
  const written = [];
  const commitErrors = [];

  for (const item of stagedOk) {
    try {
      if (item.changed) {
        await writeFilePreservingMode(item.fullPath, item.finalBuffer, item.mode);
      }
      written.push(item);
    } catch (err) {
      commitErrors.push({ path: item.relPath, error: `写入失败: ${err.message}` });
      if (mode === 'atomic') {
        // 逆序回滚本次已写入的文件，最大程度恢复修改前状态
        const rollbackErrors = [];
        for (let i = written.length - 1; i >= 0; i -= 1) {
          const prev = written[i];
          if (!prev.changed) continue;
          try {
            await writeFilePreservingMode(prev.fullPath, prev.originalBuffer, prev.mode);
          } catch (rbErr) {
            rollbackErrors.push({ path: prev.relPath, error: rbErr.message });
          }
        }
        return {
          ok: false,
          mode,
          dryRun: false,
          committed: false,
          rolledBack: rollbackErrors.length === 0,
          error: {
            code: 'ATOMIC_COMMIT_FAILED',
            message: 'atomic 落盘阶段发生 I/O 异常，已触发回滚。',
            details: commitErrors,
            rollbackErrors,
          },
        };
      }
    }
  }

  const allFailed = [
    ...stagedFailed.map((f) => ({ path: f.path, error: f.error })),
    ...commitErrors,
  ];

  return {
    ok: allFailed.length === 0,
    mode,
    dryRun: false,
    committed: true,
    succeeded: written.map((s) => ({
      path: s.relPath,
      eol: s.eol,
      hasBom: s.hasBom,
      changed: s.changed,
      appliedOperations: s.appliedOperations,
      totalReplacements: s.totalReplacements,
      lineDelta: s.lineDelta,
    })),
    failed: allFailed,
  };
}
