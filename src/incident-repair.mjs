import { readFile, writeFile, readdir, mkdir, rename, copyFile, unlink, lstat, stat } from 'node:fs/promises';
import { homedir, release as osRelease, userInfo } from 'node:os';
import { join, resolve, relative, dirname, sep, posix } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AGENTS } from './protocol.mjs';
import { execFileAsync } from './runtime.mjs';
import { configPath, configLockKey, replaceJson, syncStateRoutingProfile } from './join.mjs';
import { withEndpointLock } from './transport-runtime.mjs';
import { loadVerifiedAppVersions, APP_VERSIONS_FILE } from './app-versions.mjs';
import { loadRoutingProfile, routingProfileForApps, DEFAULT_ROUTING_PROFILE } from './routing.mjs';
import { SKILL_NAME, skillTargets, renderSkillFiles, planSkillInstall, applySkillInstall } from '../installer/skills.mjs';

export const INCIDENT_CONTRACT = 'incident-report.v1';
export const DEFAULT_CODE_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const ALLOWED_ROOT_FILES = new Set(['Setup.cmd', 'package.json', 'AI_INSTALL.md', 'README.md', 'AGENTS.md', '.gitignore']);
const ALLOWED_DIR_PREFIXES = ['bin/', 'src/', 'installer/', 'config/', 'test/', 'docs/'];
const BASELINE_DIR_PREFIXES = ['bin/', 'src/', 'installer/', 'config/', 'test/'];
const FORBIDDEN_SEGMENTS = new Set(['.git', '.bridge', 'runtime', 'node_modules', 'reports']);
const IGNORED_FILE_PATTERNS = [/\.bak(?:$|[-._])/i, /\.corrupt[-._]/i, /\.tmp(?:$|[-._])/i, /\.log$/i, /\.zip$/i, /\.exe$/i];

const INCIDENT_ID_RE = /^inc-\d{8}-[0-9a-f]{12}$/;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const exists = path => lstat(path).then(() => true, () => false);
const toPosix = value => String(value).replaceAll('\\', '/').replace(/^\/+/, '');
const escapeRegExp = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function dayStamp(date = new Date()) {
  return date.toISOString().slice(0, 10).replaceAll('-', '');
}

function safeUsername(context = {}) {
  if (typeof context.username === 'string' && context.username.trim()) return context.username.trim();
  const envUser = process.env.USERNAME || process.env.USER || '';
  if (envUser.trim()) return envUser.trim();
  try { return userInfo().username || ''; } catch { return ''; }
}

function pathVariants(rawPath, token) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return [];
  const full = resolve(rawPath).replace(/[\\/]+$/, '');
  if (full.length < 4) return [];
  const forward = full.replaceAll('\\', '/');
  const back = full.replaceAll('/', '\\');
  const doubleBack = back.replaceAll('\\', '\\\\');
  const fileUrl = 'file:///' + forward.replace(/^\/+/, '');
  return [
    [fileUrl, 'file:///' + token],
    [doubleBack, token],
    [back, token],
    [forward, token],
  ];
}

/** Strip personal paths, OS usernames, chat/session UUIDs, pipes and tokens from diagnostic strings. */
export function sanitizeReportText(input, context = {}) {
  if (typeof input !== 'string' || !input) return '';
  const home = context.home ?? homedir();
  const roots = [
    [DEFAULT_CODE_ROOT, '<BRIDGE_ROOT>'],
    [context.codeRoot, '<BRIDGE_ROOT>'],
    [context.root, '<BRIDGE_ROOT>'],
    [home, '<USER_HOME>'],
  ].filter(([dir]) => typeof dir === 'string' && dir.trim())
    .sort((a, b) => resolve(b[0]).length - resolve(a[0]).length);

  let text = input;
  // Protect deterministic incident IDs before generic UUID/hex scrubbing.
  const preservedIds = [];
  text = text.replace(/\binc-\d{8}-[0-9a-f]{12}\b/g, match => {
    const index = preservedIds.push(match) - 1;
    return `__AB_INCIDENT_${index}__`;
  });

  for (const [dir, token] of roots) {
    for (const [variant, replacement] of pathVariants(dir, token)) {
      const flags = process.platform === 'win32' ? 'gi' : 'g';
      text = text.replace(new RegExp(escapeRegExp(variant), flags), replacement);
    }
  }

  // Generic OS home directory patterns (any user account on Windows/macOS/Linux).
  text = text
    .replace(/file:\/\/\/[A-Za-z]:\/(?:Users|Documents(?:%20| )and(?:%20| )Settings)\/[^/\s"')\]]+/gi, 'file:///<USER_HOME>')
    .replace(/[A-Za-z]:\\{1,2}(?:Users|Documents and Settings)\\{1,2}[^\\/"'\s<>|)\]]+/gi, '<USER_HOME>')
    .replace(/[A-Za-z]:\/(?:Users|Documents and Settings)\/[^/"'\s<>|)\]]+/gi, '<USER_HOME>')
    .replace(/\/(?:Users|home)\/(?!<)[^/"'\s<>|)\]]+/g, '<USER_HOME>');

  // Secret tokens, auth headers, URL credentials, named token fields, pipes, UUIDs and emails.
  text = text
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, '<REDACTED_GITHUB_TOKEN>')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '<REDACTED_API_KEY>')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <REDACTED_TOKEN>')
    .replace(/(https?:\/\/)([^/\s:@]+(?::[^/\s@]*)?)@/gi, '$1<REDACTED_AUTH>@')
    .replace(/(["']?(?:token|senderToken|peerToken|childToken|csrfToken|tokenSha256|password|secret|apiKey|authorization)["']?\s*[:=]\s*["'])[^"']*(["'])/gi, '$1<REDACTED>$2')
    .replace(/\\\\\.\\pipe\\(codex-app-tools|agent-bridge-mutex|claude)[A-Za-z0-9._-]*/gi, '\\\\.\\pipe\\$1-<PIPE_ID>')
    .replace(/\\\\\.\\pipe\\[A-Za-z0-9._-]+/g, '\\\\.\\pipe\\<PIPE_ID>')
    .replace(/\blocal_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, 'local_<UUID>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>')
    .replace(/\b(?!noreply@local-agent-bridge\b)[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<EMAIL>');

  const username = safeUsername(context);
  if (username && username.length >= 3 && !['user', 'admin', 'root', 'node', 'git', 'test'].includes(username.toLowerCase())) {
    const flags = process.platform === 'win32' ? 'gi' : 'g';
    text = text.replace(new RegExp(`\\b${escapeRegExp(username)}\\b`, flags), '<USER>');
  }

  return text.replace(/__AB_INCIDENT_(\d+)__/g, (_, index) => preservedIds[Number(index)] ?? '');
}

const REDACTED_OBJECT_KEYS = new Set([
  'body', 'prompt', 'token', 'senderToken', 'peerToken', 'childToken', 'csrfToken',
  'tokenSha256', 'password', 'secret', 'apiKey', 'authorization',
]);

/** Deeply sanitize an arbitrary JSON-compatible value for safe persistence/reporting. */
export function sanitizeReportValue(value, context = {}, depth = 0) {
  if (depth > 8) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeReportText(value, context);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 100).map(item => sanitizeReportValue(item, context, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (REDACTED_OBJECT_KEYS.has(key)) { out[key] = '<REDACTED>'; continue; }
      out[key] = sanitizeReportValue(item, context, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** Verify that a serialized report or diff contains no residual personal paths, secrets or state files. */
export function findPersonalLeaks(text, context = {}) {
  if (typeof text !== 'string' || !text) return [];
  const leaks = [];
  const rules = [
    ['windows-user-path', /[A-Za-z]:\\{1,2}Users\\{1,2}(?!<)[^\\/"'\s<>|]+/i],
    ['windows-user-posix-path', /[A-Za-z]:\/Users\/(?!<)[^/"'\s<>|]+/i],
    ['unix-user-path', /(?:^|[\s"'(])\/(?:Users|home)\/(?!<)[^/"'\s<>|)\]]+/m],
    ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/],
    ['api-key', /\bsk-[A-Za-z0-9_-]{16,}\b/],
    ['url-inline-credentials', /https?:\/\/(?!<REDACTED_AUTH>@)[^/\s:@]+:[^/\s@]*@/i],
    ['bridge-state-file', /^diff --git a\/\.bridge\//m],
    ['bundled-runtime-file', /^diff --git a\/runtime\//m],
  ];
  for (const [rule, pattern] of rules) {
    const match = text.match(pattern);
    if (match) leaks.push({ rule, sample: match[0].slice(0, 80) });
  }
  const home = context.home;
  if (typeof home === 'string' && home.trim().length >= 4) {
    for (const [variant] of pathVariants(home, '<USER_HOME>')) {
      const flags = process.platform === 'win32' ? 'i' : '';
      if (new RegExp(escapeRegExp(variant), flags).test(text)) {
        leaks.push({ rule: 'explicit-user-home', sample: '<matched home path>' });
        break;
      }
    }
  }
  return leaks;
}

export function assertCleanReportText(text, context = {}) {
  const leaks = findPersonalLeaks(text, context);
  if (leaks.length) {
    throw new Error('Report blocked by privacy/secret guard: ' + leaks.map(row => row.rule).join(', '));
  }
  return text;
}

/** Check whether a repository-relative POSIX path is part of the trackable source tree. */
export function isAllowedRepoPath(relPath, { baselineOnly = false } = {}) {
  if (typeof relPath !== 'string' || !relPath) return false;
  if (relPath.startsWith('/') || relPath.startsWith('\\') || /^[A-Za-z]:/.test(relPath)) return false;
  const normalized = posix.normalize(relPath.replaceAll('\\', '/'));
  if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized.includes('/../') || normalized === '..') return false;
  const parts = normalized.split('/');
  if (parts.some(part => !part || FORBIDDEN_SEGMENTS.has(part))) return false;
  if (IGNORED_FILE_PATTERNS.some(pattern => pattern.test(parts.at(-1)))) return false;
  if (ALLOWED_ROOT_FILES.has(normalized)) return true;
  const prefixes = baselineOnly ? BASELINE_DIR_PREFIXES : ALLOWED_DIR_PREFIXES;
  return prefixes.some(prefix => normalized.startsWith(prefix));
}

export function assertSafeRepoRelativePath(relPath) {
  const normalized = typeof relPath === 'string' ? posix.normalize(relPath.replaceAll('\\', '/')) : '';
  if (!isAllowedRepoPath(normalized)) {
    throw new Error('Refusing unsafe or non-repository path in patch/report: ' + String(relPath));
  }
  return normalized;
}

// --------------------------------------------------------- Pure-JS Unified Diff & Applier

function splitTextLines(text) {
  const normalized = text.replaceAll('\r\n', '\n');
  if (normalized.length === 0) return { lines: [], trailingNewline: true };
  const trailingNewline = normalized.endsWith('\n');
  const raw = normalized.split('\n');
  if (trailingNewline) raw.pop();
  return { lines: raw, trailingNewline };
}

/** Myers O(ND) line diff returning sequence of { op: 'equal' | 'delete' | 'insert', line }. */
function diffLines(beforeLines, afterLines) {
  let start = 0;
  while (start < beforeLines.length && start < afterLines.length && beforeLines[start] === afterLines[start]) start++;
  let endBefore = beforeLines.length, endAfter = afterLines.length;
  while (endBefore > start && endAfter > start && beforeLines[endBefore - 1] === afterLines[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }
  const a = beforeLines.slice(start, endBefore);
  const b = afterLines.slice(start, endAfter);
  const prefix = beforeLines.slice(0, start).map(line => ({ op: 'equal', line }));
  const suffix = beforeLines.slice(endBefore).map(line => ({ op: 'equal', line }));
  if (a.length === 0 && b.length === 0) return [...prefix, ...suffix];
  if (a.length === 0) return [...prefix, ...b.map(line => ({ op: 'insert', line })), ...suffix];
  if (b.length === 0) return [...prefix, ...a.map(line => ({ op: 'delete', line })), ...suffix];

  const n = a.length, m = b.length, max = n + m;
  // Guard against huge generated files: fall back to full replacement hunk above 6000 changed lines.
  if (max > 6000) {
    return [...prefix, ...a.map(line => ({ op: 'delete', line })), ...b.map(line => ({ op: 'insert', line })), ...suffix];
  }
  const v = new Int32Array(2 * max + 1);
  const offset = max;
  const trace = [];
  let finished = false;
  for (let d = 0; d <= max && !finished; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]))
        ? v[offset + k + 1]
        : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) { finished = true; break; }
    }
  }

  const edits = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const prev = trace[d];
    const k = x - y;
    const prevK = (k === -d || (k !== d && prev[offset + k - 1] < prev[offset + k + 1])) ? k + 1 : k - 1;
    const prevX = prev[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { edits.push({ op: 'equal', line: a[x - 1] }); x--; y--; }
    if (x === prevX) { edits.push({ op: 'insert', line: b[y - 1] }); y--; }
    else { edits.push({ op: 'delete', line: a[x - 1] }); x--; }
  }
  while (x > 0 && y > 0) { edits.push({ op: 'equal', line: a[x - 1] }); x--; y--; }
  while (x > 0) { edits.push({ op: 'delete', line: a[x - 1] }); x--; }
  while (y > 0) { edits.push({ op: 'insert', line: b[y - 1] }); y--; }
  edits.reverse();
  return [...prefix, ...edits, ...suffix];
}

/** Generate a standard git-apply compatible unified diff for one file. */
export function createUnifiedDiff(relPath, beforeText, afterText, { contextLines = 3 } = {}) {
  const path = assertSafeRepoRelativePath(relPath);
  if (beforeText === null && afterText === null) return { patch: '', additions: 0, deletions: 0, status: 'unchanged' };
  const before = beforeText === null ? { lines: [], trailingNewline: true } : splitTextLines(beforeText);
  const after = afterText === null ? { lines: [], trailingNewline: true } : splitTextLines(afterText);
  if (beforeText !== null && afterText !== null && before.lines.length === after.lines.length
      && before.lines.every((line, index) => line === after.lines[index])) {
    return { patch: '', additions: 0, deletions: 0, status: 'unchanged' };
  }

  const status = beforeText === null ? 'added' : afterText === null ? 'deleted' : 'modified';
  const ops = diffLines(before.lines, after.lines);
  let oldLine = 1, newLine = 1, additions = 0, deletions = 0;
  const annotated = ops.map(entry => {
    const row = { ...entry, oldLine, newLine };
    if (entry.op === 'equal') { oldLine++; newLine++; }
    else if (entry.op === 'delete') { oldLine++; deletions++; }
    else { newLine++; additions++; }
    return row;
  });

  const changeIndices = annotated.map((row, index) => row.op !== 'equal' ? index : -1).filter(index => index >= 0);
  if (!changeIndices.length) return { patch: '', additions: 0, deletions: 0, status: 'unchanged' };

  const groups = [];
  for (const idx of changeIndices) {
    const from = Math.max(0, idx - contextLines);
    const to = Math.min(annotated.length - 1, idx + contextLines);
    const last = groups.at(-1);
    if (last && from <= last.to + 1) last.to = Math.max(last.to, to);
    else groups.push({ from, to });
  }

  const header = [
    `diff --git a/${path} b/${path}`,
    status === 'added' ? 'new file mode 100644' : status === 'deleted' ? 'deleted file mode 100644' : null,
    `--- ${status === 'added' ? '/dev/null' : 'a/' + path}`,
    `+++ ${status === 'deleted' ? '/dev/null' : 'b/' + path}`,
  ].filter(Boolean);

  const hunks = groups.map(({ from, to }) => {
    const slice = annotated.slice(from, to + 1);
    const oldCount = slice.filter(row => row.op !== 'insert').length;
    const newCount = slice.filter(row => row.op !== 'delete').length;
    const oldStart = oldCount === 0 ? 0 : slice.find(row => row.op !== 'insert').oldLine;
    const newStart = newCount === 0 ? 0 : slice.find(row => row.op !== 'delete').newLine;
    const oldSpec = oldCount === 1 ? `${oldStart}` : `${oldStart},${oldCount}`;
    const newSpec = newCount === 1 ? `${newStart}` : `${newStart},${newCount}`;
    const lines = [`@@ -${oldSpec} +${newSpec} @@`];
    for (const row of slice) {
      const prefixChar = row.op === 'equal' ? ' ' : row.op === 'delete' ? '-' : '+';
      lines.push(prefixChar + row.line);
    }
    return lines.join('\n');
  });

  return { patch: [...header, ...hunks].join('\n') + '\n', additions, deletions, status };
}

/** Parse a multi-file unified diff into validated structured file operations. */
export function parseUnifiedDiff(patchText) {
  if (typeof patchText !== 'string' || !patchText.trim()) return [];
  const lines = patchText.replaceAll('\r\n', '\n').split('\n');
  const files = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.startsWith('diff --git ')) { index++; continue; }
    const headerMatch = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (!headerMatch) throw new Error('Malformed diff --git header: ' + line);
    const oldPath = assertSafeRepoRelativePath(headerMatch[1]);
    const newPath = assertSafeRepoRelativePath(headerMatch[2]);
    if (oldPath !== newPath) throw new Error('Renames in incident patches are not supported: ' + oldPath + ' -> ' + newPath);
    index++;
    let fromHeader = null, toHeader = null;
    while (index < lines.length && !lines[index].startsWith('@@ ') && !lines[index].startsWith('diff --git ')) {
      if (lines[index].startsWith('--- ')) fromHeader = lines[index].slice(4).trim();
      else if (lines[index].startsWith('+++ ')) toHeader = lines[index].slice(4).trim();
      index++;
    }
    const hunks = [];
    while (index < lines.length && lines[index].startsWith('@@ ')) {
      const hunkMatch = lines[index].match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (!hunkMatch) throw new Error('Malformed hunk header: ' + lines[index]);
      const hunk = {
        oldStart: Number(hunkMatch[1]),
        oldCount: hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]),
        newStart: Number(hunkMatch[3]),
        newCount: hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]),
        lines: [],
      };
      index++;
      while (index < lines.length && !lines[index].startsWith('@@ ') && !lines[index].startsWith('diff --git ')) {
        const entry = lines[index];
        if (entry === '' && index === lines.length - 1) { index++; break; }
        if (entry.startsWith('\\ ')) { index++; continue; }
        if (![' ', '+', '-'].includes(entry[0])) break;
        hunk.lines.push({ op: entry[0], text: entry.slice(1) });
        index++;
      }
      hunks.push(hunk);
    }
    const status = fromHeader === '/dev/null' ? 'added' : toHeader === '/dev/null' ? 'deleted' : 'modified';
    files.push({ path: newPath, status, hunks });
  }
  return files;
}

function applyHunksToLines(originalLines, hunks, path) {
  const output = [...originalLines];
  let delta = 0;
  for (const hunk of hunks) {
    const expected = hunk.lines.filter(row => row.op !== '+').map(row => row.text);
    const replacement = hunk.lines.filter(row => row.op !== '-').map(row => row.text);
    const targetStart = hunk.oldCount === 0 ? Math.max(0, hunk.oldStart + delta) : hunk.oldStart - 1 + delta;
    const matchesAt = pos => pos >= 0 && pos + expected.length <= output.length
      && expected.every((line, offset) => output[pos + offset] === line);
    let actualStart = -1;
    if (matchesAt(targetStart)) {
      actualStart = targetStart;
    } else {
      for (let fuzz = 1; fuzz <= 20; fuzz++) {
        const earlier = targetStart - fuzz, later = targetStart + fuzz;
        const hitEarlier = matchesAt(earlier), hitLater = matchesAt(later);
        if (hitEarlier && !hitLater) { actualStart = earlier; break; }
        if (hitLater && !hitEarlier) { actualStart = later; break; }
      }
    }
    if (actualStart < 0) throw new Error(`Patch hunk failed to match context in ${path} near line ${hunk.oldStart}`);
    output.splice(actualStart, expected.length, ...replacement);
    delta += replacement.length - expected.length;
  }
  return output;
}

/** Validate and apply a unified diff to `codeRoot` atomically (backs up modified/deleted files first). */
export async function applyUnifiedDiffToTree(codeRoot, patchText, { backupDir, dryRun = false, force = false } = {}) {
  const parsed = parseUnifiedDiff(patchText);
  if (!parsed.length) return { applied: false, files: [] };

  const planned = [];
  for (const item of parsed) {
    const fullPath = join(codeRoot, ...item.path.split('/'));
    let current = null;
    try { current = await readFile(fullPath, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }

    if (item.status === 'added') {
      const addedContent = item.hunks.flatMap(hunk => hunk.lines.filter(row => row.op !== '-').map(row => row.text)).join('\n') + '\n';
      if (current !== null && current.replaceAll('\r\n', '\n') !== addedContent && !force) {
        throw new Error(`Target file already exists with different content: ${item.path}`);
      }
      planned.push({ path: item.path, status: 'added', fullPath, before: current, after: addedContent });
    } else if (item.status === 'deleted') {
      if (current === null) {
        if (!force) throw new Error(`Cannot delete missing file: ${item.path}`);
        planned.push({ path: item.path, status: 'deleted', fullPath, before: null, after: null });
      } else {
        const { lines } = splitTextLines(current);
        applyHunksToLines(lines, item.hunks, item.path);
        planned.push({ path: item.path, status: 'deleted', fullPath, before: current, after: null });
      }
    } else {
      if (current === null) throw new Error(`Cannot patch missing file: ${item.path}`);
      const eol = current.includes('\r\n') ? '\r\n' : '\n';
      const { lines } = splitTextLines(current);
      const nextLines = applyHunksToLines(lines, item.hunks, item.path);
      planned.push({ path: item.path, status: 'modified', fullPath, before: current, after: nextLines.join(eol) + eol });
    }
  }

  if (dryRun) return { applied: false, dryRun: true, files: planned.map(row => ({ path: row.path, status: row.status })) };

  const rollback = [];
  try {
    for (const row of planned) {
      if (backupDir && row.before !== null) {
        const backupPath = join(backupDir, ...row.path.split('/'));
        await mkdir(dirname(backupPath), { recursive: true });
        await writeFile(backupPath, row.before, 'utf8');
      }
      rollback.push(row);
      if (row.after === null) {
        await unlink(row.fullPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
      } else {
        await mkdir(dirname(row.fullPath), { recursive: true });
        await writeFile(row.fullPath, row.after, 'utf8');
      }
    }
    return { applied: true, files: planned.map(row => ({ path: row.path, status: row.status })) };
  } catch (error) {
    for (const row of rollback.reverse()) {
      if (row.before === null) await unlink(row.fullPath).catch(() => {});
      else await writeFile(row.fullPath, row.before, 'utf8').catch(() => {});
    }
    throw error;
  }
}

// --------------------------------------------------------- Source Baseline & Diff Collection

async function walkTrackableFiles(codeRoot, { baselineOnly = false } = {}) {
  const results = [];
  async function visit(relDir) {
    const absDir = relDir ? join(codeRoot, ...relDir.split('/')) : codeRoot;
    let entries;
    try { entries = await readdir(absDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (FORBIDDEN_SEGMENTS.has(entry.name)) continue;
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        const prefixes = baselineOnly ? BASELINE_DIR_PREFIXES : ALLOWED_DIR_PREFIXES;
        if (prefixes.some(prefix => prefix.startsWith(relPath + '/') || (relPath + '/').startsWith(prefix))) {
          await visit(relPath);
        }
        continue;
      }
      if (entry.isFile() && isAllowedRepoPath(relPath, { baselineOnly })) results.push(relPath);
    }
  }
  await visit('');
  return results.sort();
}

export const baselineDir = stateRoot => join(stateRoot, '.bridge', 'source-baseline');

async function readBridgeVersion(codeRoot) {
  try {
    const pkg = JSON.parse(await readFile(join(codeRoot, 'package.json'), 'utf8'));
    return typeof pkg?.version === 'string' ? pkg.version : '0.0.0';
  } catch { return '0.0.0'; }
}

/** Snapshot shipped source files into `.bridge/source-baseline` so ZIP installs without `.git` can compute diffs. */
export async function ensureSourceBaseline({ codeRoot = DEFAULT_CODE_ROOT, stateRoot = codeRoot, force = false, now = () => new Date() } = {}) {
  codeRoot = resolve(codeRoot);
  stateRoot = resolve(stateRoot);
  const rootDir = baselineDir(stateRoot);
  const manifestPath = join(rootDir, 'manifest.json');
  if (!force && await exists(manifestPath)) {
    try {
      const existing = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (existing?.version === 1 && existing.files && typeof existing.files === 'object') {
        return { captured: false, existed: true, fileCount: Object.keys(existing.files).length, bridgeVersion: existing.bridgeVersion };
      }
    } catch { /* Rebuild damaged baseline manifest. */ }
  }
  const files = await walkTrackableFiles(codeRoot, { baselineOnly: true });
  const filesDir = join(rootDir, 'files');
  await mkdir(filesDir, { recursive: true });
  const manifestFiles = {};
  for (const relPath of files) {
    const content = await readFile(join(codeRoot, ...relPath.split('/')));
    const dest = join(filesDir, ...relPath.split('/'));
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content);
    manifestFiles[relPath] = { sha256: sha256(content), bytes: content.byteLength };
  }
  const manifest = {
    version: 1,
    capturedAt: now().toISOString(),
    bridgeVersion: await readBridgeVersion(codeRoot),
    files: manifestFiles,
  };
  await replaceJson(manifestPath, manifest);
  return { captured: true, existed: false, fileCount: files.length, bridgeVersion: manifest.bridgeVersion };
}

/** Restore one or all modified files from `.bridge/source-baseline` (for ZIP installs). */
export async function restoreSourceBaseline({ codeRoot = DEFAULT_CODE_ROOT, stateRoot = codeRoot, paths } = {}) {
  codeRoot = resolve(codeRoot);
  stateRoot = resolve(stateRoot);
  const rootDir = baselineDir(stateRoot);
  const manifest = JSON.parse(await readFile(join(rootDir, 'manifest.json'), 'utf8'));
  const targets = paths?.length ? paths.map(assertSafeRepoRelativePath) : Object.keys(manifest.files);
  const restored = [];
  for (const relPath of targets) {
    if (!Object.hasOwn(manifest.files, relPath)) continue;
    const baselineCopy = await readFile(join(rootDir, 'files', ...relPath.split('/')));
    const dest = join(codeRoot, ...relPath.split('/'));
    let current = null;
    try { current = await readFile(dest); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (current && sha256(current) === manifest.files[relPath].sha256) continue;
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, baselineCopy);
    restored.push(relPath);
  }
  return { restored };
}

async function defaultRunGit(git, args, cwd) {
  const { stdout } = await execFileAsync(git, ['-C', cwd, ...args], {
    windowsHide: true,
    timeout: 20000,
    maxBuffer: 32 * 1024 * 1024,
    encoding: 'utf8',
  });
  return stdout;
}

/** Collect local source fixes made in `codeRoot` via Git `HEAD` (when in a git repo) or `.bridge/source-baseline` (ZIP install). */
export async function collectLocalFixChanges({ codeRoot = DEFAULT_CODE_ROOT, stateRoot = codeRoot, git = 'git', runGit = defaultRunGit, context = {} } = {}) {
  codeRoot = resolve(codeRoot);
  stateRoot = resolve(stateRoot);
  const sanitizeCtx = { codeRoot, root: stateRoot, ...context };

  let gitTop = null;
  try {
    const out = (await runGit(git, ['rev-parse', '--show-toplevel'], codeRoot)).trim();
    if (out && resolve(out).toLowerCase() === codeRoot.toLowerCase()) gitTop = resolve(out);
  } catch { gitTop = null; }

  const changes = [], patches = [];
  if (gitTop) {
    let hasHead = true;
    let baseCommit = null;
    try { baseCommit = (await runGit(git, ['rev-parse', '--verify', 'HEAD'], codeRoot)).trim(); }
    catch { hasHead = false; }
    const candidates = new Map();
    if (hasHead) {
      const trackedOut = await runGit(git, ['diff', '--name-status', '-z', 'HEAD'], codeRoot);
      const tokens = trackedOut.split('\0').filter(Boolean);
      for (let i = 0; i < tokens.length; i++) {
        const statusToken = tokens[i];
        if (statusToken.startsWith('R') || statusToken.startsWith('C')) {
          const oldRel = toPosix(tokens[++i] ?? '');
          const newRel = toPosix(tokens[++i] ?? '');
          if (oldRel) candidates.set(oldRel, { tracked: true });
          if (newRel) candidates.set(newRel, { tracked: false });
        } else {
          const rel = toPosix(tokens[++i] ?? '');
          if (rel) candidates.set(rel, { tracked: statusToken !== 'A' });
        }
      }
    }
    const untrackedOut = await runGit(git, ['ls-files', '--others', '--exclude-standard', '-z'], codeRoot);
    for (const raw of untrackedOut.split('\0').filter(Boolean)) {
      const rel = toPosix(raw);
      if (!candidates.has(rel)) candidates.set(rel, { tracked: false });
    }
    for (const [rawPath, meta] of [...candidates.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (!isAllowedRepoPath(rawPath)) continue;
      let beforeText = null;
      if (hasHead && meta.tracked) {
        try { beforeText = await runGit(git, ['show', `HEAD:${rawPath}`], codeRoot); }
        catch { beforeText = null; }
      }
      let afterText = null;
      try { afterText = await readFile(join(codeRoot, ...rawPath.split('/')), 'utf8'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const diff = createUnifiedDiff(rawPath, beforeText, afterText);
      if (!diff.patch) continue;
      assertCleanReportText(diff.patch, sanitizeCtx);
      changes.push({ path: rawPath, status: diff.status, additions: diff.additions, deletions: diff.deletions });
      patches.push(diff.patch);
    }
    return { source: 'git', baseCommit, changes, patch: patches.join('') };
  }

  // Fallback for release ZIP / non-git folders: compare against `.bridge/source-baseline`.
  const rootDir = baselineDir(stateRoot);
  const manifestPath = join(rootDir, 'manifest.json');
  if (!await exists(manifestPath)) {
    return { source: 'baseline-missing', baseCommit: null, changes: [], patch: '' };
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const currentFiles = await walkTrackableFiles(codeRoot, { baselineOnly: true });
  const allPaths = [...new Set([...Object.keys(manifest.files ?? {}), ...currentFiles])].sort();
  for (const relPath of allPaths) {
    if (!isAllowedRepoPath(relPath, { baselineOnly: true })) continue;
    const baseEntry = manifest.files?.[relPath];
    let beforeText = null, afterText = null;
    if (baseEntry) {
      try { beforeText = await readFile(join(rootDir, 'files', ...relPath.split('/')), 'utf8'); }
      catch { beforeText = null; }
    }
    try { afterText = await readFile(join(codeRoot, ...relPath.split('/')), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (beforeText !== null && afterText !== null && baseEntry && sha256(Buffer.from(afterText, 'utf8')) === baseEntry.sha256) continue;
    const diff = createUnifiedDiff(relPath, beforeText, afterText);
    if (!diff.patch) continue;
    assertCleanReportText(diff.patch, sanitizeCtx);
    changes.push({ path: relPath, status: diff.status, additions: diff.additions, deletions: diff.deletions });
    patches.push(diff.patch);
  }
  return { source: 'source-baseline', baseCommit: null, baselineVersion: manifest.bridgeVersion ?? null, changes, patch: patches.join('') };
}

// --------------------------------------------------------- Incident Capture

export const incidentsDir = stateRoot => join(stateRoot, '.bridge', 'incidents');

/** Distinguish caller syntax/auth input mistakes from runtime/environment/transport errors worth capturing. */
export function isIgnorableCliError(error, command) {
  const message = String(error?.message ?? '');
  if (!command || ['incident', 'incidents', 'repair', 'doctor', 'report', 'report-config', 'reports', 'intake'].includes(command)) return true;
  return [
    /^Usage: agent-bridge /,
    /^Expected --option value$/,
    /^Duplicate option$/,
    /^--[a-z-]+ must be true or false$/,
    /sender token is required/i,
    /Sender token does not match/i,
    /Token does not match/i,
    /at least \d+ characters/i,
    /already registered/i,
    /name must match/i,
    /label must be/i,
    /mode must be/i,
    /Only intended recipient/i,
    /Only the recipient/i,
    /cannot send to itself/i,
    /config\.json is missing/i,
  ].some(pattern => pattern.test(message));
}

function extractTopFrame(sanitizedStack) {
  if (typeof sanitizedStack !== 'string' || !sanitizedStack) return '';
  const lines = sanitizedStack.split('\n').map(line => line.trim()).filter(line => line.startsWith('at '));
  return lines[0]?.slice(0, 160) ?? '';
}

export function computeIncidentFingerprint({ surface = 'cli', command = 'unknown', code = 'UNCLASSIFIED', phase = 'unknown', topFrame = '', summary = '' }) {
  return sha256(JSON.stringify(['agent-bridge-incident.v1', surface, command, code, phase, topFrame || summary.slice(0, 120)]));
}

async function readCachedEnvironment(stateRoot, codeRoot) {
  const bridgeVersion = await readBridgeVersion(codeRoot);
  const apps = {};
  try {
    const receipt = JSON.parse(await readFile(join(stateRoot, '.bridge', 'install-receipt.json'), 'utf8'));
    for (const agent of AGENTS) {
      if (receipt?.detected?.[agent]) apps[agent] = { installed: Boolean(receipt.detected[agent].installed), version: receipt.detected[agent].version ?? null };
    }
  } catch { /* Optional install receipt. */ }
  try {
    const verified = await loadVerifiedAppVersions(stateRoot);
    for (const agent of AGENTS) {
      if (verified?.apps?.[agent]?.version) {
        apps[agent] = { ...(apps[agent] ?? {}), verifiedVersion: verified.apps[agent].version };
      }
    }
  } catch { /* Optional verified versions. */ }
  return {
    platform: process.platform,
    arch: process.arch,
    osRelease: osRelease(),
    nodeVersion: process.version,
    bridgeVersion,
    apps,
  };
}

/** Record a sanitized local incident under `.bridge/incidents/`. Deduplicates per day + error signature. */
export async function recordIncident({
  stateRoot,
  codeRoot = DEFAULT_CODE_ROOT,
  surface = 'cli',
  command = 'unknown',
  optionNames = [],
  error,
  transportFailure,
  createStateIfMissing = false,
  forceNew = false,
  context = {},
  now = () => new Date(),
} = {}) {
  stateRoot = resolve(stateRoot ?? codeRoot);
  codeRoot = resolve(codeRoot);
  const bridgeStateDir = join(stateRoot, '.bridge');
  if (!createStateIfMissing && !await exists(bridgeStateDir)) return null;

  const sanitizeCtx = { root: stateRoot, codeRoot, ...context };
  const rawMessage = typeof error === 'string' ? error : (error?.message ?? transportFailure?.summary ?? 'Unknown bridge error');
  const sanitizedMessage = sanitizeReportText(String(rawMessage), sanitizeCtx).slice(0, 1000);
  const rawStack = typeof error?.stack === 'string' ? error.stack : '';
  const sanitizedStack = rawStack
    ? sanitizeReportText(rawStack, sanitizeCtx).split('\n').slice(0, 15).join('\n')
    : null;
  const code = String(transportFailure?.code ?? error?.code ?? 'BRIDGE_RUNTIME_ERROR').slice(0, 80);
  const phase = String(transportFailure?.phase ?? error?.delivery?.phase ?? 'runtime').slice(0, 40);
  const reason = transportFailure?.reason ? String(transportFailure.reason).slice(0, 80) : null;
  const topFrame = extractTopFrame(sanitizedStack ?? '');
  const fingerprint = computeIncidentFingerprint({ surface, command, code, phase, topFrame, summary: sanitizedMessage });
  const at = now();
  const baseId = `inc-${dayStamp(at)}-${fingerprint.slice(0, 12)}`;
  const incidentId = forceNew ? `inc-${dayStamp(at)}-${sha256(fingerprint + ':' + randomUUID()).slice(0, 12)}` : baseId;

  const dir = incidentsDir(stateRoot);
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, `${incidentId}.json`);
  let previous = null;
  if (!forceNew) {
    try { previous = JSON.parse(await readFile(filePath, 'utf8')); }
    catch (readErr) { if (readErr.code !== 'ENOENT') previous = null; }
  }

  const environment = await readCachedEnvironment(stateRoot, codeRoot);
  const flags = [...new Set((optionNames ?? []).filter(name => typeof name === 'string' && /^[a-z0-9-]+$/i.test(name)))].slice(0, 30);
  const record = {
    contract: INCIDENT_CONTRACT,
    incidentId,
    fingerprint,
    createdAt: previous?.createdAt ?? at.toISOString(),
    updatedAt: at.toISOString(),
    occurrences: (previous?.occurrences ?? 0) + 1,
    surface,
    command,
    flags,
    error: {
      code,
      ...(reason ? { reason } : {}),
      phase,
      message: sanitizedMessage,
      ...(sanitizedStack ? { stack: sanitizedStack } : {}),
      ...(transportFailure?.action ? { suggestedAction: sanitizeReportText(String(transportFailure.action), sanitizeCtx) } : {}),
    },
    environment,
    resolution: previous?.resolution ?? {
      status: 'open',
      actions: [],
      fixedFiles: [],
      summary: null,
      verifiedByTest: false,
    },
  };
  await replaceJson(filePath, record);
  return record;
}

export async function readIncident(stateRoot, incidentId) {
  if (!INCIDENT_ID_RE.test(String(incidentId ?? ''))) {
    throw new Error('Incident ID must match inc-YYYYMMDD-<12 hex chars>');
  }
  const filePath = join(incidentsDir(resolve(stateRoot)), `${incidentId}.json`);
  try { return JSON.parse(await readFile(filePath, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error('Incident not found: ' + incidentId);
    throw error;
  }
}

export async function listIncidents(stateRoot, { status = 'all' } = {}) {
  const dir = incidentsDir(resolve(stateRoot));
  let names = [];
  try { names = await readdir(dir); }
  catch (error) { if (error.code === 'ENOENT') return { incidents: [] }; throw error; }
  const rows = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const item = JSON.parse(await readFile(join(dir, name), 'utf8'));
      if (item?.contract !== INCIDENT_CONTRACT) continue;
      if (status !== 'all' && item.resolution?.status !== status) continue;
      rows.push(item);
    } catch { /* Skip unreadable partial files. */ }
  }
  rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return { incidents: rows };
}

export async function updateIncidentResolution(stateRoot, incidentId, patch = {}, { now = () => new Date() } = {}) {
  const current = await readIncident(stateRoot, incidentId);
  const updated = {
    ...current,
    updatedAt: now().toISOString(),
    resolution: {
      ...(current.resolution ?? {}),
      ...patch,
      actions: [...new Set([...(current.resolution?.actions ?? []), ...(patch.actions ?? [])])],
      fixedFiles: [...new Set([...(current.resolution?.fixedFiles ?? []), ...(patch.fixedFiles ?? [])])],
    },
  };
  await replaceJson(join(incidentsDir(resolve(stateRoot)), `${incidentId}.json`), updated);
  return updated;
}

// --------------------------------------------------------- Local Self-Repair (`repair` / `doctor`)

function buildAgentFixPlaybook({ stateRoot, codeRoot, incident }) {
  const targetHint = incident?.error?.stack?.match(/<BRIDGE_ROOT>[\\/]([^\s:)]+)/)?.[1] ?? 'src/';
  return {
    summary: 'If deterministic state repair did not resolve the error, fix the root cause locally for the user, run tests, finish the user task, and submit a sanitized report or fix branch.',
    targetHint,
    steps: [
      `1. Inspect incident details: agent-bridge incident --root "${stateRoot}" --id "${incident?.incidentId ?? '<INCIDENT_ID>'}"`,
      `2. Ensure source baseline exists before editing code: agent-bridge repair --root "${stateRoot}"`,
      `3. Apply the minimal code fix under "${codeRoot}" (keep changes inside src/, bin/, installer/, config/, test/) and verify with: node --test`,
      `4. Record verification on the incident: agent-bridge repair --root "${stateRoot}" --incident "${incident?.incidentId ?? '<INCIDENT_ID>'}" --mark-fixed "<one-line root cause and fix>" --verified-by-test true`,
      `5. Preview sanitized report & diff: agent-bridge report --root "${stateRoot}" --incident "${incident?.incidentId ?? '<INCIDENT_ID>'}" --dry-run true`,
      `6. With user approval (or reporting.autoSubmit=true), push a fix branch or open an issue: agent-bridge report --root "${stateRoot}" --incident "${incident?.incidentId ?? '<INCIDENT_ID>'}" --mode auto`,
    ],
  };
}

async function latestValidConfigBackup(bridgeDir) {
  let names = [];
  try { names = await readdir(bridgeDir); } catch { return null; }
  const backups = names.filter(name => /^config\.backup-.+\.json$/.test(name)).sort().reverse();
  for (const name of backups) {
    try {
      const parsed = JSON.parse(await readFile(join(bridgeDir, name), 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { name, value: parsed };
    } catch { /* Try older backup. */ }
  }
  return null;
}

/** Safe local diagnosis and self-repair for users encountering setup, state, skill, or queue errors. */
export async function repairBridge(bridge, {
  codeRoot = DEFAULT_CODE_ROOT,
  home = homedir(),
  incidentId,
  dryRun = false,
  fixSkills = true,
  flush = false,
  restoreBaseline = false,
  restorePaths,
  markFixed,
  verifiedByTest,
  now = () => new Date(),
} = {}) {
  const stateRoot = resolve(bridge.root);
  codeRoot = resolve(codeRoot);
  const bridgeDir = join(stateRoot, '.bridge');
  const stamp = now().toISOString().replace(/[:.]/g, '-');
  const repairs = [], findings = [];

  if (restoreBaseline) {
    if (dryRun) {
      findings.push({ code: 'restore-baseline-planned', severity: 'info', detail: 'Would restore modified files from .bridge/source-baseline.' });
    } else {
      const restored = await restoreSourceBaseline({ codeRoot, stateRoot, paths: restorePaths });
      repairs.push({ action: 'restored-source-baseline', files: restored.restored });
    }
  }

  return withEndpointLock(configLockKey(stateRoot), async () => {
    // 1. Ensure state folders exist.
    for (const folder of ['messages', 'receipts', 'incidents']) {
      const target = join(bridgeDir, folder);
      if (!await exists(target)) {
        findings.push({ code: 'missing-state-folder', severity: 'low', target: `.bridge/${folder}` });
        if (!dryRun) {
          await mkdir(target, { recursive: true });
          repairs.push({ action: 'created-state-folder', target: `.bridge/${folder}` });
        }
      }
    }

    // 2. Check and repair `.bridge/config.json` if missing or damaged.
    const cfgFile = configPath(stateRoot);
    let settings = { version: 1, agents: {} };
    if (!await exists(cfgFile)) {
      findings.push({ code: 'missing-config', severity: 'medium', detail: '.bridge/config.json is missing.' });
      if (!dryRun) {
        await replaceJson(cfgFile, settings);
        repairs.push({ action: 'initialized-config', target: '.bridge/config.json' });
      }
    } else {
      let valid = false;
      try {
        const parsed = JSON.parse((await readFile(cfgFile, 'utf8')).replace(/^\uFEFF/, ''));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            && (parsed.agents === undefined || (parsed.agents && typeof parsed.agents === 'object' && !Array.isArray(parsed.agents)))) {
          settings = { version: 1, agents: {}, ...parsed };
          valid = true;
        }
      } catch { valid = false; }
      if (!valid) {
        const backup = await latestValidConfigBackup(bridgeDir);
        findings.push({
          code: 'corrupt-config',
          severity: 'high',
          detail: backup ? `Corrupt .bridge/config.json; valid backup ${backup.name} available.` : 'Corrupt .bridge/config.json; no valid backup found.',
        });
        if (!dryRun) {
          const corruptCopy = `config.corrupt-${stamp}.json`;
          await copyFile(cfgFile, join(bridgeDir, corruptCopy)).catch(() => {});
          settings = backup ? backup.value : { version: 1, agents: {} };
          await replaceJson(cfgFile, settings);
          repairs.push({
            action: backup ? 'restored-config-from-backup' : 'reinitialized-corrupt-config',
            backupUsed: backup?.name ?? null,
            quarantinedAs: `.bridge/${corruptCopy}`,
          });
        }
      }
    }

    // 3. Check and repair damaged `.bridge/verified-app-versions.json`.
    const versionBaseline = await loadVerifiedAppVersions(stateRoot);
    if (versionBaseline.source === 'invalid') {
      findings.push({ code: 'corrupt-verified-versions', severity: 'medium', detail: `.bridge/${APP_VERSIONS_FILE} is unreadable or invalid.` });
      if (!dryRun) {
        const badPath = join(bridgeDir, APP_VERSIONS_FILE);
        const quarantine = join(bridgeDir, `verified-app-versions.corrupt-${stamp}.json`);
        await rename(badPath, quarantine).catch(() => unlink(badPath).catch(() => {}));
        repairs.push({ action: 'quarantined-corrupt-app-versions', target: `.bridge/${APP_VERSIONS_FILE}` });
      }
    }

    // 4. Clean expired join confirmation codes (>15 min) and stale pending-new records (>24 h).
    const cutoffJoin = now().getTime() - 15 * 60 * 1000;
    const cutoffPendingNew = now().getTime() - 24 * 60 * 60 * 1000;
    for (const [sub, cutoff, actionName] of [['joins', cutoffJoin, 'cleaned-expired-joins'], ['pending-new', cutoffPendingNew, 'cleaned-stale-pending-new']]) {
      const folder = join(bridgeDir, sub);
      let entries = [];
      try { entries = await readdir(folder); } catch { continue; }
      const stale = [];
      for (const name of entries) {
        if (!name.endsWith('.json')) continue;
        const itemPath = join(folder, name);
        const info = await stat(itemPath).catch(() => null);
        if (info && info.mtimeMs < cutoff) stale.push({ name, itemPath });
      }
      if (stale.length) {
        findings.push({ code: `stale-${sub}`, severity: 'low', count: stale.length });
        if (!dryRun) {
          for (const row of stale) await unlink(row.itemPath).catch(() => {});
          repairs.push({ action: actionName, count: stale.length });
        }
      }
    }

    // 5. Re-sync `.bridge/routing-profile.json` for 2-app / 3-app configurations.
    if (!dryRun) {
      try {
        const registered = AGENTS.filter(app => settings?.agents?.[app]);
        const synced = await syncStateRoutingProfile(stateRoot, registered);
        if (synced?.state === 'written' || synced?.state === 'removed') {
          repairs.push({ action: 'synced-routing-profile', state: synced.state });
        }
      } catch (err) {
        findings.push({ code: 'routing-profile-sync-warning', severity: 'low', detail: err.message });
      }
    }

    // 6. Ensure source baseline snapshot exists so any subsequent local code fixes can be diffed.
    if (!await exists(join(baselineDir(stateRoot), 'manifest.json'))) {
      findings.push({ code: 'missing-source-baseline', severity: 'low', detail: 'No source baseline recorded yet for non-git diffing.' });
      if (!dryRun) {
        const captured = await ensureSourceBaseline({ codeRoot, stateRoot, now });
        if (captured.captured) repairs.push({ action: 'captured-source-baseline', fileCount: captured.fileCount });
      }
    }

    // 7. Check and sync managed skills installed by Setup (without overwriting user-modified files).
    if (fixSkills) {
      let receipt = null;
      try { receipt = JSON.parse(await readFile(join(bridgeDir, 'install-receipt.json'), 'utf8')); } catch { receipt = null; }
      const selectedApps = Array.isArray(receipt?.selected) ? receipt.selected.filter(app => AGENTS.includes(app)) : [];
      if (selectedApps.length >= 2) {
        try {
          const LABEL = { codex: 'Codex', claude: 'Claude', gemini: 'Antigravity(Gemini)' };
          const psQuote = value => String(value).replaceAll("'", "''");
          const profile = routingProfileForApps(await loadRoutingProfile(DEFAULT_ROUTING_PROFILE), selectedApps);
          const roleName = { logic: '논리·코딩', backend: '백엔드', analysis: '분석', coordination: '조율', supervision: '감독·검토', writing: '글쓰기', revision: '개고·다듬기' };
          const rolesTable = ['| task-type | 하는 일 | 맡는 앱 |', '|---|---|---|', ...profile.routes.map(route =>
            `| \`${route.taskType}\` | ${roleName[route.taskType] ?? route.taskType} | ${LABEL[route.app]}${route.reassignedFrom ? ` (원래 ${LABEL[route.reassignedFrom]})` : ''} |`)].join('\n');
          const missing = [];
          if (!selectedApps.includes('codex')) missing.push('- Codex가 없어 논리·코딩·분석은 다른 앱이 맡는다. 닫힌 Claude 채팅을 자동으로 다시 여는 기능도 쓸 수 없다. 메시지는 대기했다가 그 채팅을 다시 열면 전달된다.');
          if (!selectedApps.includes('claude')) missing.push('- Claude가 없어 조율·감독은 Codex가 맡는다.');
          if (!selectedApps.includes('gemini')) missing.push('- Antigravity가 없어 글쓰기·개고는 Claude(없으면 Codex)가 맡는다.');
          const files = await renderSkillFiles(join(codeRoot, 'installer', 'skill-template'), {
            apps: selectedApps,
            vars: {
              APPS: selectedApps.map(app => LABEL[app]).join(', '),
              NODE_PS: psQuote(receipt.node || process.execPath),
              CLI_PS: psQuote(join(codeRoot, 'bin', 'agent-bridge.mjs')),
              ROOT_PS: psQuote(stateRoot),
              ROLES: rolesTable,
              MISSING: missing.length ? missing.join('\n') : '- 세 앱이 모두 연결되어 기본 분업을 그대로 쓴다.',
            },
          });
          const targets = skillTargets(resolve(home));
          for (const app of selectedApps) {
            const plan = await planSkillInstall({ target: targets[app], files, replace: false });
            if (plan.conflicts.length) {
              findings.push({ code: 'skill-conflict', severity: 'medium', app, conflicts: plan.conflicts });
            } else if (!plan.manifestCurrent && (plan.changes.length || plan.removals.length)) {
              findings.push({ code: 'skill-outdated', severity: 'low', app, changes: plan.changes.length });
              if (!dryRun) {
                const applied = await applySkillInstall(plan, files, {
                  backupDir: join(bridgeDir, 'skill-backups', `repair-${stamp}`, app),
                  now,
                });
                repairs.push({ action: 'updated-managed-skill', app, written: applied.written, removed: applied.removed });
              }
            }
          }
        } catch (err) {
          findings.push({ code: 'skill-check-failed', severity: 'low', detail: err.message });
        }
      }
    }

    // 8. Optionally flush unsubmitted queued messages when requested.
    let flushResult = null;
    if (flush && !dryRun && typeof bridge.flush === 'function') {
      try {
        flushResult = await bridge.flush({ onlyUnsubmitted: true });
        const deliveredCount = (flushResult.results ?? []).filter(row => row.resumed).length;
        if (deliveredCount > 0) repairs.push({ action: 'flushed-queued-messages', delivered: deliveredCount, inspected: flushResult.inspected });
      } catch (err) {
        findings.push({ code: 'flush-failed', severity: 'low', detail: err.message });
      }
    }

    // 9. Inspect local code changes and update linked incident if requested.
    const localChanges = await collectLocalFixChanges({ codeRoot, stateRoot, context: { home } }).catch(() => ({ source: 'unavailable', changes: [], patch: '' }));
    let incident = null;
    if (incidentId) {
      incident = await readIncident(stateRoot, incidentId);
      if (!dryRun && (markFixed || repairs.length > 0)) {
        const fixedFiles = localChanges.changes.map(row => row.path);
        const status = markFixed
          ? (fixedFiles.length ? 'fixed-in-code' : 'repaired-locally')
          : (incident.resolution?.status === 'open' && repairs.length > 0 ? 'repaired-locally' : incident.resolution?.status ?? 'open');
        incident = await updateIncidentResolution(stateRoot, incidentId, {
          status,
          actions: repairs.map(row => row.action),
          fixedFiles,
          ...(markFixed ? { summary: sanitizeReportText(markFixed, { root: stateRoot, codeRoot, home }) } : {}),
          ...(verifiedByTest !== undefined ? { verifiedByTest: Boolean(verifiedByTest) } : {}),
        }, { now });
      }
    } else {
      const openList = await listIncidents(stateRoot, { status: 'open' });
      incident = openList.incidents[0] ?? null;
    }

    return {
      ok: true,
      dryRun,
      checkedAt: now().toISOString(),
      repairsApplied: repairs.length,
      repairs,
      findings,
      localFixChanges: {
        source: localChanges.source,
        count: localChanges.changes.length,
        files: localChanges.changes,
      },
      ...(flushResult ? { flush: { inspected: flushResult.inspected, resumed: (flushResult.results ?? []).filter(r => r.resumed).length } } : {}),
      ...(incident ? { incident: { incidentId: incident.incidentId, status: incident.resolution?.status, error: incident.error } } : {}),
      agentFixPlaybook: buildAgentFixPlaybook({ stateRoot, codeRoot, incident }),
    };
  });
}
