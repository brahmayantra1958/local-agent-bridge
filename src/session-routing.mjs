import { isExternalAddress } from './external-address.mjs';

const fields = Object.freeze({
  codex: ['threadId', 'hostId'],
  claude: ['sessionId', 'hostSessionId'],
  gemini: ['conversationId', 'projectId'],
});
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function sessionFields(agent) {
  if (!Object.hasOwn(fields, agent)) throw new Error('Unknown session agent: ' + agent);
  return fields[agent];
}

/** Envelope routes contain identities only, never pipe names, credentials or permissions.
 * An external sender (ext:<name>) is not a chat and carries no session. */
export function normalizeSession(agent, value) {
  if (isExternalAddress(agent)) {
    if (value == null) return undefined;
    throw new Error('An external sender carries no session identity');
  }
  const allowed = sessionFields(agent);
  if (value == null) return undefined;
  if (!object(value)) throw new Error('Session identity must be an object');
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error('Unexpected session identity field');
  const result = {};
  for (const key of allowed) {
    if (value[key] === undefined) continue;
    if (!identifier(value[key])) throw new Error('Invalid session identity ' + key);
    result[key] = value[key];
  }
  if (agent === 'codex' && !result.threadId
      || agent === 'claude' && !result.sessionId && !result.hostSessionId
      || agent === 'gemini' && !result.conversationId) throw new Error('Missing ' + agent + ' session identity');
  if (agent === 'codex') result.hostId ??= 'local';
  return result;
}

/** The registered (default) chat of an app, as a session identity; undefined when none. */
export function configuredSession(agent, settings) {
  if (isExternalAddress(agent)) return undefined;
  const current = settings?.agents?.[agent];
  if (!current) return undefined;
  const selected = Object.fromEntries(sessionFields(agent).filter(key => current[key] !== undefined)
    .map(key => [key, current[key]]));
  // Legacy mock adapters and registrations may not have session metadata.
  if (!Object.keys(selected).length) return undefined;
  return normalizeSession(agent, selected);
}

/** Compare logical chats, allowing Claude's runtime sessionId to change within one host. */
export function sessionMatches(agent, left, right) {
  if (isExternalAddress(agent)) return false;
  const a = normalizeSession(agent, left), b = normalizeSession(agent, right);
  if (!a || !b) return false;
  if (agent === 'codex') return a.threadId === b.threadId && a.hostId === b.hostId;
  if (agent === 'claude') {
    if (a.hostSessionId && b.hostSessionId) return a.hostSessionId === b.hostSessionId;
    return Boolean(a.sessionId && b.sessionId && a.sessionId === b.sessionId);
  }
  return a.conversationId === b.conversationId
    && (!a.projectId || !b.projectId || a.projectId === b.projectId);
}

/** Capture routes when first persisting a request. A reply pins the original sender. */
export function buildMessageRoutes(input, settings, parent = null) {
  const explicitSender = normalizeSession(input.from, input.senderSession);
  const explicitRecipient = normalizeSession(input.to, input.recipientSession);
  if (parent && (input.from !== parent.to || input.to !== parent.from)) {
    throw new Error('Reply endpoints do not match parent');
  }
  const parentSender = parent && normalizeSession(parent.from, parent.senderSession);
  const parentRecipient = parent && normalizeSession(parent.to, parent.recipientSession);
  if (explicitRecipient && parentSender && !sessionMatches(input.to, explicitRecipient, parentSender)) {
    throw new Error('Reply recipient session does not match original sender');
  }
  if (explicitSender && parentRecipient && !sessionMatches(input.from, explicitSender, parentRecipient)) {
    throw new Error('Reply sender session does not match original recipient');
  }
  const senderSession = explicitSender || parentRecipient || configuredSession(input.from, settings);
  const recipientSession = parentSender || explicitRecipient || configuredSession(input.to, settings);
  return { ...(senderSession ? { senderSession } : {}), ...(recipientSession ? { recipientSession } : {}) };
}

/** Runtime policy stays current; a persisted recipient never falls back to another chat.
 * A message pinned to a chat needs no registration: the pinned identity is the target. */
export function selectMessageTarget(message, settings) {
  // A reply to an external sender is stored for it; there is no chat to reach.
  if (isExternalAddress(message.to)) throw new Error('An external sender has no transport target');
  const configured = settings?.agents?.[message.to];
  const pinned = normalizeSession(message.to, message.recipientSession);
  if (!configured) {
    if (!pinned) throw new Error('Recipient chat is unknown: name it with --to ' + message.to + ':<title or id>');
    return { ...pinned };
  }
  if (!pinned) return configured;
  const target = { ...configured };
  for (const key of sessionFields(message.to)) delete target[key];
  // File evidence, title and permission class of a different configured chat must not be reused.
  const currentIdentity = configuredSession(message.to, settings);
  if (!currentIdentity || !sessionMatches(message.to, pinned, currentIdentity)) {
    for (const key of ['rolloutPath', 'deliveryEventsPath', 'permissionClass', 'permissionEvidence', 'title']) delete target[key];
  }
  return { ...target, ...pinned };
}

/** The registration of the chat a message is pinned to, or null when that chat
 * is not the registered one (its class and title belong to the registered chat only). */
export function registeredChat(agent, session, settings) {
  if (isExternalAddress(agent)) return null;
  const configured = settings?.agents?.[agent];
  if (!configured) return null;
  const current = configuredSession(agent, settings);
  if (!session) return configured;
  return current && sessionMatches(agent, session, current) ? configured : null;
}

/** The id written after `app:` for a chat: Codex thread, Claude host (stable across
 * runtime restarts) else runtime session, Antigravity conversation. */
export function sessionRef(agent, session) {
  if (!session || typeof session !== 'object') return null;
  if (agent === 'codex') return session.threadId ?? null;
  if (agent === 'claude') return session.hostSessionId ?? session.sessionId ?? null;
  if (agent === 'gemini') return session.conversationId ?? null;
  return null;
}

const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLAUDE_HOST = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `app` or `app:<id or title>`; null for anything else (ext:<name> included). */
export function parseChatAddress(value) {
  if (typeof value !== 'string') return null;
  const match = /^(codex|claude|gemini)(?::([\s\S]*))?$/.exec(value.trim());
  if (!match) return null;
  const selector = match[2]?.trim();
  return { app: match[1], ...(selector ? { selector } : {}) };
}

/** The session identity an id names, or null when the selector is not an id. */
export function idSession(app, selector) {
  if (typeof selector !== 'string') return null;
  if (app === 'codex' && CHAT_ID.test(selector)) return normalizeSession('codex', { threadId: selector });
  if (app === 'claude' && CHAT_ID.test(selector)) return normalizeSession('claude', { sessionId: selector });
  if (app === 'claude' && CLAUDE_HOST.test(selector)) return normalizeSession('claude', { hostSessionId: selector });
  if (app === 'gemini' && CHAT_ID.test(selector)) return normalizeSession('gemini', { conversationId: selector });
  return null;
}
