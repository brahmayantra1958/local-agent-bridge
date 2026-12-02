import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { discoverAntigravity } from './adapters/antigravity.mjs';
import { callAntigravitySidecar, isLiveAntigravityProfileInTest } from './antigravity-sidecar.mjs';
import { powershell } from './runtime.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const recoverable = new Set(['ANTIGRAVITY_APP_NOT_RUNNING', 'ANTIGRAVITY_ENDPOINT_UNAVAILABLE']);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function isFile(path) { try { return (await stat(path)).isFile(); } catch { return false; } }

async function sidecarEnabled(home) {
  try {
    const config = JSON.parse((await readFile(join(home, '.gemini', 'config', 'config.json'), 'utf8')).replace(/^\uFEFF/, ''));
    return config.sidecars?.['agent-bridge']?.enabled === true;
  } catch { return false; }
}

async function applicationRunning(timeoutMs) {
  return await powershell("if (Get-Process -Name Antigravity -ErrorAction SilentlyContinue) { 'running' }", { timeoutMs }) === 'running';
}

/** Normal application launch, with its own login/settings/single-instance guard.
 * No alternate CLI session, model/permission flags or new-conversation command.
 * The launched app remains user-owned; this function never terminates it.
 */
async function launchApplication(executable) {
  await new Promise((resolve, reject) => {
    const child = spawn(executable, [], { windowsHide: true, detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

/** One bounded recovery of the pinned App conversation. Caller holds endpoint
 * mutex and only calls after a proven pre-submission failure. This function
 * sends no prompt and never rewrites the envelope/config or creates a cascade.
 */
export async function wakeAntigravity(target, config = {}, options = {}) {
  const base = { agent: 'gemini', conversationId: target?.conversationId,
    appStarted: false, rehydrated: false };
  const failed = reasonCode => ({ ...base, ready: false, reasonCode });
  if (options.rpc !== undefined || options.readMetadata !== undefined) return failed('obsolete-transport-options');
  if (!UUID.test(target?.conversationId ?? '')) return failed('invalid-conversation-id');
  const budgetMs = options.wakeTimeoutMs ?? 20000;
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > 60000) return failed('invalid-wake-timeout');
  const now = options.now ?? Date.now, pause = options.wait ?? wait;
  const home = config.home ?? homedir();
  if (isLiveAntigravityProfileInTest(home) && !options.sidecar && !options.discover) return failed('sidecar-not-enabled');
  const discover = options.discover ?? (args => discoverAntigravity({ ...args, home, sidecar: options.sidecar }));
  const fileExists = options.isFile ?? isFile;
  const deadline = now() + budgetMs;
  let connection, initialError;
  try { connection = await discover({timeoutMs: Math.max(1, deadline-now())}); } catch (error) { initialError = error; }
  if (now() >= deadline) return failed('app-readiness-timeout');
  if (!connection) {
    if (!recoverable.has(initialError?.code)) return failed('endpoint-not-recoverable');
    let shouldLaunch = initialError.code === 'ANTIGRAVITY_APP_NOT_RUNNING';
    if (!await (options.sidecarEnabled ?? sidecarEnabled)(home)) return failed('sidecar-not-enabled');
    if (!shouldLaunch) {
      try { shouldLaunch = !await (options.applicationRunning ?? applicationRunning)(Math.max(1, Math.min(4000, deadline - now()))); }
      catch { return failed('app-readiness-unconfirmed'); }
    }
    if (shouldLaunch) {
      // Confirm a stored original before starting an application for it. Never
      // fall back to --continue or a newly allocated conversation.
      const stored = join(home, '.gemini', 'antigravity', 'conversations', target.conversationId + '.db');
      if (!await fileExists(stored)) return failed('stored-conversation-unavailable');
      const executable = join(home, 'AppData', 'Local', 'Programs', 'antigravity', 'Antigravity.exe');
      if (!await fileExists(executable)) return failed('app-executable-unavailable');
      if (now() >= deadline) return failed('app-readiness-timeout');
      try { await (options.launchApplication ?? launchApplication)(executable); }
      catch { return failed('app-launch-failed'); }
      base.appStarted = true;
    }
    // These checks are within this one launch request, never a persistent
    // watcher or a model-polling loop. No prompts are submitted while waiting.
    while (now() < deadline) {
      await pause(Math.min(400, Math.max(1, deadline - now())));
      if (now() >= deadline) break;
      try { connection = await discover({timeoutMs: Math.max(1, deadline-now())}); break; }
      catch (error) { if (!recoverable.has(error?.code)) return failed('endpoint-not-recoverable'); }
    }
    if (!connection) return failed('app-readiness-timeout');
  }
  if (now() >= deadline) return failed('app-readiness-timeout');
  let metadata;
  try {
    metadata = await (options.sidecar ?? callAntigravitySidecar)('metadata', { conversationId: target.conversationId },
      { home, timeoutMs: Math.max(1, Math.min(6000, deadline - now())) });
  } catch { return failed('conversation-metadata-unavailable'); }
  if (metadata?.conversationId !== target.conversationId) return failed('conversation-identity-unconfirmed');
  if (target.projectId && metadata.projectId !== target.projectId) return failed('conversation-project-mismatch');
  return { ...base, ready: true, method: 'managed-sidecar', reasonCode: 'existing-conversation-ready' };
}
