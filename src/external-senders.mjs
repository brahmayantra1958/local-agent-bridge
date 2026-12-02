import { createHash, timingSafeEqual } from 'node:crypto';
import { withEndpointLock } from './transport-runtime.mjs';
import { configPath, readJsonFile, replaceJson, configLockKey, backupConfig } from './join.mjs';
import { EXTERNAL_MODES, EXTERNAL_LABEL_MAX, isExternalName, isExternalAddress, externalName } from './external-address.mjs';

// External senders are registered in .bridge/config.json under `externals`:
//   { "<name>": { label, mode, tokenSha256, registeredAt } }
// Registering, replacing and unregistering are user actions that the program
// runs at its user's request, like join; a peer chat never registers or changes
// one. Only the SHA-256 of the program's token is stored. The token itself is
// never written, returned, or recorded in a message or receipt.

export const MIN_EXTERNAL_TOKEN_CHARACTERS = 32;
const DIGEST = /^[0-9a-f]{64}$/;
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const sameDigest = (left, right) => typeof left === 'string' && typeof right === 'string'
  && DIGEST.test(left) && DIGEST.test(right) && timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));

function checkName(name) {
  if (!isExternalName(name)) throw new Error('External sender name must match ^[a-z][a-z0-9-]{1,31}$ (the bare name, without ext:)');
  return name;
}

function checkLabel(label) {
  if (typeof label !== 'string') throw new Error('An external sender label is required');
  const value = label.trim(), length = [...value].length;
  if (!length || length > EXTERNAL_LABEL_MAX) throw new Error('External sender label must be 1 to ' + EXTERNAL_LABEL_MAX + ' characters');
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) throw new Error('External sender label must be plain text on one line');
  return value;
}

function checkMode(mode) {
  if (!EXTERNAL_MODES.includes(mode)) throw new Error('External sender mode must be prompting, bypass or match-recipient');
  return mode;
}

/** The token as stored for comparison: UTF-8 text, trimmed, at least 32 characters. */
export function normalizeExternalToken(token) {
  if (typeof token !== 'string') throw new Error('An external sender token is required (--token-file)');
  const value = token.trim();
  if ([...value].length < MIN_EXTERNAL_TOKEN_CHARACTERS) {
    throw new Error('An external sender token must be at least ' + MIN_EXTERNAL_TOKEN_CHARACTERS + ' characters');
  }
  return value;
}

function registryOf(settings) {
  const value = settings?.externals;
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid externals registration in .bridge/config.json');
  return value;
}

const publicEntry = (name, entry) => ({ name, label: entry?.label, mode: entry?.mode, registeredAt: entry?.registeredAt });

/** The registration behind an address, without its token digest; null when absent. */
export function externalRegistration(settings, address) {
  if (!isExternalAddress(address)) return null;
  const name = externalName(address), registry = registryOf(settings);
  if (!Object.hasOwn(registry, name)) return null;
  const entry = registry[name];
  if (!entry || typeof entry !== 'object' || !EXTERNAL_MODES.includes(entry.mode) || typeof entry.label !== 'string') {
    throw new Error('Invalid registration for ' + address + ' in .bridge/config.json');
  }
  return { address, ...publicEntry(name, entry) };
}

/** A program proves it is `address` with its token (timing-safe digest comparison). */
export function authenticateExternal(settings, address, token) {
  if (!isExternalAddress(address)) throw new Error('Invalid external sender: ' + address);
  if (token === undefined || token === null) throw new Error('A sender token is required for ' + address + ' (--sender-token-file)');
  const digest = sha256(normalizeExternalToken(token));
  const registration = externalRegistration(settings, address);
  if (!registration) throw new Error('External sender ' + address + ' is not registered');
  if (!sameDigest(digest, registryOf(settings)[registration.name].tokenSha256)) {
    throw new Error('Sender token does not match ' + address);
  }
  return registration;
}

async function readRegisteredConfig(root) {
  const settings = await readJsonFile(configPath(root), null);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error('No bridge registration at this root (.bridge/config.json is missing); check --root or run Setup first');
  }
  return settings;
}

/** Register (or, with replace, change) one external sender. An identical
 * registration changes nothing. Written like join: one mutex per state root,
 * a config.backup-<timestamp>.json, then an atomic replace; other fields stay. */
export async function registerExternal(bridge, { name, label, mode, token, replace = false, now = () => new Date() } = {}) {
  checkName(name);
  const plain = checkLabel(label);
  checkMode(mode);
  const tokenSha256 = sha256(normalizeExternalToken(token));
  if (typeof replace !== 'boolean') throw new Error('replace must be true or false');
  const root = bridge.root;
  return withEndpointLock(configLockKey(root), async () => {
    const settings = await readRegisteredConfig(root), registry = registryOf(settings);
    const existing = Object.hasOwn(registry, name) ? registry[name] : undefined;
    if (existing) {
      if (existing.label === plain && existing.mode === mode && sameDigest(existing.tokenSha256, tokenSha256)) {
        return { ok: true, unchanged: true, external: publicEntry(name, existing) };
      }
      if (!replace) {
        throw new Error('External sender ext:' + name + ' is already registered with a different label, mode or token. '
          + 'Run again with --replace true only if the user wants to replace it.');
      }
    }
    const at = now();
    const entry = { label: plain, mode, tokenSha256, registeredAt: at.toISOString() };
    await backupConfig(root, at);
    await replaceJson(configPath(root), { ...settings, externals: { ...registry, [name]: entry } });
    return { ok: true, ...(existing ? { replaced: true } : {}), external: publicEntry(name, entry) };
  });
}

/** Remove one external sender; its own token must match. */
export async function unregisterExternal(bridge, { name, token, now = () => new Date() } = {}) {
  checkName(name);
  const tokenSha256 = sha256(normalizeExternalToken(token));
  const root = bridge.root;
  return withEndpointLock(configLockKey(root), async () => {
    const settings = await readRegisteredConfig(root), registry = registryOf(settings);
    if (!Object.hasOwn(registry, name)) throw new Error('External sender ext:' + name + ' is not registered');
    if (!sameDigest(registry[name]?.tokenSha256, tokenSha256)) throw new Error('Token does not match ext:' + name);
    const { [name]: removed, ...rest } = registry;
    await backupConfig(root, now());
    await replaceJson(configPath(root), { ...settings, externals: rest });
    return { ok: true, unregistered: true, external: publicEntry(name, removed) };
  });
}

/** Registered external senders without their token digests. Read-only. */
export async function listExternals(bridge) {
  const registry = registryOf(await readJsonFile(configPath(bridge.root), null) ?? {});
  return { externals: Object.keys(registry).filter(isExternalName).sort().map(name => publicEntry(name, registry[name])) };
}

/** The permission class the transports and the Claude hold guard use for one
 * delivery. match-recipient takes the recipient chat's current class: Claude
 * through `readers.claude` (its live session's latest recorded mode), Codex and
 * Gemini from their configured permissionClass. Unknown stays prompting. */
export async function resolveExternalSenderClass(external, recipient, target, settings, readers = {}) {
  if (external?.mode === 'prompting' || external?.mode === 'bypass') return external.mode;
  const read = readers[recipient] ?? (recipient === 'claude' ? null : current => current?.permissionClass);
  let value = null;
  if (typeof read === 'function') {
    try { value = await read({ ...target }, settings); } catch { value = null; }
  }
  return value === 'bypass' || value === 'prompting' ? value : 'prompting';
}
