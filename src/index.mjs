import { readFile, readdir, mkdir, writeFile, link, unlink, access } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { makeEnvelope, validateEnvelope, assertAgent, assertId, renderPrompt, AGENTS, isExternalAddress, MAX_BODY_BYTES,
  assertEndpoint, assertDistinctChats } from './protocol.mjs';
import { authenticateExternal, externalRegistration, resolveExternalSenderClass } from './external-senders.mjs';
import { sendCodex, readCodex, inspectCodex } from './adapters/codex.mjs';
import { buildMessageRoutes, selectMessageTarget, sessionMatches, normalizeSession, configuredSession, registeredChat,
  parseChatAddress, idSession, sessionRef } from './session-routing.mjs';
import { createChatDirectory, selectChat, chatIdentity, chatSummary } from './chats.mjs';
import { storeBody, bodyPointer, handOffPrompt } from './large-body.mjs';
import { chatTitle, createCodexThread, createAntigravityConversation, openClaudeSession, CLAUDE_LINK_PROMPT_MAX } from './new-chat.mjs';
import { createMailbox, completedMessageIds } from './mailbox.mjs';
import { delegationScope, activeReservations, scopeConflicts, protectedPathsReservedElsewhere, reservationTtlMs,
  takeScopeBaseline, checkScope, scopeCheckNote } from './scope-guard.mjs';
import { inspectClaudeHost } from './claude-host.mjs';
import { shouldWakeRecipient, diagnosticWake } from './recipient-wake.mjs';
import { sendClaude, readClaude, discoverClaude, inspectClaude, readClaudeRecipientClass } from './adapters/claude.mjs';
import { sendAntigravity, readAntigravity, discoverAntigravity, inspectAntigravity } from './adapters/antigravity.mjs';
import { diagnosticObservation, summarizeDelivery } from './delivery.mjs';
import { transportEndpointKey, recipientFingerprint, transportOptions, withEndpointLock,
  transportFailure, resumeDecision } from './transport-runtime.mjs';
import { defaultAppVersionReaders, normalizeAppVersionReading, loadVerifiedAppVersions, recordVerifiedAppVersions,
  compareAppVersion, appVersionWarning, evaluateAppVersionEvidence, APP_REVERIFY_ACTION } from './app-versions.mjs';

export * from './protocol.mjs';
export { verifyCommunication } from './verification.mjs';
export { loadRoutingProfile, validateRoutingProfile, selectRoute, selectRunner, routingProfileForApps,
  stateRoutingProfilePath } from './routing.mjs';
export { joinChat, selfTest, syncStateRoutingProfile, identifyClaudeChat, identifyCodexChat,
  identifyAntigravityChat } from './join.mjs';
export { createDelegation, validateDelegation, serializeDelegation, delegationMessageId, delegate } from './delegation.mjs';
export { readCodexExecutionEvidence, collectCodexExecutionEvidence, unavailableExecutionEvidence } from './execution-evidence.mjs';
export { createCoordinator, completionMessageId, terminalEvent, recoveryFingerprint } from './coordination.mjs';
export { createRecoveryDispatcher } from './recovery-dispatch.mjs';
export { IMAGE_ROUTES, selectImageRoute, createImageTask, dispatchImageTask, recordImageResult } from './images.mjs';
export { withEndpointLock, transportEndpointKey, transportOptions } from './transport-runtime.mjs';
export { normalizeSession, sessionMatches, parseChatAddress, idSession, sessionRef } from './session-routing.mjs';
export { listCodexChats, listClaudeChats, listAntigravityChats, detectRunningChat, createChatDirectory, selectChat,
  chatPermissionClass } from './chats.mjs';
export { weekLabel, chatTitle, createCodexThread, createAntigravityConversation, openClaudeSession, findCodexProject } from './new-chat.mjs';
export { inspectClaudeHost } from './claude-host.mjs';
export { APP_VERSIONS_FILE, loadVerifiedAppVersions, recordVerifiedAppVersions, compareAppVersion,
  evaluateAppVersionEvidence, readClaudeVersion, readWindowsAppVersion } from './app-versions.mjs';
export { delegationScope, activeReservations, scopeConflicts, checkScope, scopeCheckNote } from './scope-guard.mjs';
export { predictClaudeHold, effectiveInbound, claudePermissionClass } from './claude-inbound.mjs';
export { registerExternal, unregisterExternal, listExternals, externalRegistration, authenticateExternal,
  normalizeExternalToken, resolveExternalSenderClass } from './external-senders.mjs';
export { readClaudeRecipientClass } from './adapters/claude.mjs';
export { INCIDENT_CONTRACT, sanitizeReportText, sanitizeReportValue, findPersonalLeaks, assertCleanReportText,
  isAllowedRepoPath, assertSafeRepoRelativePath, createUnifiedDiff, parseUnifiedDiff, applyUnifiedDiffToTree,
  ensureSourceBaseline, restoreSourceBaseline, collectLocalFixChanges, recordIncident, readIncident, listIncidents,
  updateIncidentResolution, repairBridge } from './incident-repair.mjs';
export { REPORT_BUNDLE_CONTRACT, REPORT_MODES, parseRepositorySpec, resolveReportTarget, configureReporting,
  buildErrorReportBundle, submitErrorReport, listIncomingReports, intakeErrorReport } from './error-report.mjs';

/** Publish a complete JSON file without replacing an existing message. */
export async function atomicCreate(path, value) {
  const temp = path + '.tmp-' + randomUUID();
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    await link(temp, path);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    await unlink(temp).catch(() => {});
  }
}

export function createBridge({ root = process.cwd(), adapters, inspectors, wakers, versionReaders, scopeRunner,
  recipientClassReaders, chatDirectory, chatCreators } = {}) {
  root = resolve(root);
  const state = join(root, '.bridge');
  const transports = adapters ?? { codex: sendCodex, claude: sendClaude, gemini: sendAntigravity };
  const observers = inspectors ?? { codex: inspectCodex, claude: inspectClaude, gemini: inspectAntigravity };
  // Injected transports must never launch a real user application implicitly.
  const recovery = wakers ?? (adapters ? {} : {
    claude: async (...args) => (await import('./claude-wake.mjs')).wakeClaude(...args),
    gemini: async (...args) => (await import('./antigravity-wake.mjs')).wakeAntigravity(...args),
  });
  // Nor inspect the real installed apps: version checks then need explicit readers.
  const versionSources = versionReaders ?? (adapters ? {} : defaultAppVersionReaders);
  // A match-recipient external sender takes the recipient chat's current class.
  // Codex and Gemini use their configured class; Claude reads its live session,
  // which injected transports must also supply explicitly.
  const classReaders = recipientClassReaders ?? (adapters ? {} : { claude: readClaudeRecipientClass });
  // Lists each app's chats, identifies the chat running a command and reads a chat's
  // current permission class. Injected transports get none unless one is supplied.
  const directory = chatDirectory !== undefined ? chatDirectory : (adapters ? null : createChatDirectory());
  // Each app's own way to start a chat; injected transports get none unless supplied.
  const creators = chatCreators ?? (adapters ? {} : { codex: createCodexThread, gemini: createAntigravityConversation, claude: openClaudeSession });
  const versionCache = new Map();
  const init = async () => {
    await Promise.all(['messages', 'receipts'].map(name => mkdir(join(state, name), { recursive: true })));
  };
  // Registration is optional: without config.json there are simply no default chats.
  const config = async () => {
    try { return JSON.parse(await readFile(join(state, 'config.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return { version: 1, agents: {} }; throw error; }
  };
  const get = async id => validateEnvelope(JSON.parse(
    await readFile(join(state, 'messages', assertId(id) + '.json'), 'utf8')
  ));
  // Apps are registered under agents; external senders (ext:<name>) under externals.
  const registered = (settings, endpoint) => isExternalAddress(endpoint)
    ? externalRegistration(settings, endpoint) !== null : Boolean(settings.agents?.[endpoint]);
  // An app peer is known when it is registered or when the message names its chat.
  const known = (settings, endpoint, session) => isExternalAddress(endpoint)
    ? externalRegistration(settings, endpoint) !== null : Boolean(settings.agents?.[endpoint] || session);

  /** One chat of an app: by id or title, else the most recently active one.
   * `exclude` is the sending chat when both are chats of the same app. */
  async function chooseChat(app, selector, { exclude } = {}) {
    const byId = selector === undefined ? null : idSession(app, selector);
    if (!directory) {
      if (byId) return { session: byId, matchedBy: 'id' };
      throw new Error(selector === undefined ? 'Recipient chat is unknown: name it with --to ' + app + ':<title or id>'
        : 'Chat titles cannot be looked up here; use ' + app + ':<chat id>');
    }
    let chats;
    try { chats = await directory.list(app); }
    catch (error) {
      if (byId) return { session: byId, matchedBy: 'id', unlisted: true };
      throw new Error('Could not list ' + app + ' chats: ' + (error?.message ?? 'unavailable'));
    }
    const pick = selectChat(app, selector, chats, { exclude });
    if (byId) return { session: pick?.chat ? chatIdentity(app, pick.chat) : byId, matchedBy: 'id',
      ...(pick?.chat ? { chat: chatSummary(pick.chat) } : { unlisted: true }) };
    if (!pick?.chat) throw new Error(selector === undefined ? 'No open ' + app + ' chat was found. Open one, or name it with --to ' + app + ':<title or id>.'
      : 'No ' + app + ' chat matches "' + selector + '". Run discover to list the chats.');
    return { session: chatIdentity(app, pick.chat), chat: chatSummary(pick.chat), matchedBy: pick.matchedBy,
      ...(pick.ambiguous ? { ambiguous: true, candidates: pick.candidates } : {}) };
  }

  const chosenSummary = (app, chosen) => ({ app, chat: sessionRef(app, chosen.session), matchedBy: chosen.matchedBy,
    ...(chosen.chat?.title ? { title: chosen.chat.title } : {}), ...(chosen.ambiguous ? { ambiguous: true } : {}) });
  const detectedSummary = found => ({ app: found.app, chat: sessionRef(found.app, found.session), source: found.source,
    ...(found.title ? { title: found.title } : {}), ...(found.permissionClass ? { permissionClass: found.permissionClass } : {}),
    ...(found.subagentThreadId ? { subagentThreadId: found.subagentThreadId } : {}),
    ...(found.subagentConversationId ? { subagentConversationId: found.subagentConversationId } : {}) });

  /** The chat running this command (detected from its app), or null. */
  async function identify(app) {
    if (app !== undefined) assertAgent(app);
    return directory ? directory.detect(app) : null;
  }

  /** `app` or `app:<title or id>` to { app, session, ... }: an explicit chat, else the
   * registered default, else the most recently active chat of that app. */
  async function resolveChat(spec) {
    const address = parseChatAddress(spec);
    if (!address) throw new Error('Expected codex, claude or gemini, optionally followed by :<title or id>');
    if (address.selector === undefined) {
      const registeredSession = configuredSession(address.app, await config());
      if (registeredSession) return { app: address.app, session: registeredSession, matchedBy: 'registered' };
    }
    return { app: address.app, ...await chooseChat(address.app, address.selector) };
  }

  /** Fill in both chats: the sender from the running chat (or --from app:<chat>), the
   * recipient from --to app:<title or id>, else the registered default, else the most
   * recent chat. A reply keeps the chats of the message it answers. */
  async function resolveAddresses(input, settings) {
    const warnings = [], resolution = {}, next = { ...input };
    const isReply = input.replyTo !== undefined && input.replyTo !== null;
    const fromAddress = parseChatAddress(input.from), toAddress = parseChatAddress(input.to);
    if (input.from === undefined || input.from === null || input.from === '') {
      if (isReply) throw new Error('A reply names the app that answers');
      const found = directory ? await directory.detect() : null;
      if (!found?.detected) throw new Error('Could not tell which chat runs this command. '
        + (found?.nextAction ?? 'Pass --from <app> or --from <app>:<chat id>.'));
      Object.assign(next, { from: found.app, senderSession: next.senderSession ?? found.session });
      if (found.permissionClass && next.senderClass === undefined) next.senderClass = found.permissionClass;
      resolution.sender = detectedSummary(found);
    } else if (fromAddress) {
      next.from = fromAddress.app;
      if (fromAddress.selector !== undefined && next.senderSession === undefined) {
        const chosen = await chooseChat(fromAddress.app, fromAddress.selector);
        next.senderSession = chosen.session;
        resolution.sender = chosenSummary(fromAddress.app, chosen);
        if (next.senderClass === undefined && directory) {
          const permissionClass = await directory.permissionClass(fromAddress.app, chosen.session).catch(() => null);
          if (permissionClass) next.senderClass = permissionClass;
        }
      } else if (fromAddress.selector === undefined && next.senderSession === undefined && !isReply && directory) {
        const found = await directory.detect(fromAddress.app);
        if (found?.detected) {
          next.senderSession = found.session;
          if (found.permissionClass && next.senderClass === undefined) next.senderClass = found.permissionClass;
          resolution.sender = detectedSummary(found);
        } else if (settings.agents?.[fromAddress.app]) {
          warnings.push({ code: 'sender-chat-not-detected', app: fromAddress.app, ...(found?.reasonCode ? { reasonCode: found.reasonCode } : {}),
            action: 'Sent as the registered ' + fromAddress.app + ' chat. Run the command inside the sending chat, or pass --from '
              + fromAddress.app + ':<chat id>.' });
        } else {
          throw new Error('Could not identify the sending ' + fromAddress.app + ' chat. '
            + (found?.nextAction ?? 'Pass --from ' + fromAddress.app + ':<chat id>.'));
        }
      }
    }
    if (toAddress) {
      next.to = toAddress.app;
      // Another chat of the sender's own app: never the sending chat itself.
      const sameApp = !isReply && next.from === toAddress.app;
      const exclude = sameApp ? (next.senderSession ? normalizeSession(next.from, next.senderSession) : configuredSession(next.from, settings)) : undefined;
      if (next.recipientSession === undefined && (toAddress.selector !== undefined || !isReply && (!settings.agents?.[toAddress.app] || sameApp))) {
        const registeredDefault = sameApp && toAddress.selector === undefined ? configuredSession(toAddress.app, settings) : undefined;
        const chosen = registeredDefault && !(exclude && sessionMatches(toAddress.app, registeredDefault, exclude))
          ? { session: registeredDefault, matchedBy: 'registered' }
          : await chooseChat(toAddress.app, toAddress.selector, { exclude });
        next.recipientSession = chosen.session;
        resolution.recipient = chosenSummary(toAddress.app, chosen);
        if (chosen.ambiguous) warnings.push({ code: 'recipient-title-ambiguous', app: toAddress.app, chosen: chosen.chat,
          candidates: chosen.candidates, action: 'Several chats match; the most recently active one was used. Use '
            + toAddress.app + ':<chat id> to pick another.' });
        if (chosen.unlisted) warnings.push({ code: 'recipient-chat-not-listed', app: toAddress.app, chat: sessionRef(toAddress.app, chosen.session),
          action: 'This id is not among the app\'s known chats; the bridge sends to it as given.' });
      }
    }
    return { input: next, resolution, warnings };
  }

  const withAddressing = (result, addressed) => {
    const warnings = [...(result.warnings ?? []), ...addressed.warnings];
    return { ...result, ...(Object.keys(addressed.resolution).length ? { resolution: addressed.resolution } : {}),
      ...(warnings.length ? { warnings } : {}) };
  };
  // A program proves its ext:<name> with its token; apps never pass one.
  const authenticate = (settings, endpoint, senderToken) => {
    if (isExternalAddress(endpoint)) return authenticateExternal(settings, endpoint, senderToken);
    if (senderToken !== undefined) throw new Error('Only an external sender (ext:<name>) uses a sender token');
    return null;
  };

  async function receipt(data, stableName) {
    await init();
    const row = { ...data, id: randomUUID(), createdAt: new Date().toISOString() };
    const path = join(state, 'receipts', (stableName ?? row.id) + '.json');
    if (!await atomicCreate(path, row)) return JSON.parse(await readFile(path, 'utf8'));
    return row;
  }

  async function receipts(messageId) {
    await init();
    const rows = [];
    for (const name of await readdir(join(state, 'receipts'))) {
      if (!name.endsWith('.json')) continue;
      const row = JSON.parse(await readFile(join(state, 'receipts', name), 'utf8'));
      if (!messageId || row.messageId === messageId) rows.push(row);
    }
    return rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** Metadata-only app version reading; memoized briefly so one flush pass
   * does not repeat the Windows inventory for every queued message. */
  async function readAppVersion(agent, target, settings, { fresh = false } = {}) {
    const reader = versionSources[agent];
    if (typeof reader !== 'function') return null;
    const key = agent + ':' + (agent === 'claude' ? target?.hostSessionId ?? target?.sessionId ?? '' : '');
    const cached = versionCache.get(key);
    if (!fresh && cached && Date.now() - cached.at < 60000) return cached.reading;
    let reading;
    try { reading = normalizeAppVersionReading(agent, await reader({ ...target }, settings)); }
    catch { reading = normalizeAppVersionReading(agent, { reason: 'version-read-failed' }); }
    versionCache.set(key, { at: Date.now(), reading });
    return reading;
  }

  /** Warn-only comparison with the verified baseline; never blocks delivery. */
  async function recipientVersionCheck(agent, target, settings, policy) {
    if (policy.versionCheck === false) return null;
    try {
      const reading = await readAppVersion(agent, target, settings);
      return reading ? compareAppVersion(reading, (await loadVerifiedAppVersions(root)).apps[agent]) : null;
    } catch { return null; }
  }

  const withVersionWarning = (result, check) => !check || check.state === 'verified' ? result
    : { ...result, warnings: [...(result.warnings ?? []), appVersionWarning(check)] };

  /** `senderToken` is required when input.from is an external sender (ext:<name>);
   * it is checked before anything is persisted and is never stored or passed on. */
  async function send(input, { senderToken, newChat: creation, ...options } = {}) {
    // `--to <app>:new[:<title>]` starts a chat in that app and sends this message as its first prompt.
    const wanted = parseChatAddress(input?.to);
    if (wanted && (wanted.selector === 'new' || wanted.selector?.startsWith('new:'))) {
      return newChat({ ...creation, app: wanted.app, title: wanted.selector.slice(4).trim() || creation?.title, from: input.from,
        kind: input.kind, body: input.body, id: input.id }, { senderToken });
    }
    const policy = transportOptions(options);
    await init();
    const settings = await config();
    const addressed = await resolveAddresses(input ?? {}, settings);
    return withAddressing(await sendResolved(addressed.input, senderToken, options, policy, settings), addressed);
  }

  async function sendResolved(input, senderToken, options, policy, settings) {
    authenticate(settings, input?.from, senderToken);
    assertEndpoint(input.from); assertEndpoint(input.to);
    const parent = input.replyTo === undefined || input.replyTo === null ? null : await get(assertId(input.replyTo));
    // Routes first: within one app both chats must be named, and never the same chat.
    const routes = buildMessageRoutes(input, settings, parent);
    assertDistinctChats(input.from, input.to, routes.senderSession, routes.recipientSession);
    // A body longer than the inline limit is saved whole; the envelope points to the file.
    const fullBody = input.body;
    if (typeof fullBody === 'string' && Buffer.byteLength(fullBody, 'utf8') > MAX_BODY_BYTES) {
      input = { ...input, id: assertId(input.id ?? randomUUID()) };
      const file = await storeBody(state, input.id, fullBody);
      const handedScope = delegationScope({ kind: input.kind ?? 'task', from: input.from, body: fullBody });
      input = { ...input, body: bodyPointer(file.path, file.bytes, file.sha256),
        bodyFile: { ...file, ...(handedScope ? { scope: handedScope } : {}) } };
    }
    const base = makeEnvelope({ ...input, ...routes });
    // A reply to an external sender is stored for it to read; it is never claimed.
    const toExternal = isExternalAddress(base.to);
    const message = makeEnvelope({ ...base, guardedDelivery: toExternal ? undefined : 'claim-v1' });
    if (!known(settings, message.from, message.senderSession) || !known(settings, message.to, message.recipientSession)) {
      throw new Error('Both peers must be registered or named as chats (app:<title or id>)');
    }
    if (message.replyTo) {
      if (parent.to !== message.from || parent.from !== message.to
          || parent.correlationId !== message.correlationId) {
        throw new Error('Reply endpoints or correlation do not match parent');
      }
    }
    const path = join(state, 'messages', message.id + '.json');
    const scope = toExternal || options.scopeGuard === false ? null : delegationScope(message);
    let created, protectedElsewhere = [];
    if (scope) {
      // Check and persist under one state-root mutex so two overlapping
      // delegations cannot both pass. Nothing is persisted or sent on conflict.
      const guarded = await withEndpointLock(scopeLockKey, async () => {
        if (await exists(path)) return { created: false };
        const active = await currentReservations(settings);
        const candidate = { messageId: message.id, ...scope };
        const conflicts = scopeConflicts(candidate, active);
        if (conflicts.length) return { conflicts };
        return { created: await atomicCreate(path, message), protectedElsewhere: protectedPathsReservedElsewhere(candidate, active) };
      }, { lockTimeoutMs: policy.lockTimeoutMs });
      if (guarded.conflicts) return { message, persisted: false, blocked: true, reason: 'write-scope-reserved',
        conflicts: guarded.conflicts, requiresAttention: true,
        nextAction: 'Wait for or supersede the reserving task, or release its reservation, then send this same delegation again. Nothing was sent.' };
      created = guarded.created;
      protectedElsewhere = guarded.protectedElsewhere ?? [];
    } else created = await atomicCreate(path, message);
    if (!created) {
      const original = await get(message.id);
      if (['from', 'to', 'kind', 'body', 'correlationId', 'replyTo'].some(key => original[key] !== message[key])
          || ['senderSession', 'recipientSession'].some(key => input[key] !== undefined
            && !sessionMatches(key === 'senderSession' ? message.from : message.to, original[key], message[key]))) {
        throw new Error('Message ID already used for a different envelope');
      }
      // Repairs a crash between persisting the reply and marking it stored.
      if (toExternal) await markStoredForExternal(original);
      const events = await receipts(message.id);
      const stored = original.kind === 'result' && original.replyTo
        ? (await receipts(original.replyTo)).find(row => row.state === 'scope-checked')?.check : undefined;
      return { message: original, duplicate: true, receipts: events, status: summarizeDelivery(events),
        ...(stored ? { scopeCheck: stored, ...(stored.requiresAttention ? { requiresAttention: true } : {}) } : {}) };
    }
    await receipt({ messageId: message.id, agent: message.from, state: 'persisted' });
    // No transport, wake, app version check or scope check: the program reads
    // the reply with inbox/receive.
    if (toExternal) {
      await markStoredForExternal(message);
      return { message, stored: true, status: summarizeDelivery(await receipts(message.id)) };
    }
    // The delegate's terminal result is compared once with the task baseline,
    // locally and before delivery, so the requester sees it in this same turn.
    const scopeCheck = message.kind === 'result' && parent && options.scopeGuard !== false
      ? await resultScopeCheck(parent, { ...message, body: fullBody }, settings, options) : undefined;
    const result = await deliver(message, settings, { ...policy, ...options }, false);
    return { ...result,
      ...(protectedElsewhere.length ? { warnings: [...(result.warnings ?? []), { code: 'protected-path-reserved-elsewhere',
        reservations: protectedElsewhere, action: 'Another unfinished task may write these doNotChange paths; its changes will be reported, not attributed to this task.' }] } : {}),
      ...(scopeCheck ? { scopeCheck, ...(scopeCheck.requiresAttention ? { requiresAttention: true } : {}) } : {}) };
  }

  const markStoredForExternal = message => receipt({ messageId: message.id, agent: message.from,
    state: 'stored-for-external', recipient: message.to }, message.id + '.stored-for-external');

  const scopeLockKey = JSON.stringify(['agent-bridge-scope', process.platform === 'win32' ? state.toLowerCase() : state]);
  const exists = path => access(path).then(() => true, () => false);
  const baselinePath = id => join(state, 'scope', assertId(id) + '.baseline.json');
  const scopeGit = settings => ({ git: settings.scopeGuard?.git ?? 'git', ...(scopeRunner ? { run: scopeRunner } : {}) });

  async function currentReservations(settings) {
    const messages = await listMessages(), events = await receipts();
    return activeReservations(messages, events, completedMessageIds(messages, events), { ttlMs: reservationTtlMs(settings) });
  }

  async function readScopeBaseline(id) {
    try { return JSON.parse(await readFile(baselinePath(id), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }

  /** Taken once, before the delegate could have seen the task. A message with
   * an earlier accepted delivery never gets a late (misleading) baseline. */
  async function ensureScopeBaseline(message, scope, settings) {
    if (await exists(baselinePath(message.id))) return;
    if ((await receipts(message.id)).some(row => ['native-accepted', 'transport-written', 'received',
      'recipient-observed', 'work-claimed'].includes(row.state))) return;
    try {
      const baseline = await takeScopeBaseline(message, scope, scopeGit(settings));
      await mkdir(join(state, 'scope'), { recursive: true });
      await atomicCreate(baselinePath(message.id), baseline);
    } catch { /* No baseline means no result comparison; delivery is unaffected. */ }
  }

  async function resultScopeCheck(parent, message, settings, options) {
    const scope = delegationScope(parent);
    if (!scope) return undefined;
    const previous = (await receipts(parent.id)).find(row => row.state === 'scope-checked');
    if (previous) return previous.check;
    const baseline = await readScopeBaseline(parent.id).catch(() => null);
    if (!baseline) return undefined;
    let check;
    try {
      check = await checkScope({ scope, baseline, messages: await listMessages(), resultBody: message.body,
        exclude: [state, options.scopeExclude], ...scopeGit(settings) });
    } catch { return undefined; }
    const row = await receipt({ messageId: parent.id, agent: message.from, state: 'scope-checked',
      resultId: message.id, check }, parent.id + '.scope-check');
    return row.check;
  }

  /** Bridge facts rendered into the same delivery; no extra message or turn. */
  async function promptNotes(message, scope) {
    if (scope) return ['agent-bridge recorded doNotChange and the git working state before this delivery and compares them once when you reply: write only inside writeScope, leave doNotChange untouched, and do not commit.'];
    if (message.kind !== 'result' || !message.replyTo) return [];
    const check = (await receipts(message.replyTo)).find(row => row.state === 'scope-checked')?.check;
    return check ? [scopeCheckNote(check)] : [];
  }

  async function deliver(message, settings, policy, resumed) {
    const target = selectMessageTarget(message, settings);
    const external = isExternalAddress(message.from) ? externalRegistration(settings, message.from) : null;
    if (isExternalAddress(message.from) && !external) throw new Error('External sender ' + message.from + ' is no longer registered');
    // The external registry (token digests) never reaches a transport.
    const { externals: ignoredRegistry, ...shared } = settings;
    // The sender's own chat: its registration only when it is that same chat, plus the
    // class the bridge identified when the message was sent.
    const senderEntry = external ? null : { ...(registeredChat(message.from, message.senderSession, settings) ?? {}),
      ...message.senderSession, ...(message.senderClass ? { permissionClass: message.senderClass } : {}) };
    const effectiveSettings = { ...shared, agents: { ...settings.agents,
      ...(external ? {} : { [message.from]: senderEntry }),
      [message.to]: target } };
    // Codex shows the caller as the message's source thread. A Codex chat calls as
    // itself (the app's own thread-to-thread path); the registered chat keeps the
    // configured caller; any other recipient thread is its own source.
    if (message.to === 'codex' && target.threadId) {
      if (message.from === 'codex' && message.senderSession?.threadId) effectiveSettings.codexCallerThreadId = message.senderSession.threadId;
      else if (target.threadId !== settings.agents?.codex?.threadId || !settings.codexCallerThreadId) effectiveSettings.codexCallerThreadId = target.threadId;
    }
    // The sending chat by itself: within one app agents[app] is the recipient.
    if (senderEntry) effectiveSettings.senderChat = senderEntry;
    // Claude recovery drives the UI from the registered Codex chat: registered pair only.
    const wakeAllowed = message.to !== 'claude'
      || registeredChat('claude', message.recipientSession, settings) !== null
        && (message.from !== 'codex' || registeredChat('codex', message.senderSession, settings) !== null);
    const fingerprint = recipientFingerprint(message.to, target, settings);
    const scope = policy.scopeGuard === false ? null : delegationScope(message);
    if (scope) await ensureScopeBaseline(message, scope, settings);
    const notes = await promptNotes(message, scope);
    // Read before taking the endpoint lock; the reading is attempt metadata only.
    const versionCheck = await recipientVersionCheck(message.to, target, settings, policy);
    const recipientApp = versionCheck ? { ...(versionCheck.current ? { version: versionCheck.current } : {}),
      state: versionCheck.state, source: versionCheck.source, ...(versionCheck.reason ? { reason: versionCheck.reason } : {}) } : null;
    // An external sender's class for the transports and the Claude hold guard;
    // match-recipient is resolved now, from the recipient chat's current class.
    const senderMode = external ? await resolveExternalSenderClass(external, message.to, target, settings, classReaders) : undefined;
    if (external) effectiveSettings.externalSender = { address: external.address, name: external.name,
      label: external.label, mode: external.mode, permissionClass: senderMode };
    // Both classes go into the prompt header; a difference never blocks delivery.
    const permissions = { sender: external ? senderMode : senderEntry?.permissionClass ?? null,
      recipient: await recipientClassOf(message.to, target, settings) };
    try {
      return withVersionWarning(await withEndpointLock(transportEndpointKey(message.to, target, settings), async () => {
        let events = await receipts(message.id);
        let adoption = events.find(row => row.state === 'claim-protocol-adopted' && row.recipientFingerprint === fingerprint);
        const decisionOptions = { guardedDelivery: adoption ? 'claim-v1' : message.guardedDelivery,
          recipientAgent: message.to, recipientThreadId: target.threadId };
        if (events.some(row => row.state === 'message-superseded')) {
          return { message, resumed: false, reason: 'message-superseded', status: summarizeDelivery(events) };
        }
        let decision = resumeDecision(events, fingerprint, decisionOptions);
        if (!decision.allowed && decision.inspect) {
          await observe(message, settings);
          events = await receipts(message.id);
          decision = resumeDecision(events, fingerprint, decisionOptions);
        }
        if (!decision.allowed && policy.adoptClaim === true && !message.guardedDelivery && !adoption) {
          const migrated = resumeDecision(events, fingerprint, { ...decisionOptions, guardedDelivery: 'claim-v1' });
          if (migrated.allowed && migrated.reason === 'unobserved-guarded-redelivery') {
            adoption = await receipt({ messageId: message.id, agent: message.from, state: 'claim-protocol-adopted',
              recipientFingerprint: fingerprint, legacyConsumerUnfenced: true,
              redeliverySemantics: 'at-least-once-legacy-migration' }, message.id + '.claim-protocol-adopted');
            decision = migrated;
          }
        }
        if (!decision.allowed) {
          const status = summarizeDelivery(await receipts(message.id));
          return { message, resumed: false, reason: decision.reason,
            status: decision.reason === 'recipient-changed' ? { ...status, requiresAttention: true } : status };
        }
        const prompt = renderPrompt(adoption ? { ...message, guardedDelivery: 'claim-v1' } : message, root, notes,
          { ...(external ? { external } : {}), permissions });
        let attemptLimit = policy.maxAttempts, wakeAttempted = false, recipientWake;
        for (let attempt = 1; attempt <= attemptLimit; attempt++) {
          const attemptId = randomUUID();
          const priorAttempts = (await receipts(message.id)).filter(row => row.state === 'delivery-attempt');
          const attemptNumber = Math.max(0, ...priorAttempts.map(row => row.attemptNumber ?? 0)) + 1;
          const attemptRecord = await receipt({ messageId: message.id, agent: message.from, state: 'delivery-attempt',
            attemptId, attemptNumber, recipientFingerprint: fingerprint, resumed, permissions,
            ...(recipientApp ? { recipientApp } : {}),
            ...(senderMode ? { senderMode } : {}),
            ...(recipientWake?.method ? { recoveryMethod: recipientWake.method } : {}),
            ...(recipientWake?.method === 'claude-desktop-ui' ? { promptSha256: createHash('sha256').update(prompt).digest('hex') } : {}),
            ...(decision.reason === 'unobserved-guarded-redelivery' ? { redeliveryReason: decision.reason } : {}) });
          let delivery;
          try {
            delivery = await transports[message.to](target,
              prompt, effectiveSettings, message,
              { ...policy, bridgeRoot: root,
                ...(message.to === 'claude' && policy.autoWake !== false && recovery.claude
                  && policy.diagnoseAvailability === undefined ? { diagnoseAvailability: false } : {}),
                ...(recipientWake ? { recipientWake } : {}),
                ...(attemptRecord.promptSha256 ? { uiReceipt: {
                  attemptedAt: attemptRecord.createdAt, promptSha256: attemptRecord.promptSha256 } } : {}) });
          } catch (error) {
            const failure = transportFailure(error);
            await receipt({ messageId: message.id, agent: message.from, state: 'delivery-error',
              attemptId, failure, error: failure.summary });
            if (!wakeAttempted && policy.autoWake !== false && recovery[message.to] && wakeAllowed
                && (failure.phase === 'preflight' || !failure.retryable || attempt >= attemptLimit)
                && shouldWakeRecipient(message.to, failure, target)) {
              wakeAttempted = true;
              await receipt({ messageId: message.id, agent: message.from, state: 'recipient-wake-attempt',
                attemptId, recipientFingerprint: fingerprint });
              let wake;
              try { wake = diagnosticWake(await recovery[message.to]({ ...target }, effectiveSettings, policy)); }
              catch { wake = diagnosticWake({ ready: false, reasonCode: 'wake-failed' }); }
              await receipt({ messageId: message.id, agent: message.from,
                state: wake.ready ? 'recipient-wake-ready' : 'recipient-wake-unavailable',
                attemptId, recipientFingerprint: fingerprint, wake });
              if (wake.ready) {
                recipientWake = wake;
                // Waking submits no prompt. The next ordinary transport attempt
                // retains the original envelope, route, claim guard and ID.
                attemptLimit = Math.max(attemptLimit, attempt + 1);
                continue;
              }
            }
            if (failure.retryable && attempt < attemptLimit) {
              await new Promise(resolve => setTimeout(resolve, Math.min(5000, policy.retryDelayMs * 2 ** (attempt - 1))));
              continue;
            }
            if (policy.deferErrors === true) {
              if (!failure.retrySafe && observers[message.to]) {
                try { await observe(message, settings); } catch { /* The persisted attempt is still pending. */ }
              }
              const status = summarizeDelivery(await receipts(message.id));
              return { message, deferred: true, resumed: false, reason: status.state, status };
            }
            throw new Error('Message ' + message.id + ' persisted; ' + failure.summary);
          }
          // An exception while recording an outcome must never be interpreted
          // as evidence that the transport did not send the message.
          await receipt({ messageId: message.id, agent: message.from,
            state: delivery.state, transport: delivery.transport, attemptId,
            ...(message.to==='claude' && delivery.runtimeResolution ? {runtimeResolution:delivery.runtimeResolution} : {}),
            ...(delivery.permissionAdjustment ? { permissionAdjustment: delivery.permissionAdjustment } : {}),
            ...(delivery.promptFile ? { promptFile: delivery.promptFile } : {}) });
          if (delivery.observation) await recordObservation(message, delivery.observation, attemptId);
          const adjusted = delivery.permissionAdjustment;
          return { message, delivery, ...(resumed ? { resumed: true } : {}),
            ...(adjusted ? { warnings: [{ code: 'permission-class-differs', senderClass: adjusted.senderClass,
              recipientClass: adjusted.recipientClass, action: 'Delivered anyway: the bridge asserted the recipient class to Claude and the prompt states both classes. The recipient keeps its own approval rules.' }] } : {}),
            ...(adoption ? { legacyConsumerUnfenced: true, redeliverySemantics: 'at-least-once-legacy-migration' } : {}),
            status: summarizeDelivery(await receipts(message.id)) };
        }
      }, policy), versionCheck);
    } catch (error) {
      // A busy endpoint never got as far as an attempt. Record that distinction
      // so an explicit resume can use this same persisted request later.
      if (error.code === 'BRIDGE_ENDPOINT_BUSY') {
        const failure = transportFailure(error);
        await receipt({ messageId: message.id, agent: message.from, state: 'delivery-error',
          failure, error: failure.summary });
        if (policy.deferErrors === true) return withVersionWarning({ message, deferred: true, resumed: false,
          reason: 'endpoint-busy', status: summarizeDelivery(await receipts(message.id)) }, versionCheck);
        throw new Error('Message ' + message.id + ' persisted; ' + failure.summary);
      }
      throw error;
    }
  }

  /** Current class of the recipient chat (bypass | prompting | null) for the prompt header. */
  async function recipientClassOf(agent, target, settings) {
    if (agent === 'claude' && typeof classReaders.claude === 'function') {
      try { const live = await classReaders.claude({ ...target }, settings); if (live) return live; } catch { /* use the next source */ }
    }
    if (target.permissionClass) return target.permissionClass;
    if (directory && agent !== 'claude') {
      try { return await directory.permissionClass(agent, { ...target }) ?? null; } catch { return null; }
    }
    return null;
  }

  /** Resume only requests with durable evidence that every attempt submitted nothing. */
  async function resume(id, options = {}) {
    const policy = transportOptions(options), message = await get(id), settings = await config();
    // Nothing to send: a reply to an external sender waits for that program.
    if (isExternalAddress(message.to)) {
      await markStoredForExternal(message);
      return { message, resumed: false, reason: 'stored-for-external', status: summarizeDelivery(await receipts(id)) };
    }
    if (!known(settings, message.from, message.senderSession) || !known(settings, message.to, message.recipientSession)) {
      throw new Error('Both peers must be registered or named as chats (app:<title or id>)');
    }
    return deliver(message, settings, { ...policy, ...options }, true);
  }

  async function recordObservation(message, result, attemptId) {
    const observation = diagnosticObservation({ observedAt: new Date().toISOString(), ...result });
    await receipt({ messageId: message.id, agent: message.from,
      state: observation.state, transport: observation.transport, observation, ...(attemptId ? { attemptId } : {}) });
    return observation;
  }

  /** One read-only native inspection; never submits, retries or acknowledges a task. */
  async function observe(message, settings, options) {
    let target = selectMessageTarget(message, settings), historicalResolution;
    if (!target) throw new Error('Recipient is not registered');
    const existing = await receipts(message.id);
    // Claude has no executor-state observer. A durable exact receipt or local
    // claim remains sufficient after a restart or transcript truncation.
    if (message.to === 'claude' && options?.refresh !== true) {
      const local = existing.find(row => row.agent === message.to
        && ['received','work-claimed','handled'].includes(row.state));
      const native = existing.find(row => row.state === 'recipient-observed'
        && row.observation?.evidence?.messageId === message.id);
      if (local || native) return { messageId: message.id, from: message.from, to: message.to,
        cached: true, observation: native?.observation ?? {state:'received',executionState:'unknown',
          reasonCode:'durable-local-recipient-record',evidence:{source:'bridge-receipt',messageId:message.id,receiptId:local.id}},
        status: summarizeDelivery(existing) };
    }
    // The immutable host route may contain no runtime ID. Retain the exact
    // observed runtime for read-only history even after it has exited.
    if (message.to === 'claude' && target.hostSessionId) {
      const historical = existing.map(row => row.observation?.evidence?.messageId === message.id
        ? row.observation.evidence.runtimeResolution : row.runtimeResolution)
        .filter(row => row?.hostSessionId===target.hostSessionId).at(-1);
      const sessionId = historical?.resolvedSessionId;
      if (sessionId) {
        target = {...target,sessionId};
        historicalResolution={...historical,source:'persisted-runtime-resolution'};
      }
    }
    const observer = observers[message.to];
    const uiAttempt = existing.filter(row => row.state === 'delivery-attempt'
      && row.recoveryMethod === 'claude-desktop-ui').at(-1);
    const { uiReceipt: ignoredUiReceipt, ...observerOptions } = options ?? {};
    const observationOptions = { ...observerOptions, bridgeRoot: root,
      ...(message.to === 'claude' && uiAttempt ? { uiReceipt: {
        attemptedAt: uiAttempt.createdAt, promptSha256: uiAttempt.promptSha256 } } : {}) };
    const result = observer ? await observer(target, settings, message, observationOptions) : {
      state: 'delivery-unconfirmed', reasonCode: 'inspection-unsupported',
      executionState: 'unconfirmed', nextAction: 'Use the recipient acknowledgement or correlated reply.',
    };
    if(historicalResolution && !result.evidence?.runtimeResolution) {
      result.evidence={...result.evidence,runtimeResolution:historicalResolution};
    }
    const attempt = existing.filter(row => row.state === 'delivery-attempt')
      .sort((a, b) => (a.attemptNumber ?? 0) - (b.attemptNumber ?? 0)).at(-1);
    const observation = await recordObservation(message, result, attempt?.attemptId);
    return { messageId: message.id, from: message.from, to: message.to,
      observation, status: summarizeDelivery(await receipts(message.id)) };
  }

  async function check(id, options = {}) {
    const message = await get(id), settings = await config();
    // A reply to an external sender has no chat to inspect; report the local record.
    if (isExternalAddress(message.to)) {
      return { messageId: message.id, from: message.from, to: message.to, status: summarizeDelivery(await receipts(id)) };
    }
    const target = selectMessageTarget(message, settings);
    if (!target) throw new Error('Recipient is not registered');
    return withEndpointLock(transportEndpointKey(message.to, target, settings),
      () => observe(message, settings, options), transportOptions(options));
  }

  /** `app:<id or title>` names one chat of an app; the bare app means the app itself. */
  async function chatOf(agent) {
    const address = parseChatAddress(agent);
    if (!address) return { app: agent };
    if (address.selector === undefined) return { app: address.app };
    // <app>:self is the chat running this command (how a chat the bridge created names itself).
    if (address.selector === 'self') {
      const found = await identify(address.app);
      if (!found?.detected || found.app !== address.app) throw new Error('This command is not running inside a ' + address.app + ' chat');
      return { app: address.app, session: found.session };
    }
    return { app: address.app, session: idSession(address.app, address.selector) ?? (await chooseChat(address.app, address.selector)).session };
  }

  /** An external sender (ext:<name>) reads its replies here with its `senderToken`. */
  async function inbox(agent, { senderToken, ...options } = {}) {
    const named = await chatOf(agent);
    agent = named.app;
    if (named.session && options.session == null) options = { ...options, session: named.session };
    if (isExternalAddress(agent)) {
      authenticate(await config(), agent, senderToken);
      if (options.session != null) throw new Error('An external sender carries no session identity');
    } else { assertAgent(agent); authenticate(null, agent, senderToken); }
    await init();
    const rows = [];
    for (const name of await readdir(join(state, 'messages'))) {
      if (!name.endsWith('.json')) continue;
      const row = await get(name.slice(0, -5));
      if (row.to === agent) rows.push(row);
    }
    rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (options.pending) return mailbox.pendingRows(rows, await receipts(), { ...options, agent });
    return rows.filter(message => !options.session || !message.recipientSession
      || sessionMatches(agent, options.session, message.recipientSession)).map(message => {
        if (options.includeBodies !== false) return message;
        const { body, ...metadata } = message; return metadata;
      });
  }

  /** An external sender (ext:<name>) records receipt of a reply with its `senderToken`. */
  async function receive(agent, id, { senderToken, session } = {}) {
    const named = await chatOf(agent);
    agent = named.app;
    if (isExternalAddress(agent)) authenticate(await config(), agent, senderToken);
    else { assertAgent(agent); authenticate(null, agent, senderToken); }
    // Within one app the chat id separates the recipient from the sender.
    const chatSession = session ?? named.session;
    const message = await getOrFinalize(assertId(id), isExternalAddress(agent) ? undefined : chatSession);
    if (message.to !== agent) throw new Error('Only intended recipient may acknowledge');
    const actual = chatSession == null || isExternalAddress(agent) ? undefined : normalizeSession(agent, chatSession);
    if (!actual && message.from === message.to) throw new Error('Name this chat with --chat ' + agent + ':<chat id> to record receipt of a message between two chats of one app');
    if (actual && message.recipientSession && !sessionMatches(agent, actual, message.recipientSession)) throw new Error('Only intended recipient may acknowledge');
    const previous = (await receipts(id)).find(row => row.state === 'received' && row.agent === agent);
    // File names never contain the ':' of an external address.
    return previous ?? receipt({ messageId: id, agent, state: 'received' }, id + '.' + agent.replace(':', '-') + '.received');
  }

  async function reply(agent, id, { body, kind = 'result', ...options } = {}) {
    // Only the app chat that received a message replies; an external sender reads replies with inbox.
    if (isExternalAddress(agent)) throw new Error('An external sender does not reply; it reads replies with inbox');
    const named = await chatOf(agent);
    agent = named.app;
    assertAgent(agent);
    const parent = await getOrFinalize(assertId(id), options.senderSession ?? named.session);
    // The answering chat's own class, when the bridge can see it is that chat.
    let senderClass, sameAppChat;
    const found = directory && !isExternalAddress(parent.from) ? await directory.detect(agent).catch(() => null) : null;
    const expected = options.senderSession ?? named.session ?? parent.recipientSession;
    if (found?.detected && found.permissionClass && (!expected || sessionMatches(agent, found.session, expected))) senderClass = found.permissionClass;
    // Within one app only the recipient chat answers, and it must be named or detected.
    if (parent.from === parent.to) {
      sameAppChat = options.senderSession ?? named.session ?? (found?.detected ? found.session : undefined);
      if (!sameAppChat) throw new Error('Name this chat with --chat ' + agent + ':<chat id> to reply within one app');
      if (!sessionMatches(agent, sameAppChat, parent.recipientSession)) throw new Error('Only the recipient chat may reply');
    }
    await receive(agent, id, { session: sameAppChat ?? expected });
    // Same terminal reply is idempotent even if the CLI response was lost.
    const hash = createHash('sha256').update(JSON.stringify(['bridge-reply.v1', id, agent, kind, body])).digest('hex');
    const replyId = `${hash.slice(0,8)}-${hash.slice(8,12)}-8${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`;
    const { senderSession = named.session ?? sameAppChat, recipientSession, ...sendOptions } = options;
    return send({ id: replyId, from: agent, to: parent.from, body, kind,
      replyTo: id, correlationId: parent.correlationId, senderSession, recipientSession,
      ...(senderClass ? { senderClass } : {}) }, sendOptions);
  }

  async function status({ includeBodies = true, id } = {}) {
    await init();
    if (id) assertId(id);
    const messages = [];
    for (const name of await readdir(join(state, 'messages'))) {
      if (name.endsWith('.json') && (!id || name === id + '.json')) messages.push(await get(name.slice(0, -5)));
    }
    const events = await receipts();
    return { root, messages: messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(message => {
        const rows = events.filter(row => row.messageId === message.id);
        const { body, ...metadata } = message;
        const delivery = summarizeDelivery(rows);
        if (!['received', 'recipient-observed'].includes(delivery.receiptState) && delivery.state !== 'superseded') {
          delivery.waitingSince ??= message.createdAt;
          delivery.waitingMs = Math.max(0, Date.now() - Date.parse(delivery.waitingSince));
        }
        return { ...(includeBodies ? message : metadata), receipts: rows, delivery };
      }) };
  }

  /** Recent messages of a chat: `app` (registered default, else most recent) or `app:<title or id>`. */
  async function read(agent) {
    const chosen = await resolveChat(agent);
    const settings = await config(), app = chosen.app;
    const target = { ...(registeredChat(app, chosen.session, settings) ?? {}), ...chosen.session };
    const effective = app === 'codex' && (target.threadId !== settings.agents?.codex?.threadId || !settings.codexCallerThreadId)
      ? { ...settings, codexCallerThreadId: target.threadId } : settings;
    return withEndpointLock(transportEndpointKey(app, target, settings), () =>
      ({ codex: readCodex, claude: readClaude, gemini: readAntigravity }[app](target, effective)));
  }

  /** Every chat of the three apps (or one app) with title, model and permission class,
   * newest first. The registered default chats are marked. Read-only. */
  async function discover({ app, models = true } = {}) {
    const apps = app === undefined ? [...AGENTS] : [assertAgent(app)];
    if (!directory) return { checkedAt: new Date().toISOString(), chats: {}, errors: Object.fromEntries(apps.map(name => [name, 'chat directory unavailable'])) };
    const settings = await config();
    const listed = await Promise.all(apps.map(name => directory.list(name, { includeModel: models })
      .then(rows => ({ name, rows }), error => ({ name, error: error?.message ?? 'unavailable' }))));
    const chats = {}, errors = {};
    for (const { name, rows, error } of listed) {
      if (error) { errors[name] = error; continue; }
      const registeredSession = configuredSession(name, settings);
      chats[name] = rows.map(row => {
        let isDefault = false;
        try { isDefault = Boolean(registeredSession && sessionMatches(name, chatIdentity(name, row), registeredSession)); } catch { isDefault = false; }
        return { ...row, address: name + ':' + sessionRef(name, chatIdentity(name, row)), ...(isDefault ? { registered: true } : {}) };
      });
    }
    return { checkedAt: new Date().toISOString(), counts: Object.fromEntries(Object.entries(chats).map(([name, rows]) => [name, rows.length])),
      chats, ...(Object.keys(errors).length ? { errors } : {}) };
  }

  async function diagnose(agent, {session}={}) {
    if(agent!=='claude')throw new Error('Host availability diagnostics currently support Claude');
    const settings=await config();
    return inspectClaudeHost(session??settings.agents?.claude,settings);
  }

  async function listMessages() {
    return Promise.all((await readdir(join(state, 'messages')))
      .filter(name => name.endsWith('.json')).map(name => get(name.slice(0,-5))));
  }
  const mailbox = createMailbox({ state, atomicCreate, get, receipts, receipt, listMessages });

  // No count cap: every pending message is tried once unless a caller passes its own limit.
  async function flush({ to, session, onlyUnsubmitted = false, limit = Infinity, deadlineAt, ...options } = {}) {
    if (to) {
      const named = await chatOf(to);
      to = named.app;
      if (named.session && session === undefined) session = named.session;
    }
    if (to) assertAgent(to);
    if (session && !to) throw new Error('Session-filtered flush requires a recipient agent');
    const actualSession = session === undefined ? undefined : normalizeSession(to, session);
    if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('Invalid flush limit');
    if (deadlineAt !== undefined && (!Number.isFinite(deadlineAt) || deadlineAt < 0)) throw new Error('Invalid flush deadline');
    const settings = await config();
    const snapshot = await status({ includeBodies: false });
    // Replies to external senders are stored, not sent; a task from a program
    // that has since been unregistered stays where it is.
    const pending = snapshot.messages.filter(row => !isExternalAddress(row.to)
      && (!isExternalAddress(row.from) || registered(settings, row.from))
      && (!to || row.to === to)
      && (!actualSession || (()=>{
        const recipient=row.recipientSession ?? buildMessageRoutes(row, settings).recipientSession;
        if(to==='claude' && recipient?.hostSessionId && actualSession.hostSessionId!==recipient.hostSessionId)return false;
        return sessionMatches(to, actualSession, recipient);
      })())
      && !row.receipts.some(event => ['native-accepted','transport-written','received','recipient-observed',
        'work-claimed','handled','message-superseded'].includes(event.state)
        || event.observation?.recipientObserved === true)
      && (!onlyUnsubmitted || (() => {
        try { return resumeDecision(row.receipts, recipientFingerprint(row.to, selectMessageTarget(row, settings), settings)).allowed; }
        catch { return false; }
      })())).slice(0, limit);
    const results = [];
    // One startup pass; serialize targets and never keep a waiting process alive.
    for (const row of pending) {
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) break;
      let result;
      // One message that cannot be resumed never stops the rest of the pass.
      try { result = await resume(row.id, { ...options, maxAttempts: 1, deferErrors: true }); }
      catch (error) { results.push({ messageId: row.id, resumed: false, reason: 'resume-failed', error: error?.message ?? 'failed',
        status: { ...row.delivery, requiresAttention: true } }); continue; }
      results.push({ messageId: row.id, resumed: result.resumed === true, reason: result.reason, status: result.status,
        ...(result.warnings ? { warnings: result.warnings } : {}) });
    }
    return { inspected: pending.length, results,
      ...(results.length < pending.length ? {budgetExceeded:true} : {}),
      requiresAttention: results.some(result => result.status?.requiresAttention === true) };
  }

  /** Current registered app versions against the verified baseline. Read-only;
   * starts no app and sends no message. */
  async function appVersions({ fresh = true } = {}) {
    const settings = await config();
    const baseline = await loadVerifiedAppVersions(root);
    const apps = Object.fromEntries(await Promise.all(AGENTS.map(async agent => {
      if (!settings.agents?.[agent]) return [agent, { agent, state: 'unregistered', current: null, verified: null }];
      const reading = await readAppVersion(agent, settings.agents[agent], settings, { fresh })
        ?? normalizeAppVersionReading(agent, { reason: 'version-check-disabled' });
      return [agent, compareAppVersion(reading, baseline.apps[agent])];
    })));
    const pending = AGENTS.filter(agent => !['verified', 'unregistered'].includes(apps[agent].state));
    return { checkedAt: new Date().toISOString(),
      baseline: { source: baseline.source, ...(baseline.updatedAt ? { updatedAt: baseline.updatedAt } : {}) },
      apps, allVerified: pending.length === 0, requiresAttention: pending.length > 0,
      ...(pending.length ? { pending, nextAction: APP_REVERIFY_ACTION } : {}) };
  }

  /** Evidence for the current versions comes only from deliveries whose attempt
   * recorded that exact recipient version. `record` stores verified apps once. */
  async function verifyAppVersions({ record = false } = {}) {
    const report = await appVersions();
    const { messages } = await status({ includeBodies: false });
    const current = Object.fromEntries(AGENTS.map(agent => [agent, report.apps[agent].current ?? null]));
    const registered = AGENTS.filter(agent => report.apps[agent].state !== 'unregistered');
    const evidence = evaluateAppVersionEvidence(messages, current, registered);
    const verifiable = AGENTS.filter(agent => evidence[agent].passed && report.apps[agent].state !== 'verified');
    let recorded = [], baseline;
    if (record && verifiable.length) {
      baseline = await recordVerifiedAppVersions(root, verifiable.map(agent => ({ agent, version: current[agent],
        source: report.apps[agent].source, messageIds: evidence[agent].routes.flatMap(route => route.messageIds.slice(-1)) })));
      recorded = verifiable;
    }
    const apps = Object.fromEntries(AGENTS.map(agent => [agent, { ...(recorded.includes(agent)
      ? compareAppVersion(normalizeAppVersionReading(agent, { version: current[agent], source: report.apps[agent].source }),
        baseline.apps[agent]) : report.apps[agent]), inboundRoutes: evidence[agent].routes }]));
    const pending = AGENTS.filter(agent => !['verified', 'unregistered'].includes(apps[agent].state));
    return { checkedAt: report.checkedAt,
      baseline: baseline ? { source: baseline.source, updatedAt: baseline.updatedAt } : report.baseline,
      apps, verifiable, recorded, allVerified: pending.length === 0,
      ...(pending.length ? { pending, nextAction: APP_REVERIFY_ACTION } : {}) };
  }

  /** Apps registered in this state root, in protocol order. */
  async function registeredAgents() {
    await init();
    let settings;
    try { settings = await config(); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return AGENTS.filter(agent => settings.agents?.[agent]);
  }

  /** Active write reservations, derived from unfinished delegations. Read-only. */
  async function reservations() {
    await init();
    const settings = await config();
    return { checkedAt: new Date().toISOString(), ttlHours: reservationTtlMs(settings) / 3600000,
      reservations: await currentReservations(settings) };
  }

  /** Explicitly end a reservation (for example an abandoned task). Idempotent. */
  async function releaseScope(id) {
    const message = await get(id);
    if (!delegationScope(message)) throw new Error('Only a delegated task with a write scope has a reservation');
    return receipt({ messageId: id, agent: message.from, state: 'scope-released' }, id + '.scope-released');
  }

  /** On-demand comparison with the task baseline; records nothing. */
  async function scopeCheck(id) {
    const message = await get(id), scope = delegationScope(message);
    if (!scope) throw new Error('Only a delegated task has a scope baseline');
    const baseline = await readScopeBaseline(id);
    if (!baseline) return { messageId: id, available: false, reason: 'baseline-missing' };
    const settings = await config();
    const check = await checkScope({ scope, baseline, messages: await listMessages(), exclude: [state], ...scopeGit(settings) });
    return { ...check, onDemand: true, note: scopeCheckNote(check) };
  }

  /** `agent` may name the claiming chat (`app:<id>`); `session` is that chat's identity.
   * A new chat's first message is stored here when the creator could not see its id. */
  async function claim(agent, id, options = {}) {
    const named = await chatOf(agent);
    const session = options.session ?? named.session;
    if (session) await getOrFinalize(assertId(id), session);
    return mailbox.claim(named.app, id, { ...options, ...(session && options.session == null ? { session } : {}) });
  }

  // ------------------------------------------------------------------ new chats
  const pendingNewPath = id => join(state, 'pending-new', assertId(id) + '.json');
  // The new chat names itself: `--chat <app>:self` is the chat running the command.
  const SELF = Object.freeze({ codex: { threadId: 'self' }, claude: { sessionId: 'self' }, gemini: { conversationId: 'self' } });
  const NEW_CHAT_TRANSPORT = Object.freeze({ codex: 'codex-create-thread', gemini: 'antigravity-new-conversation', claude: 'claude-new-session-link' });

  /** Store a new chat's first message once that chat is known. Idempotent. */
  async function finalizeNewChat(id, session) {
    let pending;
    try { pending = JSON.parse(await readFile(pendingNewPath(id), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const message = validateEnvelope({ ...pending.message, recipientSession: normalizeSession(pending.message.to, session) });
    await init();
    const created = await atomicCreate(join(state, 'messages', message.id + '.json'), message);
    const stored = created ? message : await get(message.id);
    if (!sessionMatches(stored.to, stored.recipientSession, message.recipientSession)) throw new Error('This first message belongs to another new chat');
    if (created) {
      const settings = await config(), attemptId = randomUUID();
      await receipt({ messageId: message.id, agent: message.from, state: 'persisted' });
      await receipt({ messageId: message.id, agent: message.from, state: 'delivery-attempt', attemptId, attemptNumber: 1, resumed: false,
        recipientFingerprint: recipientFingerprint(message.to, { ...message.recipientSession }, settings), permissions: pending.permissions,
        newChat: { title: pending.title, transport: pending.transport } }, message.id + '.new-chat-attempt');
      await receipt({ messageId: message.id, agent: message.from, state: 'native-accepted', transport: pending.transport, attemptId },
        message.id + '.new-chat-accepted');
    }
    await unlink(pendingNewPath(id)).catch(() => {});
    return stored;
  }

  /** A message by id; a new chat's first message is stored on its first claim, receive or reply. */
  async function getOrFinalize(id, session) {
    try { return await get(id); }
    catch (error) {
      if (error.code !== 'ENOENT' || !session) throw error;
      const stored = await finalizeNewChat(id, session);
      if (!stored) throw error;
      return stored;
    }
  }

  /** Codex creates a thread on behalf of an existing Codex chat, whose screen shows the call:
   * the sending Codex chat, else --via, else a bridge/test/waiting chat that is not the registered one. */
  async function codexCaller({ via, senderApp, senderSession, settings }) {
    if (via) {
      const address = parseChatAddress(String(via).includes(':') ? via : 'codex:' + via);
      if (address?.app !== 'codex' || !address.selector) throw new Error('--via names a Codex chat (codex:<title or id>)');
      return (await resolveChat('codex:' + address.selector)).session.threadId;
    }
    if (senderApp === 'codex' && senderSession?.threadId) return senderSession.threadId;
    const registeredThreads = new Set([settings.agents?.codex?.threadId, settings.codexCallerThreadId].filter(Boolean));
    const chats = directory ? await directory.list('codex').catch(() => []) : [];
    const pick = chats.find(chat => !chat.subagent && chat.rollout !== false && !registeredThreads.has(chat.threadId)
      && /브리지|시험|대기|bridge|test/i.test(chat.title ?? ''));
    if (!pick) throw new Error('Codex creates a thread on behalf of an existing Codex chat (its screen shows the call). Pass --via codex:<chat title or id>.');
    return pick.threadId;
  }

  /** Start a chat with the app's own feature. With a body, the first prompt is a bridge
   * message (claim and reply commands included) whose reply returns to the sending chat. */
  async function newChat({ app, title, model, effort, folder, project, via, from, kind, body, id } = {}, { senderToken } = {}) {
    assertAgent(app);
    if (senderToken !== undefined || isExternalAddress(from)) throw new Error('An external sender cannot start chats');
    if (typeof creators[app] !== 'function') throw new Error('Starting ' + app + ' chats is unavailable here');
    await init();
    const settings = await config(), name = chatTitle(title, { body }), warnings = [];
    let pending = null, prompt, resolution = {}, senderApp, senderSession;
    if (body !== undefined && body !== null) {
      const addressed = await resolveAddresses({ from, body, kind: kind ?? 'task' }, settings);
      warnings.push(...addressed.warnings);
      resolution = addressed.resolution;
      let input = { ...addressed.input, to: app, kind: kind ?? 'task', id: assertId(id ?? randomUUID()) };
      input.senderSession ??= configuredSession(input.from, settings);
      senderApp = input.from;
      senderSession = input.senderSession ? normalizeSession(input.from, input.senderSession) : undefined;
      if (typeof input.body === 'string' && Buffer.byteLength(input.body, 'utf8') > MAX_BODY_BYTES) {
        const file = await storeBody(state, input.id, input.body);
        input = { ...input, body: bodyPointer(file.path, file.bytes, file.sha256), bodyFile: file };
      }
      const draft = makeEnvelope({ ...input, recipientSession: SELF[app], guardedDelivery: 'claim-v1' });
      const permissions = { sender: draft.senderClass ?? registeredChat(draft.from, draft.senderSession, settings)?.permissionClass ?? null, recipient: null };
      prompt = renderPrompt(draft, root, [], { permissions });
      const { recipientSession: placeholder, ...message } = draft;
      pending = { version: 1, message, app, title: name, transport: NEW_CHAT_TRANSPORT[app], permissions, createdAt: new Date().toISOString() };
      await mkdir(join(state, 'pending-new'), { recursive: true });
      if (!await atomicCreate(pendingNewPath(message.id), pending)) throw new Error('Message ID already used for a different envelope');
    } else {
      prompt = 'agent-bridge로 만든 채팅입니다. 이어서 오는 요청을 기다리세요.';
      const found = app === 'codex' && !via && directory ? await directory.detect('codex').catch(() => null) : null;
      if (found?.detected) { senderApp = 'codex'; senderSession = found.session; }
    }
    const unsupported = (names, action) => {
      const given = names.filter(([, value]) => value !== undefined && value !== null).map(([option]) => option);
      if (given.length) warnings.push({ code: 'option-unsupported', app, options: given, action });
    };
    let session = null, extra = {};
    try {
      if (app === 'codex') {
        const callerThreadId = await codexCaller({ via, senderApp, senderSession, settings });
        const created = await creators.codex({ prompt, title: name, model, effort, project, folder, callerThreadId });
        session = normalizeSession('codex', { threadId: created.threadId, hostId: created.hostId ?? 'local' });
        extra = { via: 'codex:' + callerThreadId };
      } else if (app === 'gemini') {
        unsupported([['--folder', folder], ['--project', project], ['--via', via]], 'Antigravity new-conversation takes only --model and --title.');
        if (effort !== undefined && effort !== null) warnings.push({ code: 'option-unsupported', app, options: ['--effort'], action: 'Antigravity ignores effort for a new conversation.' });
        let text = prompt;
        if (text.length > 20000 && pending) {
          const handed = await handOffPrompt(prompt, pending.message, root, 'gemini-new');
          text = handed.prompt; extra = { promptFile: handed.file };
        }
        const created = await creators.gemini({ prompt: text, title: name, model });
        session = normalizeSession('gemini', { conversationId: created.conversationId });
      } else {
        unsupported([['--model', model], ['--effort', effort], ['--project', project], ['--via', via]], 'A Claude link takes only a folder and a prompt.');
        let text;
        if (pending) {
          const handed = await handOffPrompt(prompt, pending.message, root, 'claude-new');
          text = '[agent-bridge v1 | ' + pending.message.from + ' → claude | ' + pending.message.kind + ']\nMessage ID: ' + pending.message.id
            + '\n이 채팅은 agent-bridge가 만들었습니다. 아래 파일 전체를 읽고 그 안의 브리지 메시지(claim·reply 명령 포함)를 이 채팅에 온 메시지로 따르세요.\n' + handed.file.path;
          if ([...text].length > CLAUDE_LINK_PROMPT_MAX) throw new Error('The bridge path is too long for a Claude link');
          extra = { promptFile: handed.file };
        }
        await creators.claude({ prompt: text, folder });
      }
    } catch (error) {
      if (pending) await unlink(pendingNewPath(pending.message.id)).catch(() => {});
      throw error;
    }
    const message = pending && session ? await finalizeNewChat(pending.message.id, session) : null;
    return { app, chat: session ? app + ':' + sessionRef(app, session) : null, title: name,
      state: session ? 'created' : 'awaiting-user-submit', ...extra,
      ...(message ? { message, status: summarizeDelivery(await receipts(message.id)) } : pending ? { messageId: pending.message.id } : {}),
      ...(Object.keys(resolution).length ? { resolution } : {}), ...(warnings.length ? { warnings } : {}),
      nextAction: session ? (pending ? 'The new chat claims the first message and replies once to the sending chat.' : 'Send to it with --to ' + app + ':' + sessionRef(app, session) + '.')
        : 'Claude opened a new session with the prompt filled in. The user presses send; the session then claims the message and replies.' };
  }

  return { root, send, resume, inbox, receive, reply, status, check, read, discover, diagnose, get, receipts,
    claim, supersede: mailbox.supersede, flush, appVersions, verifyAppVersions,
    reservations, releaseScope, scopeCheck, registeredAgents, identify, resolveChat, newChat,
    chats: (app, options) => directory ? directory.list(assertAgent(app), options) : Promise.reject(new Error('chat directory unavailable')) };
}
