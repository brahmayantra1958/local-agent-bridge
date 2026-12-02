import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const SIDECAR_VERSION = 1;
export const SIDECAR_MAX_REQUEST = 128 * 1024;
export const SIDECAR_OPERATIONS = new Set(['ping', 'metadata', 'list', 'create', 'models', 'send']);
export const SIDECAR_ERRORS = new Set([
  'ANTIGRAVITY_ENDPOINT_UNAVAILABLE', 'ANTIGRAVITY_CREDENTIAL_UNAVAILABLE',
  'ANTIGRAVITY_TARGET_UNAVAILABLE', 'ANTIGRAVITY_TARGET_MISMATCH',
  'ANTIGRAVITY_AGENTAPI_UNAVAILABLE', 'ANTIGRAVITY_AGENTAPI_UNCERTAIN', 'ANTIGRAVITY_MODEL_UNAVAILABLE',
]);

export const sidecarEndpointPath = (home = homedir()) =>
  join(home, '.gemini', 'config', 'sidecars', 'agent-bridge', 'bridge-endpoint.json');

export function sidecarError(code, submitted = false) {
  return Object.assign(new Error(`Antigravity Sidecar: ${code}`), {
    code, delivery: { submitted, phase: submitted ? 'response' : 'preflight', retryable: false },
  });
}

export function isLiveAntigravityProfileInTest(home = homedir()) {
  const profile = path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
  return Boolean(process.env.NODE_TEST_CONTEXT) && (!home || profile(home) === profile(homedir()));
}

export async function callAntigravitySidecar(operation, payload = {}, { home, timeoutMs = 20000 } = {}) {
  if (!SIDECAR_OPERATIONS.has(operation) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
    throw new TypeError('Invalid Antigravity Sidecar operation or timeout');
  }
  if (process.env.NODE_TEST_CONTEXT) {
    const normalize = async path => {
      const location = await realpath(path).catch(() => resolve(path));
      return process.platform === 'win32' ? location.toLowerCase() : location;
    };
    const actualHome = await normalize(homedir());
    if (!home || await normalize(home) === actualHome) throw sidecarError('ANTIGRAVITY_ENDPOINT_UNAVAILABLE');
  }
  let endpoint;
  try { endpoint = JSON.parse(await readFile(sidecarEndpointPath(home), 'utf8')); }
  catch { throw sidecarError('ANTIGRAVITY_ENDPOINT_UNAVAILABLE'); }
  if (endpoint?.version !== SIDECAR_VERSION || !Number.isSafeInteger(endpoint.port)
    || endpoint.port < 1 || endpoint.port > 65535 || !/^[a-f0-9]{64}$/.test(endpoint.key ?? '')) {
    throw sidecarError('ANTIGRAVITY_ENDPOINT_UNAVAILABLE');
  }
  const body = JSON.stringify({ operation, payload, budgetMs: timeoutMs });
  if (Buffer.byteLength(body) > SIDECAR_MAX_REQUEST) throw sidecarError('ANTIGRAVITY_AGENTAPI_UNAVAILABLE');
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${endpoint.port}/bridge`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${endpoint.key}` }, body,
    });
    if (response.status === 401 || response.status === 403) throw sidecarError('ANTIGRAVITY_ENDPOINT_UNAVAILABLE');
    const result = await response.json();
    if (response.ok && result?.ok === true && result.value && typeof result.value === 'object') return result.value;
    if (result?.ok === false && SIDECAR_ERRORS.has(result.code)) {
      throw sidecarError(result.code, result.code === 'ANTIGRAVITY_AGENTAPI_UNCERTAIN');
    }
    throw new Error('Invalid Sidecar response');
  } catch (error) {
    if (SIDECAR_ERRORS.has(error.code)) throw error;
    const unreachable = !response && ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(error.cause?.code);
    const uncertain = (operation === 'send' || operation === 'create') && !unreachable;
    throw sidecarError(uncertain ? 'ANTIGRAVITY_AGENTAPI_UNCERTAIN' : 'ANTIGRAVITY_ENDPOINT_UNAVAILABLE', uncertain);
  }
}
