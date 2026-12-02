import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { callAntigravitySidecar, sidecarEndpointPath } from '../src/antigravity-sidecar.mjs';

test('node test workers cannot use the real Sidecar endpoint implicitly', async () => {
  await assert.rejects(callAntigravitySidecar('ping'), { code: 'ANTIGRAVITY_ENDPOINT_UNAVAILABLE' });
});

test('the worker checks the pinned project, forwards agentapi argv, and honors the Sidecar switch', async t => {
  const home = await mkdtemp(join(tmpdir(), 'antigravity-sidecar-'));
  const config = join(home, '.gemini', 'config', 'config.json');
  const endpointFile = sidecarEndpointPath(home);
  const calls = join(home, 'native-argv.json');
  const conversationId = '1852506e-17f6-4b9e-a47c-4ef0f27e8b54';
  const projectId = 'd35eca2b-99ca-40b6-a9a1-287047e9edb5';
  const conversation = { id: conversationId, metadata: { projectId }, state: { runState: 'RUN_STATE_IDLE' } };
  const token = 'test-token';
  let createCalls = 0;
  let child;
  const api = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(request.headers['x-antigravity-csrf-token'] ?? request.headers['x-codeium-csrf-token'], token);
    if (request.url.includes('ConversationService')) assert.equal(request.headers['connect-protocol-version'], '1');
    if (request.url.endsWith('/ListConversations')) response.end(JSON.stringify({ conversations: [conversation] }));
    else if (request.url.endsWith('/GetCascadeModelConfigData')) response.end(JSON.stringify({ clientModelConfigs: [
      { label: 'Gemini 4 Argon (High)', modelOrAlias: { model: 'model-argon' } },
      { label: 'Gemini 4 Flash', modelOrAlias: { model: 'model-flash' } },
    ] }));
    else if (request.url.endsWith('/CreateConversation')) {
      createCalls++;
      if (body.model === 'invalid-model') { response.statusCode = 400; response.end('{}'); return; }
      assert.deepEqual(body, { title: 'Fixture', model: 'flash', prompt: [{ text: 'Create fixture' }] });
      response.end(JSON.stringify({ conversation }));
    } else {
      assert.match(request.url, /ConversationService\/GetConversation$/);
      assert.deepEqual(body, { conversationId });
      response.end(JSON.stringify({ conversation }));
    }
  });
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'exit');
      child.kill();
      await closed;
    }
    api.close();
    await rm(home, { recursive: true, force: true });
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  await mkdir(dirname(endpointFile), { recursive: true });
  const enabled = value => writeFile(config, JSON.stringify({ sidecars: { 'agent-bridge': { enabled: value } } }));
  await enabled(true);
  // A stub for the executable's agentapi subcommand. Arguments must arrive intact.
  await writeFile(join(home, 'agentapi'), "require('node:fs').writeFileSync('native-argv.json', JSON.stringify(process.argv.slice(2)));\n");
  const worker = fileURLToPath(new URL('../bin/antigravity-sidecar-worker.mjs', import.meta.url));
  child = spawn(process.execPath, [worker], { cwd: home, stdio: 'ignore', env: { ...process.env, HOME: home, USERPROFILE: home,
    ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${api.address().port}`, ANTIGRAVITY_CSRF_TOKEN: token, ANTIGRAVITY_AGENTAPI_EXE: process.execPath } });
  const call = (operation, payload) => callAntigravitySidecar(operation, payload, { home, timeoutMs: 3500 });
  const deadline = Date.now() + 5000;
  let ping;
  while (!ping && child.exitCode === null && Date.now() < deadline) {
    ping = await call('ping').catch(() => null);
    if (!ping) await wait(40);
  }
  assert.equal(ping?.transport, 'antigravity-sidecar');
  const { port } = JSON.parse(await readFile(endpointFile, 'utf8'));
  assert.equal((await fetch(`http://127.0.0.1:${port}/bridge`, { method: 'POST' })).status, 401);
  assert.deepEqual(await call('metadata', { conversationId }), { conversationId, projectId, status: 'CASCADE_RUN_STATUS_IDLE' });
  const prompt = '[agent-bridge v1 | codex → gemini | ping]\nA literal "quote", &, and $(text).';
  await assert.rejects(call('send', { conversationId, projectId: conversationId, prompt }), {
    code: 'ANTIGRAVITY_TARGET_MISMATCH', delivery: { submitted: false, phase: 'preflight', retryable: false },
  });
  await assert.rejects(readFile(calls), { code: 'ENOENT' });
  assert.deepEqual(await call('send', { conversationId, projectId, prompt }), { conversationId, status: 'accepted' });
  assert.deepEqual(JSON.parse(await readFile(calls, 'utf8')), ['send-message', conversationId, prompt]);
  conversation.metadata.projectId = 'outside-of-project';
  assert.deepEqual(await call('send', { conversationId, projectId: 'outside-of-project', prompt }), { conversationId, status: 'accepted' });
  assert.deepEqual(JSON.parse(await readFile(calls, 'utf8')), ['send-message', conversationId, prompt]);
  assert.equal((await call('list', { pageSize: 4 })).conversations[0].conversationId, conversationId);
  assert.deepEqual(await call('models'), { models: [
    { id: 'model-argon', label: 'Gemini 4 Argon (High)' }, { id: 'model-flash', label: 'Gemini 4 Flash' },
  ] });
  await assert.rejects(call('create', { prompt: 'No conversation is made', title: 'Invalid model probe', model: 'invalid-model' }),
    { code: 'ANTIGRAVITY_MODEL_UNAVAILABLE', delivery: { submitted: false, phase: 'preflight', retryable: false } });
  assert.equal(createCalls, 1, 'the API receives the rejected model request before any conversation is created');
  assert.equal((await call('create', { prompt: 'Create fixture', title: 'Fixture', model: 'flash' })).source, 'conversation-service');
  await enabled(false);
  await assert.rejects(call('ping'), { code: 'ANTIGRAVITY_ENDPOINT_UNAVAILABLE' });
});
