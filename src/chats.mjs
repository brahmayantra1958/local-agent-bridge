import { readFile, readdir, open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverClaude, readClaudeRecipientClass } from './adapters/claude.mjs';
import { callAntigravitySidecar } from './antigravity-sidecar.mjs';
import { readAntigravityTranscript } from './antigravity-transcript.mjs';
import { readCodexExecutionEvidence, readFirstLine, readTailLines } from './execution-evidence.mjs';
import { readClaudeRecipientMode, claudePermissionClass } from './claude-inbound.mjs';
import { findClaudeTranscript } from './claude-observation.mjs';
import { findCodexRollout } from './codex-observation.mjs';
import { autoExecutionPolicy, readJsonFile } from './join.mjs';
import { normalizeSession, sessionMatches, parseChatAddress, idSession, sessionRef } from './session-routing.mjs';
export { parseChatAddress, idSession };

// Chats of the three desktop apps, read from each app's own local records, so a
// chat can be addressed without registering it first:
// - Codex: ~/.codex/session_index.jsonl (titles) and rollouts (cwd, model, approval policy);
// - Claude: live sessions in ~/.claude/sessions and their transcripts (model, permission mode);
// - Antigravity: managed conversations and the app's local hook transcripts.
// The running chat is identified from what each app puts in its command
// environment (CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID, ANTIGRAVITY_CONVERSATION_ID),
// or else from this command line in the app's own recent history. Read-only.

export const CHAT_APPS = Object.freeze(['codex', 'claude', 'gemini']);
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOST = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;
const EAGER = 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER';
const RECENT_COMMAND_MS = 10 * 60 * 1000;
const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const isoTime = value => {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;
  const normalized = typeof value === 'string'
    ? value.trim().replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/, '$1T$2').replace(/(\.\d{3})\d+/, '$1')
    : '';
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
};
const timeOf = value => Date.parse(value ?? '') || 0;
const newestFirst = (a, b) => timeOf(b.updatedAt) - timeOf(a.updatedAt);
const codexClass = policy => policy ? (policy === 'never' ? 'bypass' : 'prompting') : null;
const geminiClass = policy => policy ? (policy === EAGER ? 'bypass' : 'prompting') : null;

/** Envelope route of a listed chat (identities only). */
export function chatIdentity(app, chat) {
  if (app === 'codex') return normalizeSession('codex', { threadId: chat.threadId });
  if (app === 'claude') return normalizeSession('claude', { ...(chat.sessionId ? { sessionId: chat.sessionId } : {}),
    ...(chat.hostSessionId ? { hostSessionId: chat.hostSessionId } : {}) });
  return normalizeSession('gemini', { conversationId: chat.conversationId, ...(chat.projectId ? { projectId: chat.projectId } : {}) });
}

/** The id to write after `app:` for a session (Claude's host id survives runtime restarts). */
export const chatRef = sessionRef;

export function chatSummary(chat) {
  if (!chat) return null;
  const keys = ['app', 'threadId', 'sessionId', 'hostSessionId', 'conversationId', 'projectId', 'title', 'updatedAt',
    'model', 'permissionClass', 'subagent'];
  return Object.fromEntries(keys.filter(key => chat[key] !== undefined && chat[key] !== null).map(key => [key, chat[key]]));
}

const normalizeTitle = value => String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

/** Pick one chat: by id, by exact title, then by a title containing the text;
 * without a selector, the most recently active top-level chat. Several title
 * matches resolve to the most recent one, reported as ambiguous. `exclude` (the
 * sending chat of the same app) is never picked when another chat qualifies. */
export function selectChat(app, selector, chats, { exclude } = {}) {
  const isExcluded = row => { try { return Boolean(exclude) && sessionMatches(app, chatIdentity(app, row), exclude); } catch { return false; } };
  const all = (Array.isArray(chats) ? chats : []).filter(chat => chat && (chat.app ?? app) === app);
  const rows = selector ? all : all.filter(row => !isExcluded(row));
  const ranked = list => [...list].sort((a, b) => (b.rollout !== false) - (a.rollout !== false) || newestFirst(a, b));
  if (!selector) {
    const chat = ranked(rows.filter(row => !row.subagent && row.rollout !== false))[0];
    return chat ? { chat, matchedBy: 'most-recent' } : null;
  }
  const wanted = idSession(app, selector);
  if (wanted) {
    const chat = rows.find(row => { try { return sessionMatches(app, chatIdentity(app, row), wanted); } catch { return false; } });
    return { chat: chat ?? null, session: chat ? chatIdentity(app, chat) : wanted, matchedBy: 'id' };
  }
  const title = normalizeTitle(selector);
  let matches = rows.filter(row => row.title && normalizeTitle(row.title) === title), matchedBy = 'title';
  if (!matches.length) { matches = rows.filter(row => row.title && normalizeTitle(row.title).includes(title)); matchedBy = 'title-partial'; }
  if (!matches.length) return null;
  if (matches.some(row => !isExcluded(row))) matches = matches.filter(row => !isExcluded(row));
  const sorted = ranked(matches);
  return { chat: sorted[0], matchedBy,
    ...(sorted.length > 1 ? { ambiguous: true, candidates: sorted.map(chatSummary) } : {}) };
}

// ---------------------------------------------------------------- Codex

export function codexHomeOf({ home, codexHome, env = process.env } = {}) {
  if (codexHome) return codexHome;
  if (home) return join(home, '.codex');
  return env.CODEX_HOME || join(homedir(), '.codex');
}

/** thread id → last thread_name and newest update time, from the app's own index. */
export async function readCodexSessionIndex(codexHome) {
  let content;
  try { content = await readFile(join(codexHome, 'session_index.jsonl'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return new Map(); throw error; }
  const rows = new Map();
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!ID.test(row?.id ?? '')) continue;
    const previous = rows.get(row.id), updatedAt = isoTime(row.updated_at);
    rows.set(row.id, { title: text(row.thread_name) ?? previous?.title ?? null,
      updatedAt: timeOf(updatedAt) >= timeOf(previous?.updatedAt) ? updatedAt ?? previous?.updatedAt ?? null : previous.updatedAt });
  }
  return rows;
}

async function rolloutFiles(directory) {
  const files = [];
  async function walk(current) {
    let entries;
    try { entries = await readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) files.push(path);
    }
  }
  await walk(directory);
  return files;
}

async function codexRolloutMeta(path) {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const row = JSON.parse(await readFirstLine(handle, size));
    if (row?.type !== 'session_meta' || !ID.test(row.payload?.id ?? '')) return null;
    return { sessionId: row.payload.id, parentThreadId: ID.test(row.payload.parent_thread_id ?? '') ? row.payload.parent_thread_id : null,
      cwd: text(row.payload.cwd) };
  } finally { await handle.close(); }
}

/** Every Codex thread in the index or with a rollout, newest first. */
export async function listCodexChats({ home, codexHome, env, includeModel = true } = {}) {
  const base = codexHomeOf({ home, codexHome, env });
  const index = await readCodexSessionIndex(base);
  const rollouts = new Map();
  for (const path of await rolloutFiles(join(base, 'sessions'))) {
    let info, facts;
    try {
      info = await stat(path);
      facts = includeModel ? await readCodexExecutionEvidence(path, { tail: true }) : await codexRolloutMeta(path);
    } catch { continue; }
    if (!facts?.sessionId) continue;
    const previous = rollouts.get(facts.sessionId);
    if (!previous || info.mtimeMs > previous.mtimeMs) rollouts.set(facts.sessionId, { ...facts, path, mtimeMs: info.mtimeMs });
  }
  const chats = [...new Set([...index.keys(), ...rollouts.keys()])].map(threadId => {
    const entry = index.get(threadId), rollout = rollouts.get(threadId);
    const updatedAt = [entry?.updatedAt, rollout ? isoTime(rollout.mtimeMs) : null].filter(Boolean)
      .sort((a, b) => timeOf(b) - timeOf(a))[0] ?? null;
    return { app: 'codex', threadId, title: entry?.title ?? null, updatedAt, cwd: rollout?.cwd ?? null,
      ...(includeModel ? { model: rollout?.observedModel ?? null, effort: rollout?.observedEffort ?? null,
        approvalPolicy: rollout?.approvalPolicy ?? null, sandbox: rollout?.sandbox ?? null,
        permissionClass: codexClass(rollout?.approvalPolicy) } : {}),
      ...(rollout?.parentThreadId ? { parentThreadId: rollout.parentThreadId, subagent: true } : {}),
      rollout: Boolean(rollout) };
  });
  return chats.sort(newestFirst);
}

async function codexChatFacts(threadId, base) {
  const location = await findCodexRollout({ threadId }, {}, { codexHome: base }).catch(() => null);
  if (!location?.path) return null;
  return readCodexExecutionEvidence(location.path, { tail: true }).catch(() => null);
}

// ---------------------------------------------------------------- Claude

/** Latest assistant model and user permission mode, read back from the end of the transcript. */
async function claudeTranscriptFacts(sessionId, home) {
  let location;
  try { location = await findClaudeTranscript({ sessionId }, { home }); } catch { location = null; }
  const facts = { model: null, permissionMode: null };
  if (!location?.path) return facts;
  let handle;
  try { handle = await open(location.path, 'r'); } catch { return facts; }
  try {
    const { size } = await handle.stat();
    for (let length = 256 * 1024; ; length *= 4) {
      const { lines, whole } = await readTailLines(handle, size, length);
      for (let index = lines.length - 1; index >= 0 && (!facts.model || !facts.permissionMode); index--) {
        const line = lines[index];
        const wantsModel = !facts.model && line.includes('"model"'), wantsMode = !facts.permissionMode && line.includes('"permissionMode"');
        if (!wantsModel && !wantsMode) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if ((row.sessionId ?? row.session_id ?? sessionId) !== sessionId) continue;
        const model = row?.message?.model;
        if (wantsModel && row.type === 'assistant' && typeof model === 'string' && model && model !== '<synthetic>') facts.model = model;
        if (wantsMode && row.type === 'user' && typeof row.permissionMode === 'string') facts.permissionMode = row.permissionMode;
      }
      if (facts.model && facts.permissionMode || whole) break;
    }
  } catch { /* Metadata only; a partial reading stays partial. */ } finally { await handle.close(); }
  return facts;
}

/** Running Claude chats (Desktop and CLI sessions with a live process), newest first. */
export async function listClaudeChats({ home = homedir(), discover = discoverClaude, includeModel = true } = {}) {
  const chats = [];
  for (const row of await discover({ home })) {
    if (!ID.test(row?.sessionId ?? '')) continue;
    const chat = { app: 'claude', sessionId: row.sessionId, ...(HOST.test(row.hostSessionId ?? '') ? { hostSessionId: row.hostSessionId } : {}),
      title: text(row.name), cwd: text(row.cwd), status: text(row.status), entrypoint: text(row.entrypoint),
      updatedAt: isoTime(row.updatedAt ?? row.statusUpdatedAt ?? row.startedAt) };
    if (includeModel) {
      const facts = await claudeTranscriptFacts(row.sessionId, home);
      Object.assign(chat, facts, { permissionClass: claudePermissionClass(facts.permissionMode) });
    }
    chats.push(chat);
  }
  return chats.sort(newestFirst);
}

// ---------------------------------------------------------------- Antigravity

/** Model (latest generator, else the latest planner selection) and auto-execution policy. */
export function antigravityTrajectoryFacts(result) {
  const steps = result?.trajectory?.steps ?? [];
  let model = null;
  for (let index = steps.length - 1; index >= 0 && !model; index--) {
    const step = steps[index], generator = step?.metadata?.generatorModel;
    if (typeof generator === 'string' && generator && !/UNSPECIFIED|UNKNOWN/i.test(generator)) { model = generator; break; }
    const config = step?.userInput?.userConfig ?? step?.userInput?.lastUserConfig, plan = config?.plannerConfig?.planModel;
    if (typeof plan === 'string' && plan && plan !== '0' && !/UNSPECIFIED|UNKNOWN/i.test(plan)) model = plan;
  }
  return { model, policy: autoExecutionPolicy(result) ?? null };
}

const globalGeminiPolicy = async home =>
  (await readJsonFile(join(home, '.gemini', 'config', 'config.json'), null).catch(() => null))?.userSettings?.autoExecutionPolicy ?? null;

function fileFolder(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('file:')) return null;
  try { return fileURLToPath(uri); } catch { return null; }
}

function firstWorkspaceFolder(rawUris) {
  if (typeof rawUris !== 'string' || !rawUris.trim()) return null;
  try {
    const parsed = JSON.parse(rawUris);
    return Array.isArray(parsed) ? fileFolder(parsed[0]) : null;
  } catch { return null; }
}

async function listAntigravitySummaryDb(home) {
  const dbPath = join(home, '.gemini', 'antigravity', 'conversation_summaries.db');
  try { await stat(dbPath); } catch { return null; }
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { return null; }
  let db;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const rows = db.prepare(`
      SELECT conversation_id, title, preview, step_count, last_modified_time,
             workspace_uris, status, project_id, parent_conversation_id, killed
      FROM conversation_summaries
      WHERE killed = 0 OR killed IS NULL
      ORDER BY last_modified_time DESC
    `).all();
    const seen = new Set(), chats = [];
    for (const row of rows) {
      const conversationId = row?.conversation_id;
      if (!ID.test(conversationId ?? '') || seen.has(conversationId)) continue;
      seen.add(conversationId);
      const parentId = row.parent_conversation_id;
      chats.push({
        app: 'gemini',
        conversationId,
        ...(IDENTIFIER.test(row.project_id ?? '') ? { projectId: row.project_id } : {}),
        title: text(row.title) ?? text(row.preview),
        updatedAt: isoTime(row.last_modified_time),
        status: text(row.status),
        stepCount: Number.isSafeInteger(row.step_count) ? row.step_count : null,
        cwd: firstWorkspaceFolder(row.workspace_uris),
        ...(ID.test(parentId ?? '') ? {
          parentConversationId: parentId,
          rootConversationId: parentId,
          subagent: true,
        } : {}),
      });
    }
    return chats;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore close error */ }
  }
}

function sidecarRowToChat(row, previous = null) {
  const { conversationId, projectId, parentConversationId, rootConversationId } = row ?? {};
  if (!ID.test(conversationId ?? '')) return null;
  const parent = ID.test(parentConversationId ?? '') ? parentConversationId : previous?.parentConversationId;
  const root = ID.test(rootConversationId ?? '') ? rootConversationId : (previous?.rootConversationId ?? parent);
  return {
    app: 'gemini',
    conversationId,
    ...(IDENTIFIER.test(projectId ?? '') ? { projectId } : previous?.projectId ? { projectId: previous.projectId } : {}),
    title: text(row.title) ?? previous?.title ?? null,
    updatedAt: isoTime(row.updatedAt) ?? previous?.updatedAt ?? null,
    status: text(row.status) ?? previous?.status ?? null,
    stepCount: previous?.stepCount ?? null,
    cwd: previous?.cwd ?? null,
    ...(parent ? { parentConversationId: parent, rootConversationId: root, subagent: true } : {}),
  };
}

async function paginateSidecarChats({ sidecar, home, pageSize = 25, maxPages = 40 }) {
  const seen = new Set(), tokens = new Set(), chats = [];
  let pageToken, pages = 0;
  do {
    const page = await sidecar('list', { pageSize, ...(pageToken ? { pageToken } : {}) }, { home });
    for (const row of page.conversations ?? []) {
      const mapped = sidecarRowToChat(row);
      if (!mapped || seen.has(mapped.conversationId)) continue;
      seen.add(mapped.conversationId);
      chats.push(mapped);
    }
    pages += 1;
    const next = text(page.nextPageToken);
    if (!next || tokens.has(next) || pages >= maxPages) break;
    tokens.add(next);
    pageToken = next;
  } while (true);
  return chats;
}

const TRANSCRIPT_MODEL_ENRICH_LIMIT = 30;

async function listManagedAntigravityChats({ sidecar, includeModel, home }) {
  let chats = null;
  if (sidecar === callAntigravitySidecar) {
    const [dbChats, recentPage] = await Promise.all([
      listAntigravitySummaryDb(home),
      sidecar('list', { pageSize: 20 }, { home, timeoutMs: 4500 }).catch(() => null),
    ]);
    if (dbChats !== null) {
      const byId = new Map(dbChats.map(chat => [chat.conversationId, chat]));
      for (const row of recentPage?.conversations ?? []) {
        const merged = sidecarRowToChat(row, byId.get(row?.conversationId));
        if (merged) byId.set(merged.conversationId, merged);
      }
      chats = [...byId.values()];
    } else if (recentPage) {
      const byId = new Map();
      for (const row of recentPage.conversations ?? []) {
        const mapped = sidecarRowToChat(row);
        if (mapped) byId.set(mapped.conversationId, mapped);
      }
      if (text(recentPage.nextPageToken)) {
        const rest = await paginateSidecarChats({ sidecar, home }).catch(() => []);
        for (const row of rest) if (!byId.has(row.conversationId)) byId.set(row.conversationId, row);
      }
      chats = [...byId.values()];
    } else {
      chats = await paginateSidecarChats({ sidecar, home });
    }
  } else {
    try {
      chats = await paginateSidecarChats({ sidecar, home });
    } catch (error) {
      const fallback = await listAntigravitySummaryDb(home);
      if (fallback === null) throw error;
      chats = fallback;
    }
  }
  chats.sort(newestFirst);
  if (includeModel) {
    const policy = await globalGeminiPolicy(home);
    const permissionClass = geminiClass(policy);
    const head = chats.slice(0, TRANSCRIPT_MODEL_ENRICH_LIMIT);
    await Promise.all(head.map(async chat => {
      const transcript = await readAntigravityTranscript(home, chat.conversationId).catch(() => null);
      Object.assign(chat, {
        model: antigravityTrajectoryFacts(transcript).model,
        stepCount: transcript?.numTotalSteps ?? chat.stepCount ?? null,
        autoExecutionPolicy: policy,
        permissionClass,
      });
    }));
    for (let index = TRANSCRIPT_MODEL_ENRICH_LIMIT; index < chats.length; index++) {
      Object.assign(chats[index], { model: null, autoExecutionPolicy: policy, permissionClass });
    }
  }
  return chats;
}

/** Conversations exposed by the managed app, newest first. */
export async function listAntigravityChats({ rpc, connection, includeModel = true, home = homedir(),
  sidecar = callAntigravitySidecar } = {}) {
  if (!rpc) return listManagedAntigravityChats({ sidecar, includeModel, home });
  const link = connection;
  const result = await rpc('GetAllCascadeTrajectories', {}, { connection: link });
  const chats = Object.entries(result?.trajectorySummaries ?? {}).filter(([id]) => ID.test(id)).map(([conversationId, row]) => {
    const meta = row?.trajectoryMetadata ?? {};
    const parent = ID.test(meta.parentConversationId ?? '') ? meta.parentConversationId : null;
    return { app: 'gemini', conversationId,
      ...(typeof meta.projectId === 'string' && IDENTIFIER.test(meta.projectId) ? { projectId: meta.projectId } : {}),
      title: text(row?.annotations?.title) ?? text(row?.summary), updatedAt: isoTime(row?.lastModifiedTime),
      status: text(row?.status), stepCount: Number.isSafeInteger(row?.stepCount) ? row.stepCount : null,
      cwd: fileFolder(row?.workspaces?.[0]?.workspaceFolderAbsoluteUri ?? meta.workspaceUris?.[0]),
      ...(parent ? { parentConversationId: parent, rootConversationId: ID.test(meta.rootConversationId ?? '') ? meta.rootConversationId : parent,
        subagent: true } : {}) };
  });
  if (includeModel) {
    const labels = new Map();
    try {
      for (const item of (await rpc('GetCascadeModelConfigData', {}, { connection: link }))?.clientModelConfigs ?? []) {
        const id = item?.modelOrAlias?.model;
        if (typeof id === 'string' && text(item.label)) labels.set(id, item.label.trim());
      }
    } catch { /* Model ids stay unlabeled. */ }
    let fallback;
    for (const chat of chats) {
      try {
        const facts = antigravityTrajectoryFacts(await rpc('GetCascadeTrajectory', { cascadeId: chat.conversationId, disableRehydration: true },
          { connection: link, timeoutMs: 60000 }));
        if (!facts.policy) facts.policy = fallback === undefined ? (fallback = await globalGeminiPolicy(home)) : fallback;
        Object.assign(chat, { model: facts.model ? labels.get(facts.model) ?? facts.model : null,
          ...(facts.model && labels.has(facts.model) ? { modelId: facts.model } : {}),
          autoExecutionPolicy: facts.policy, permissionClass: geminiClass(facts.policy) });
      } catch { Object.assign(chat, { model: null, permissionClass: null }); }
    }
  }
  return chats.sort(newestFirst);
}

// ---------------------------------------------------------------- Live permission class of a chat

/** bypass | prompting | null, from the chat's own current settings. Never throws. */
export async function chatPermissionClass(app, session, { home = homedir(), codexHome, env, rpc, connection,
  sidecar = callAntigravitySidecar } = {}) {
  try {
    if (app === 'claude') return await readClaudeRecipientClass(session, { home });
    if (app === 'codex') return codexClass((await codexChatFacts(session.threadId, codexHomeOf({ home, codexHome, env })))?.approvalPolicy);
    if (app === 'gemini') {
      if (!rpc) {
        const metadata = await sidecar('metadata', { conversationId: session.conversationId }, { home });
        return metadata.conversationId === session.conversationId ? geminiClass(await globalGeminiPolicy(home)) : null;
      }
      let policy = null;
      try {
        policy = autoExecutionPolicy(await rpc('GetCascadeTrajectory', { cascadeId: session.conversationId, disableRehydration: true },
          { connection, timeoutMs: 60000 })) ?? null;
      } catch { return null; }
      return geminiClass(policy ?? await globalGeminiPolicy(home));
    }
  } catch { /* Unknown stays unknown. */ }
  return null;
}

// ---------------------------------------------------------------- The running chat

const ENVIRONMENT = Object.freeze({ claude: 'CLAUDE_CODE_SESSION_ID', codex: 'CODEX_THREAD_ID', gemini: 'ANTIGRAVITY_CONVERSATION_ID' });

async function claudeFromEnvironment(sessionId, { env, home, discover }) {
  let row;
  try { row = (await discover({ home })).find(item => item.sessionId === sessionId); } catch { row = undefined; }
  const hostSessionId = HOST.test(env.CLAUDE_CODE_HOST_SESSION_ID ?? '') ? env.CLAUDE_CODE_HOST_SESSION_ID
    : HOST.test(row?.hostSessionId ?? '') ? row.hostSessionId : undefined;
  const mode = (await readClaudeRecipientMode({ sessionId }, { home }).catch(() => null))?.mode ?? null;
  return { detected: true, app: 'claude', session: normalizeSession('claude', { sessionId, ...(hostSessionId ? { hostSessionId } : {}) }),
    title: text(row?.name), permissionMode: mode, permissionClass: claudePermissionClass(mode), source: 'env:' + ENVIRONMENT.claude };
}

/** A Codex subagent thread answers for its top-level chat. */
async function codexThreadIdentity(threadId, base) {
  const seen = new Set();
  let current = threadId, facts = null;
  while (!seen.has(current)) {
    seen.add(current);
    facts = await codexChatFacts(current, base);
    if (!facts?.parentThreadId || !ID.test(facts.parentThreadId)) break;
    current = facts.parentThreadId;
  }
  const title = (await readCodexSessionIndex(base).catch(() => new Map())).get(current)?.title ?? null;
  return { threadId: current, title, facts, ...(current !== threadId ? { subagentThreadId: threadId } : {}) };
}

async function codexFromEnvironment(threadId, { home, codexHome, env }) {
  const found = await codexThreadIdentity(threadId, codexHomeOf({ home, codexHome, env }));
  return { detected: true, app: 'codex', session: normalizeSession('codex', { threadId: found.threadId }), title: found.title,
    permissionClass: codexClass(found.facts?.approvalPolicy), ...(found.facts?.observedModel ? { model: found.facts.observedModel } : {}),
    ...(found.subagentThreadId ? { subagentThreadId: found.subagentThreadId } : {}), source: 'env:' + ENVIRONMENT.codex };
}

/** An Antigravity subagent conversation answers for its root conversation. */
async function managedGeminiIdentity(conversationId, { sidecar, home }) {
  let current = conversationId, metadata;
  const visited = new Set();
  while (!visited.has(current)) {
    visited.add(current);
    const next = await sidecar('metadata', { conversationId: current }, { home }).catch(() => null);
    if (next?.conversationId !== current) break;
    metadata = next;
    const parent = next.rootConversationId !== current && ID.test(next.rootConversationId ?? '')
      ? next.rootConversationId : next.parentConversationId;
    if (!ID.test(parent ?? '') || visited.has(parent)) break;
    current = parent;
  }
  current = metadata?.conversationId ?? conversationId;
  const projectId = metadata?.projectId;
  return { conversationId: current, ...(IDENTIFIER.test(projectId ?? '') ? { projectId } : {}),
    title: text(metadata?.title), permissionClass: geminiClass(metadata ? await globalGeminiPolicy(home) : null),
    ...(current !== conversationId ? { subagentConversationId: conversationId } : {}) };
}

async function geminiConversationIdentity(conversationId, { rpc, connection, home, sidecar }) {
  if (!rpc) return managedGeminiIdentity(conversationId, { sidecar, home });
  let link = connection, summaries = null;
  try {
    summaries = (await rpc('GetAllCascadeTrajectories', {}, { connection: link }))?.trajectorySummaries ?? null;
  } catch { summaries = null; }
  const meta = id => summaries?.[id]?.trajectoryMetadata ?? {};
  const seen = new Set();
  let current = conversationId;
  while (summaries && !seen.has(current)) {
    seen.add(current);
    const parent = meta(current).parentConversationId;
    if (!ID.test(parent ?? '')) break;
    current = parent;
  }
  let policy = null;
  if (link) {
    try { policy = autoExecutionPolicy(await rpc('GetCascadeTrajectory', { cascadeId: current, disableRehydration: true }, { connection: link, timeoutMs: 60000 })) ?? null; }
    catch { policy = null; }
  }
  const projectId = meta(current).projectId;
  return { conversationId: current, ...(typeof projectId === 'string' && IDENTIFIER.test(projectId) ? { projectId } : {}),
    title: text(summaries?.[current]?.annotations?.title) ?? text(summaries?.[current]?.summary),
    permissionClass: geminiClass(policy ?? (link ? await globalGeminiPolicy(home) : null)),
    ...(current !== conversationId ? { subagentConversationId: conversationId } : {}) };
}

async function geminiFromEnvironment(conversationId, options) {
  const found = await geminiConversationIdentity(conversationId, options);
  return { detected: true, app: 'gemini', session: normalizeSession('gemini', { conversationId: found.conversationId,
    ...(found.projectId ? { projectId: found.projectId } : {}) }), title: found.title, permissionClass: found.permissionClass,
    ...(found.subagentConversationId ? { subagentConversationId: found.subagentConversationId } : {}), source: 'env:' + ENVIRONMENT.gemini };
}

/** Each marker as it may appear in an app's JSON history: raw, JSON-escaped once or twice. */
function markerForms(markers) {
  return (Array.isArray(markers) ? markers : []).filter(value => typeof value === 'string' && value.length >= 8)
    .map(value => { const once = JSON.stringify(value).slice(1, -1); return [...new Set([value, once, JSON.stringify(once).slice(1, -1)])]; });
}
const containsAll = (content, forms) => forms.every(variants => variants.some(variant => content.includes(variant)));

async function detectByCommandLine(apps, forms, { home, codexHome, env, rpc, connection, now, sidecar }) {
  const found = [];
  if (apps.includes('codex')) {
    const base = codexHomeOf({ home, codexHome, env });
    for (const path of await rolloutFiles(join(base, 'sessions'))) {
      let info;
      try { info = await stat(path); } catch { continue; }
      if (info.mtimeMs < now - RECENT_COMMAND_MS) continue;
      let handle, content;
      try {
        handle = await open(path, 'r');
        content = (await readTailLines(handle, info.size, 1024 * 1024)).lines.join('\n');
      } catch { continue; } finally { await handle?.close(); }
      if (!containsAll(content, forms)) continue;
      const meta = await codexRolloutMeta(path).catch(() => null);
      if (!meta) continue;
      const identity = await codexThreadIdentity(meta.sessionId, base);
      if (!found.some(item => item.app === 'codex' && item.session.threadId === identity.threadId)) {
        found.push({ detected: true, app: 'codex', session: normalizeSession('codex', { threadId: identity.threadId }), title: identity.title,
          permissionClass: codexClass(identity.facts?.approvalPolicy), source: 'codex-rollout-command-line' });
      }
    }
  }
  if (apps.includes('gemini') && !rpc) {
    const chats = await listAntigravityChats({ home, sidecar, includeModel: false }).catch(() => []);
    for (const chat of chats) {
      if (chat.status !== 'CASCADE_RUN_STATUS_RUNNING') continue;
      const transcript = await readAntigravityTranscript(home, chat.conversationId,
        { commandMarkers: forms }).catch(() => null);
      if (!transcript?.commandObserved) continue;
      const identity = await managedGeminiIdentity(chat.conversationId, { sidecar, home });
      if (!found.some(item => item.app === 'gemini' && item.session.conversationId === identity.conversationId)) {
        found.push({ detected: true, app: 'gemini', session: normalizeSession('gemini', identity), title: identity.title,
          permissionClass: identity.permissionClass, source: 'antigravity-transcript-command-line' });
      }
    }
  } else if (apps.includes('gemini')) {
    let link = connection, summaries = {};
    try {
      summaries = (await rpc('GetAllCascadeTrajectories', {}, { connection: link }))?.trajectorySummaries ?? {};
    } catch { summaries = {}; }
    for (const [conversationId, summary] of Object.entries(summaries)) {
      if (!ID.test(conversationId) || summary?.status !== 'CASCADE_RUN_STATUS_RUNNING') continue;
      let trajectory;
      try { trajectory = JSON.stringify(await rpc('GetCascadeTrajectory', { cascadeId: conversationId, disableRehydration: true }, { connection: link, timeoutMs: 60000 })); }
      catch { continue; }
      if (!containsAll(trajectory, forms)) continue;
      const identity = await geminiConversationIdentity(conversationId, { rpc, connection: link, home });
      if (!found.some(item => item.app === 'gemini' && item.session.conversationId === identity.conversationId)) {
        found.push({ detected: true, app: 'gemini', session: normalizeSession('gemini', { conversationId: identity.conversationId,
          ...(identity.projectId ? { projectId: identity.projectId } : {}) }), title: identity.title,
          permissionClass: identity.permissionClass, source: 'antigravity-trajectory-command-line' });
      }
    }
  }
  return found;
}

/** The chat running this process: { detected: true, app, session, title, permissionClass, source }
 * or { detected: false, reasonCode, nextAction }. `app` limits the search to one app;
 * `markers` are distinctive command-line values used only when the environment names no chat. */
export async function detectRunningChat({ app, env = process.env, home = homedir(), codexHome, discover = discoverClaude,
  rpc, connection, markers = [], now = Date.now(), sidecar = callAntigravitySidecar } = {}) {
  if (app !== undefined && !CHAT_APPS.includes(app)) throw new Error('Unknown app: ' + app);
  const apps = app ? [app] : [...CHAT_APPS];
  const named = apps.filter(name => ID.test(env?.[ENVIRONMENT[name]] ?? ''));
  if (named.length > 1) {
    return { detected: false, reasonCode: 'several-apps-in-environment', apps: named,
      nextAction: 'Pass --from codex, --from claude or --from gemini to say which chat is sending.' };
  }
  if (named.length === 1) {
    const name = named[0], id = env[ENVIRONMENT[name]], options = { env, home, codexHome, discover, rpc, connection, sidecar };
    try {
      return name === 'claude' ? await claudeFromEnvironment(id, options)
        : name === 'codex' ? await codexFromEnvironment(id, options) : await geminiFromEnvironment(id, options);
    } catch {
      return { detected: false, app: name, reasonCode: 'environment-identity-unreadable',
        nextAction: 'Pass --from ' + name + ':<chat id> to name the sending chat.' };
    }
  }
  const forms = markerForms(markers);
  if (forms.length) {
    const found = await detectByCommandLine(apps.filter(name => name !== 'claude'), forms, { home, codexHome, env, rpc, connection, now, sidecar });
    if (found.length === 1) return found[0];
    if (found.length > 1) return { detected: false, reasonCode: 'command-line-in-several-chats', candidates: found.map(item => ({ app: item.app, session: item.session })),
      nextAction: 'Pass --from <app>:<chat id> to name the sending chat.' };
  }
  return { detected: false, ...(app ? { app } : {}), reasonCode: 'chat-not-identified',
    nextAction: 'Run the command from inside a Codex, Claude or Antigravity chat, or pass --from <app>:<chat id>.' };
}

/** Real chat directory for the bridge (one object, injectable in tests). */
export function createChatDirectory({ home, codexHome, env = process.env, discover = discoverClaude, rpc, connection, markers = [],
  sidecar = callAntigravitySidecar } = {}) {
  const homeDirectory = home ?? homedir();
  return {
    list: (app, { includeModel = false } = {}) => app === 'codex' ? listCodexChats({ home, codexHome, env, includeModel })
      : app === 'claude' ? listClaudeChats({ home: homeDirectory, discover, includeModel })
        : app === 'gemini' ? listAntigravityChats({ rpc, connection, includeModel, home: homeDirectory, sidecar })
          : Promise.reject(new Error('Unknown app: ' + app)),
    detect: (app, options = {}) => detectRunningChat({ app, env, home: homeDirectory, codexHome, discover, rpc, connection, markers, sidecar, ...options }),
    permissionClass: (app, session) => chatPermissionClass(app, session, { home: homeDirectory, codexHome, env, rpc, connection, sidecar }),
  };
}
