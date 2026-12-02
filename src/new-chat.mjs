import { execFile } from 'node:child_process';
import { callCodexTool } from './adapters/codex.mjs';
import { callAntigravitySidecar } from './antigravity-sidecar.mjs';

// New chats through each app's own feature:
// - Codex: the codex_app tool `create_thread` (prompt + target, optional title/model/thinking),
//   called on behalf of an existing Codex thread (its screen shows the call);
// - Antigravity: `CreateConversation` via the Antigravity-managed Sidecar;
// - Claude Desktop: the `claude://code/new?folder=…&prompt=…` link. It opens a new session
//   with the prompt filled in; the user sends it (the app does not submit a linked prompt).

export const NEW_CHAT_APPS = Object.freeze(['codex', 'gemini', 'claude']);
export const CODEX_EFFORTS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export const CLAUDE_LINK_PROMPT_MAX = 800;
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const DATED = /^\d{4}\.\d{2}\.w\d+-/;

/** `YYYY.MM.w#` in Asia/Seoul: weeks start on Monday and belong to the month of their Thursday. */
export function weekLabel(now = new Date()) {
  const seoul = new Date(new Date(now).getTime() + 9 * 3600000);
  const fromMonday = (seoul.getUTCDay() + 6) % 7;
  const thursday = new Date(Date.UTC(seoul.getUTCFullYear(), seoul.getUTCMonth(), seoul.getUTCDate() - fromMonday + 3));
  return thursday.getUTCFullYear() + '.' + String(thursday.getUTCMonth() + 1).padStart(2, '0') + '.w' + (Math.floor((thursday.getUTCDate() - 1) / 7) + 1);
}

/** Week-labelled chat title `YYYY.MM.w#-{title}`; a title that already carries a week label is kept. */
export function chatTitle(title, { body, now = new Date() } = {}) {
  let text = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (!text) text = (String(body ?? '').split(/\r?\n/).map(line => line.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '').slice(0, 40).trim() || '브리지 작업';
  return DATED.test(text) ? text : weekLabel(now) + '-' + text;
}

/** A project id for create_thread: by id or name, or the project whose folder is `folder`. */
export async function findCodexProject({ project, folder, call = callCodexTool, callerThreadId, responseTimeoutMs = 120000 }) {
  const result = await call('list_projects', {}, { callerThreadId, responseTimeoutMs });
  const rows = [];
  (function walk(value) {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (!value || typeof value !== 'object') return;
    const id = value.projectId ?? value.id;
    if (typeof id === 'string' && (value.name !== undefined || value.rootPaths !== undefined || value.sources !== undefined)) rows.push(value);
    Object.values(value).forEach(walk);
  })(result);
  const same = (a, b) => String(a).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase() === String(b).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
  const found = rows.find(row => project && ((row.projectId ?? row.id) === project || row.name === project))
    ?? rows.find(row => folder && [...(row.rootPaths ?? []), ...(row.sources ?? [])].some(path => same(typeof path === 'string' ? path : path?.path, folder)));
  if (!found) throw new Error('No Codex project matches ' + (project ? '"' + project + '"' : 'the folder ' + folder) + '. Omit --folder for a projectless chat, or pass --project <project id or name>.');
  return found.projectId ?? found.id;
}

/** A new Codex thread whose first user message is `prompt`. */
export async function createCodexThread({ prompt, title, model, effort, project, folder, callerThreadId, call = callCodexTool, responseTimeoutMs = 120000 }) {
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('A first prompt is required for a Codex thread');
  if (!callerThreadId) throw new Error('Codex creates a thread on behalf of an existing Codex chat (--via codex:<chat>)');
  if (effort !== undefined && !CODEX_EFFORTS.includes(effort)) throw new Error('Codex effort must be one of ' + CODEX_EFFORTS.join(', '));
  const target = project || folder
    ? { type: 'project', projectId: await findCodexProject({ project, folder, call, callerThreadId, responseTimeoutMs }), environment: { type: 'local' } }
    : { type: 'projectless' };
  const result = await call('create_thread', { prompt, target, ...(title ? { title } : {}), ...(model ? { model } : {}), ...(effort ? { thinking: effort } : {}) },
    { callerThreadId, responseTimeoutMs });
  const direct = result?.threadId ?? result?.thread?.id ?? result?.thread?.threadId;
  const threadId = ID.test(direct ?? '') ? direct : (!result?.clientThreadId ? JSON.stringify(result ?? '').match(ID)?.[0] : undefined);
  if (!threadId) {
    throw new Error(result?.clientThreadId ? 'Codex is still preparing the thread and returned no thread id yet' : 'Codex did not return the new thread id');
  }
  return { threadId: threadId.toLowerCase(), hostId: typeof result?.hostId === 'string' && result.hostId ? result.hostId : 'local' };
}

/** A new Antigravity conversation; its id comes from the command output or the new entry in the list. */
export async function createAntigravityConversation({ prompt, title, model, connection, run, rpc, home,
  sidecar = callAntigravitySidecar, timeoutMs = 30000, waitMs = 15000, now = Date.now,
  listModels }) {
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('A first prompt is required for an Antigravity conversation');
  if (!run || !rpc) {
    let created;
    try {
      created = await sidecar('create', { prompt, ...(title ? { title } : {}), ...(model ? { model } : {}) }, { home, timeoutMs });
    } catch (error) {
      if (error.code !== 'ANTIGRAVITY_MODEL_UNAVAILABLE') throw error;
      const available = await (listModels ? listModels() : sidecar('models', {}, { home, timeoutMs})).catch(() => []);
      const models = Array.isArray(available) ? available : available?.models ?? [];
      const suggestions = models.map(item => typeof item === 'string' ? item : item?.label).filter(Boolean);
      throw new Error(`Antigravity model "${model}" is unavailable.${suggestions.length ? ' Available models: ' + suggestions.join(', ') : ' Available models could not be queried.'}`,
        { cause: error });
    }
    if (!created?.conversationId || !new RegExp('^' + ID.source + '$', 'i').test(created.conversationId)) {
      throw new Error('Antigravity did not confirm the ID of the new conversation');
    }
    return { conversationId: created.conversationId, source: 'conversation-service' };
  }
  const link = connection;
  if (!link?.exe) throw new Error('The Antigravity language server executable is unavailable');
  const listIds = async () => Object.keys((await rpc('GetAllCascadeTrajectories', {}, { connection: link }))?.trajectorySummaries ?? {});
  const before = new Set(await listIds().catch(() => []));
  const args = ['agentapi', 'new-conversation', ...(model ? ['--model=' + model] : []), ...(title ? ['--title=' + title] : []), prompt];
  const output = await run(link.exe, args, { windowsHide: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024 });
  // The output may echo the prompt, whose bridge message ID is not the conversation:
  // only an id absent from the prompt counts, and the new entry in the list is preferred.
  const inPrompt = prompt.toLowerCase();
  const printed = [...new Set([...String(output?.stdout ?? output ?? '').matchAll(new RegExp(ID.source, 'gi'))]
    .map(match => match[0].toLowerCase()))].filter(id => !inPrompt.includes(id));
  for (const deadline = now() + waitMs; ;) {
    const fresh = (await listIds().catch(() => [])).map(id => id.toLowerCase()).filter(id => !before.has(id) && ID.test(id));
    const confirmed = printed.filter(id => fresh.includes(id));
    if (confirmed.length === 1) return { conversationId: confirmed[0], source: 'agentapi-output' };
    if (fresh.length === 1) return { conversationId: fresh[0], source: 'conversation-list' };
    if (fresh.length > 1 && !confirmed.length) throw new Error('Several new Antigravity conversations appeared; the new one is ambiguous');
    if (now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (printed.length === 1) return { conversationId: printed[0], source: 'agentapi-output-unlisted' };
  throw new Error('Antigravity started a conversation but its id was not found');
}

const openWithShell = url => new Promise((resolve, reject) => execFile('powershell.exe',
  ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:AGENT_BRIDGE_URL'],
  { windowsHide: true, timeout: 20000, env: { ...process.env, AGENT_BRIDGE_URL: url } }, error => error ? reject(error) : resolve()));

/** Claude Desktop new-session link. The prompt is filled in; the user sends it. */
export async function openClaudeSession({ prompt, folder, open = openWithShell }) {
  if (prompt !== undefined && [...prompt].length > CLAUDE_LINK_PROMPT_MAX) throw new Error('A Claude link prompt must be at most ' + CLAUDE_LINK_PROMPT_MAX + ' characters');
  const query = [folder ? 'folder=' + encodeURIComponent(folder) : null, prompt ? 'prompt=' + encodeURIComponent(prompt) : null].filter(Boolean).join('&');
  const url = 'claude://code/new' + (query ? '?' + query : '');
  await open(url);
  return { url, state: 'awaiting-user-submit' };
}
