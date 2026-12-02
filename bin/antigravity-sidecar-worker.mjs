import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { execFileAsync } from '../src/runtime.mjs';
import { SIDECAR_ERRORS, SIDECAR_MAX_REQUEST, SIDECAR_VERSION, sidecarEndpointPath, sidecarError } from '../src/antigravity-sidecar.mjs';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const key = randomBytes(32).toString('hex');
const authorization = Buffer.from(`Bearer ${key}`);
const endpointFile = sidecarEndpointPath();
const authCode = 'ANTIGRAVITY_CREDENTIAL_UNAVAILABLE';
const unavailable = 'ANTIGRAVITY_TARGET_UNAVAILABLE';
const startError = 'ANTIGRAVITY_AGENTAPI_UNAVAILABLE';
const statuses = { RUN_STATE_IDLE: 'CASCADE_RUN_STATUS_IDLE', RUN_STATE_RUNNING: 'CASCADE_RUN_STATUS_RUNNING',
  RUN_STATE_CANCELLING: 'CASCADE_RUN_STATUS_CANCELING' };

// This address/token are supplied to this process by Antigravity's managed Sidecar.
// The bundled conversations skill documents this read-only ConversationService.
async function conversationRequest(method, payload, timeoutMs) {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS;
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!address || !token) throw sidecarError(authCode);
  let url;
  try { url = new URL(address.includes('://') ? address : `http://${address}`); }
  catch { throw sidecarError(authCode); }
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.username || url.password || !url.port) throw sidecarError(authCode);
  if (timeoutMs < 1) throw sidecarError(unavailable);
  const writing = method === 'CreateConversation';
  const failed = () => writing ? sidecarError('ANTIGRAVITY_AGENTAPI_UNCERTAIN', true) : sidecarError(unavailable);
  const response = await fetch(`${url.origin}/product.v1.ConversationService/${method}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    headers: { 'content-type': 'application/json', 'connect-protocol-version': '1', 'x-antigravity-csrf-token': token },
    body: JSON.stringify(payload),
  }).catch(() => { throw failed(); });
  if (response.status === 401 || response.status === 403) throw sidecarError(authCode);
  if (!response.ok) throw response.status === 400 && writing
    ? sidecarError('ANTIGRAVITY_MODEL_UNAVAILABLE') : response.status === 400 ? sidecarError(unavailable) : failed();
  return response.json().catch(() => { throw failed(); });
}

async function modelConfigRequest(timeoutMs) {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS;
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!address || !token) throw sidecarError(authCode);
  let url;
  try { url = new URL(address.includes('://') ? address : `http://${address}`); }
  catch { throw sidecarError(authCode); }
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.username || url.password || !url.port) throw sidecarError(authCode);
  try {
    const response = await fetch(`${url.origin}/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', 'x-codeium-csrf-token': token }, body: '{}',
    });
    if (!response.ok) throw sidecarError(unavailable);
    return await response.json();
  } catch (error) {
    if (SIDECAR_ERRORS.has(error.code)) throw error;
    throw sidecarError(unavailable);
  }
}

function publicConversation(found) {
  if (!UUID.test(found?.id ?? '')) return null;
  return { conversationId: found.id, projectId: found.metadata?.projectId,
    parentConversationId: found.metadata?.parentConversationId, rootConversationId: found.metadata?.rootConversationId,
    updatedAt: found.state?.updateTime, status: statuses[found.state?.runState],
    title: found.annotations?.title || found.state?.summary };
}

async function metadata(conversationId, timeoutMs) {
  const body = await conversationRequest('GetConversation', { conversationId }, timeoutMs);
  const found = body.conversation ?? body;
  if (found.id !== conversationId) throw sidecarError(found.id ? 'ANTIGRAVITY_TARGET_MISMATCH' : unavailable);
  return publicConversation(found);
}

async function list({ pageSize = 25, pageToken, includeArchived = false } = {}, timeoutMs) {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100 || typeof includeArchived !== 'boolean'
    || (pageToken !== undefined && (typeof pageToken !== 'string' || pageToken.length > 2048))) throw sidecarError(unavailable);
  const body = await conversationRequest('ListConversations', { pageSize, pageToken, includeArchived }, timeoutMs);
  if (!Array.isArray(body.conversations)) throw sidecarError(unavailable);
  return { conversations: body.conversations.map(publicConversation).filter(Boolean), nextPageToken: body.nextPageToken };
}

async function create({ prompt, title, model } = {}, timeoutMs) {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 30000
    || (title !== undefined && (typeof title !== 'string' || title.length > 200))
    || (model !== undefined && (typeof model !== 'string' || model.length > 128))) throw sidecarError(startError);
  const body = await conversationRequest('CreateConversation', { title, model, prompt: [{ text: prompt }] }, timeoutMs);
  const created = publicConversation(body.conversation);
  if (!created) throw sidecarError('ANTIGRAVITY_AGENTAPI_UNCERTAIN', true);
  return { ...created, source: 'conversation-service' };
}

async function enabled() {
  try {
    const path = join(homedir(), '.gemini', 'config', 'config.json');
    const settings = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
    return settings.sidecars?.['agent-bridge']?.enabled === true;
  } catch { return false; }
}

async function send({ conversationId, projectId, prompt }, deadline) {
  if (typeof prompt !== 'string' || !prompt.startsWith('[agent-bridge v1 | ') || prompt.includes('\0')
    || prompt.length + (prompt.match(/["\\]/g)?.length ?? 0) > 29000) throw sidecarError(startError);
  const target = await metadata(conversationId, Math.min(6000, deadline - Date.now()));
  if (projectId && projectId !== target.projectId) throw sidecarError('ANTIGRAVITY_TARGET_MISMATCH');
  // Call the native executable behind Antigravity's `agentapi` Windows wrapper.
  // execFile keeps quotes/metacharacters in the prompt out of a command shell.
  const executable = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const timeout = Math.min(15000, deadline - Date.now());
  if (!executable || !isAbsolute(executable) || timeout < 1) throw sidecarError(startError);
  try {
    await execFileAsync(executable, ['agentapi', 'send-message', conversationId, prompt],
      { windowsHide: true, encoding: 'utf8', timeout, maxBuffer: 1024 * 1024 });
  } catch (error) {
    if (['ENOENT', 'EACCES', 'EPERM', 'E2BIG', 'EINVAL'].includes(error.code)) throw sidecarError(startError);
    throw sidecarError('ANTIGRAVITY_AGENTAPI_UNCERTAIN', true);
  }
  return { conversationId, status: 'accepted' };
}

function reply(response, status, result) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(result));
}

const server = createServer({ requestTimeout: 22000 }, async (request, response) => {
  const supplied = Buffer.from(request.headers.authorization ?? '');
  if (request.method !== 'POST' || request.url !== '/bridge' || request.headers.host !== `127.0.0.1:${server.address().port}`
    || supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) {
    reply(response, 401, { ok: false });
    return;
  }
  let operation;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > SIDECAR_MAX_REQUEST) throw new Error('Request too large');
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const { payload, budgetMs } = body;
    operation = body.operation;
    if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > 60000) throw new Error('Invalid budget');
    const deadline = Date.now() + budgetMs;
    if (!await enabled()) throw sidecarError('ANTIGRAVITY_ENDPOINT_UNAVAILABLE');
    let value;
    if (operation === 'ping') {
      if (!process.env.ANTIGRAVITY_LS_ADDRESS || !process.env.ANTIGRAVITY_CSRF_TOKEN) throw sidecarError(authCode);
      value = { pid: process.pid, transport: 'antigravity-sidecar' };
    } else if (operation === 'list') {
      value = await list(payload, Math.min(18000, budgetMs));
    } else if (operation === 'create') {
      value = await create(payload, Math.min(18000, budgetMs));
    } else if (operation === 'models') {
      const body = await modelConfigRequest(Math.min(10000, budgetMs));
      value = { models: (body.clientModelConfigs ?? []).map(item => ({
        id: item?.modelOrAlias?.model, label: item?.label,
      })).filter(item => typeof item.id === 'string' && item.id && typeof item.label === 'string' && item.label) };
    } else {
      if (!UUID.test(payload?.conversationId ?? '')
        || (payload.projectId && payload.projectId !== 'outside-of-project' && !UUID.test(payload.projectId))) {
        throw sidecarError('ANTIGRAVITY_TARGET_MISMATCH');
      }
      if (operation === 'metadata') value = await metadata(payload.conversationId, Math.min(6000, budgetMs));
      else if (operation === 'send') value = await send(payload, deadline);
      else throw new Error('Invalid operation');
    }
    reply(response, 200, { ok: true, value });
  } catch (error) {
    const code = SIDECAR_ERRORS.has(error.code) ? error.code
      : operation === 'send' || operation === 'create' ? 'ANTIGRAVITY_AGENTAPI_UNCERTAIN' : 'ANTIGRAVITY_ENDPOINT_UNAVAILABLE';
    reply(response, 409, { ok: false, code });
  }
});

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const temp = `${endpointFile}.${process.pid}.tmp`;
await writeFile(temp, JSON.stringify({ version: SIDECAR_VERSION, port: server.address().port, key }), { flag: 'wx', mode: 0o600 });
await rename(temp, endpointFile);
