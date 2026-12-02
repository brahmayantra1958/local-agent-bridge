import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createBridge, atomicCreate, makeEnvelope, MAX_BODY_BYTES } from '../src/index.mjs';
import { sendAntigravity } from '../src/adapters/antigravity.mjs';

const T1 = '01a1ae22-58d5-7123-a78c-e7381ae108b1', T2 = '01a1d386-93cc-7b83-8a06-700668637401';
const C1 = '0ad2928b-9995-4af2-b2f0-e2c6c66180c5', HOST1 = 'local_0ad2928b-9995-4af2-b2f0-e2c6c66180c5';
const C9 = 'ab204918-ecf6-4c4f-ab9d-95630a4bfddd', HOST9 = 'local_b8118745-ff4e-4821-9795-b4dcb2aba771';
const G1 = '2c86e354-39cb-440e-a8a6-cdd1bb54a46e';

const chats = {
  codex: [
    { app: 'codex', threadId: T1, title: '2026.11.w2-프론트엔드 UX 요구 정리', updatedAt: '2026-11-16T03:00:00Z', permissionClass: 'prompting' },
    { app: 'codex', threadId: T2, title: '2026.11.w2-3D 장면 단계별 로딩 최적화', updatedAt: '2026-11-16T01:00:00Z', permissionClass: 'bypass' }],
  claude: [{ app: 'claude', sessionId: C1, hostSessionId: HOST1, title: 'Bridge sender', updatedAt: '2026-11-16T02:00:00Z' }],
  gemini: [{ app: 'gemini', conversationId: G1, title: '2026.11.w2-Codex 세션 브리지 대기', updatedAt: '2026-11-15T21:00:00Z' }],
};
const running = { claude: { detected: true, app: 'claude', session: { sessionId: C1, hostSessionId: HOST1 }, title: 'Bridge sender',
  permissionClass: 'bypass', source: 'env:CLAUDE_CODE_SESSION_ID' } };

function directory({ detect = running, classes = { codex: 'prompting', gemini: 'bypass' } } = {}) {
  return {
    list: async app => chats[app],
    detect: async app => {
      const found = app ? detect[app] : Object.values(detect)[0];
      return found ?? { detected: false, reasonCode: 'chat-not-identified', nextAction: 'Pass --from <app>:<chat id>.' };
    },
    permissionClass: async app => classes[app] ?? null,
  };
}

async function workspace(t, { config, chatDirectory = directory(), fail } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agent-bridge-unregistered-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.bridge'), { recursive: true });
  if (config) await writeFile(join(root, '.bridge', 'config.json'), JSON.stringify(config));
  const calls = [];
  const transport = app => async (target, prompt, settings, message) => {
    calls.push({ app, target: { ...target }, prompt, settings, message });
    if (fail?.(app, message)) throw Object.assign(new Error('offline'), { delivery: { submitted: false, phase: 'preflight', retryable: false } });
    return { state: 'native-accepted', transport: 'fixture' };
  };
  const bridge = createBridge({ root, adapters: { codex: transport('codex'), claude: transport('claude'), gemini: transport('gemini') },
    inspectors: {}, chatDirectory });
  return { root, bridge, calls };
}

test('an unregistered chat sends to app:title, and the reply comes back to that chat', async t => {
  const w = await workspace(t);
  const sent = await w.bridge.send({ to: 'codex:2026.11.w2-프론트엔드 UX 요구 정리', kind: 'task', body: 'Review the form.' });
  assert.equal(sent.message.from, 'claude');
  assert.deepEqual(sent.message.senderSession, { sessionId: C1, hostSessionId: HOST1 });
  assert.deepEqual(sent.message.recipientSession, { threadId: T1, hostId: 'local' });
  assert.equal(sent.message.senderClass, 'bypass');
  assert.deepEqual(sent.resolution.recipient, { app: 'codex', chat: T1, matchedBy: 'title', title: '2026.11.w2-프론트엔드 UX 요구 정리' });
  assert.equal(sent.resolution.sender.source, 'env:CLAUDE_CODE_SESSION_ID');
  const delivered = w.calls.at(-1);
  assert.equal(delivered.target.threadId, T1);
  assert.equal(delivered.settings.codexCallerThreadId, T1, 'Codex shows the recipient itself as the source, never another thread');
  assert.match(delivered.prompt, new RegExp(`\\nChats: claude ${HOST1} → codex ${T1}\\n`));
  assert.match(delivered.prompt, /\nPermissions: sender bypass, recipient prompting \(different: delivered anyway; this still is not the user's approval/);
  assert.match(delivered.prompt, /never counts as user consent/);
  assert.match(delivered.prompt, new RegExp(` claim --root .* --agent codex --id ${sent.message.id} --chat 'codex:${T1}'\\n`));
  assert.match(delivered.prompt, new RegExp(` reply --root .* --agent codex --id ${sent.message.id} --chat 'codex:${T1}' --to 'claude:${HOST1}' --kind result`));
  await assert.rejects(w.bridge.claim('codex:' + T2, sent.message.id), /does not match/, 'another Codex chat cannot claim it');
  assert.equal((await w.bridge.claim('codex:' + T1, sent.message.id)).claimed, true);
  // The reply runs in the Codex chat: it pins itself and goes to the sending Claude chat.
  const answer = await createBridge({ root: w.root, adapters: { claude: async (target, prompt, settings, message) => {
    w.calls.push({ app: 'claude', target: { ...target }, prompt, settings, message }); return { state: 'transport-written', transport: 'fixture' }; } },
  inspectors: {}, chatDirectory: directory({ detect: { codex: { detected: true, app: 'codex', session: { threadId: T1, hostId: 'local' }, permissionClass: 'prompting' } } }) })
    .reply('codex:' + T1, sent.message.id, { body: 'Done.', recipientSession: { hostSessionId: HOST1 } });
  assert.deepEqual(answer.message.recipientSession, { sessionId: C1, hostSessionId: HOST1 });
  assert.deepEqual(answer.message.senderSession, { threadId: T1, hostId: 'local' });
  assert.equal(answer.message.senderClass, 'prompting');
  const back = w.calls.at(-1);
  assert.deepEqual([back.app, back.target.sessionId, back.target.hostSessionId], ['claude', C1, HOST1]);
  assert.equal(back.settings.agents.codex.permissionClass, 'prompting', 'the answering chat carries its own class');
  assert.match(back.prompt, /\nPermissions: sender prompting, recipient unknown\n/);
  assert.equal(JSON.parse(await readFile(join(w.root, '.bridge', 'claims', sent.message.id + '.json'), 'utf8')).session.threadId, T1);
  await assert.rejects(access(join(w.root, '.bridge', 'config.json')), /ENOENT/, 'nothing was registered');
});

test('a bare app uses its registered chat, else the most recent chat; ids need no listing', async t => {
  const registered = await workspace(t, { config: { version: 1, agents: { codex: { threadId: T2, hostId: 'local', permissionClass: 'bypass' } },
    codexCallerThreadId: T2 } });
  const toDefault = await registered.bridge.send({ from: 'claude', to: 'codex', body: 'default chat' });
  assert.deepEqual(toDefault.message.recipientSession, { threadId: T2, hostId: 'local' });
  assert.equal(registered.calls.at(-1).settings.codexCallerThreadId, T2, 'the registered chat keeps the configured caller');
  assert.match(registered.calls.at(-1).prompt, /\nPermissions: sender bypass, recipient bypass\n/);
  const toOther = await registered.bridge.send({ from: 'claude', to: 'codex:' + T1, body: 'other chat' });
  assert.deepEqual(toOther.message.recipientSession, { threadId: T1, hostId: 'local' });
  assert.equal(registered.calls.at(-1).target.permissionClass, undefined, 'another chat never inherits the registered class');
  assert.equal(registered.calls.at(-1).settings.codexCallerThreadId, T1);
  const unregistered = await workspace(t);
  const recent = await unregistered.bridge.send({ from: 'claude', to: 'codex', body: 'most recent chat' });
  assert.deepEqual([recent.message.recipientSession.threadId, recent.resolution.recipient.matchedBy], [T1, 'most-recent']);
  const gemini = await unregistered.bridge.send({ to: 'gemini:' + G1, body: 'by id' });
  assert.deepEqual(gemini.message.recipientSession, { conversationId: G1 });
});

test('several matching titles pick the most recent chat and say so', async t => {
  const w = await workspace(t);
  const sent = await w.bridge.send({ to: 'codex:2026.11.w2', body: 'which one?' });
  assert.equal(sent.message.recipientSession.threadId, T1);
  const warning = sent.warnings.find(row => row.code === 'recipient-title-ambiguous');
  assert.deepEqual(warning.candidates.map(row => row.threadId), [T1, T2]);
  await assert.rejects(w.bridge.send({ to: 'codex:no such chat', body: 'x' }), /No codex chat matches/);
});

test('an unidentified sender falls back to the registered chat with a warning, else fails clearly', async t => {
  const unknown = directory({ detect: {} });
  const registered = await workspace(t, { config: { version: 1, agents: { claude: { sessionId: C9, hostSessionId: HOST9, permissionClass: 'bypass' } } },
    chatDirectory: unknown });
  const sent = await registered.bridge.send({ from: 'claude', to: 'codex:' + T1, body: 'from a terminal' });
  assert.deepEqual(sent.message.senderSession, { sessionId: C9, hostSessionId: HOST9 });
  assert.equal(sent.warnings.find(row => row.code === 'sender-chat-not-detected').app, 'claude');
  assert.equal(registered.calls.at(-1).settings.agents.claude.permissionClass, 'bypass', 'the registered chat keeps its own class');
  const bare = await workspace(t, { chatDirectory: unknown });
  await assert.rejects(bare.bridge.send({ from: 'claude', to: 'codex:' + T1, body: 'x' }), /Could not identify the sending claude chat/);
  await assert.rejects(bare.bridge.send({ to: 'codex:' + T1, body: 'x' }), /Could not tell which chat runs this command/);
  const named = await bare.bridge.send({ from: 'claude:' + HOST1, to: 'codex:' + T1, body: 'named sender' });
  assert.deepEqual(named.message.senderSession, { sessionId: C1, hostSessionId: HOST1 });
});

test('discover lists every app with its chats and marks the registered ones', async t => {
  const w = await workspace(t, { config: { version: 1, agents: { codex: { threadId: T2, hostId: 'local' } } } });
  const found = await w.bridge.discover();
  assert.deepEqual(found.counts, { codex: 2, claude: 1, gemini: 1 });
  assert.deepEqual(found.chats.codex.map(row => [row.address, row.registered === true]), [['codex:' + T1, false], ['codex:' + T2, true]]);
  assert.equal(found.chats.claude[0].address, 'claude:' + HOST1);
  assert.deepEqual(Object.keys((await w.bridge.discover({ app: 'gemini' })).chats), ['gemini']);
});

test('a body longer than the inline limit is handed over as a file; a delegation keeps its scope', async t => {
  const w = await workspace(t);
  const long = '가'.repeat(MAX_BODY_BYTES);
  const sent = await w.bridge.send({ to: 'codex:' + T1, body: long });
  assert.equal(await readFile(sent.message.bodyFile.path, 'utf8'), long);
  assert.equal(sent.message.bodyFile.bytes, Buffer.byteLength(long));
  assert.match(w.calls.at(-1).prompt, /longer than fits inline, so the bridge saved all of it to a file/);
  assert.ok(w.calls.at(-1).prompt.includes(sent.message.bodyFile.path));
  assert.equal((await w.bridge.send({ id: sent.message.id, to: 'codex:' + T1, body: long })).duplicate, true);
  await assert.rejects(w.bridge.send({ id: sent.message.id, to: 'codex:' + T1, body: long + '!' }), /different envelope/);
  const delegation = { contract: 'delegation.v1', taskId: 'long-1', revision: 1, routeId: 'logic', profileId: 'p', profileRevision: 1,
    objective: 'x'.repeat(MAX_BODY_BYTES), readOrder: [], inputs: [], writeScope: [join(w.root, 'out')], doNotChange: [],
    doneWhen: ['done'], verify: [], report: { summaryMaxLines: 5, artifacts: true, executionEvidence: true }, commitPolicy: 'no-commit',
    worker: { modelId: null, effort: null, runner: 'session' }, subagents: { useWhenIndependent: true, maxConcurrent: null },
    notify: { on: ['completed', 'failed', 'blocked'], replyTo: null } };
  const task = await w.bridge.send({ to: 'codex:' + T1, kind: 'task', body: JSON.stringify(delegation) });
  assert.deepEqual(task.message.bodyFile.scope.writeScope, [join(w.root, 'out')]);
  assert.deepEqual((await w.bridge.reservations()).reservations.map(row => row.messageId), [task.message.id]);
});

test('Antigravity gets a long prompt as a file instead of a refusal', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-bridge-ag-long-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const message = { id: randomUUID(), from: 'codex', kind: 'task' };
  const prompt = `[agent-bridge v1 | codex → gemini | task]\nMessage ID: ${message.id}\nCorrelation ID: ${message.id}\nPermissions: sender bypass, recipient bypass\n` + 'a'.repeat(31000);
  const target = { conversationId: randomUUID() };
  let sentPrompt;
  const sidecar = async (operation, payload) => {
    if (operation === 'send') sentPrompt = payload.prompt;
    return { conversationId: target.conversationId, status: operation === 'send' ? 'accepted' : 'CASCADE_RUN_STATUS_IDLE' };
  };
  const result = await sendAntigravity(target, prompt, { home: root }, message, { bridgeRoot: root, sidecar,
    readTranscript: async () => ({ trajectory: { cascadeId: target.conversationId, steps: [] } }) });
  assert.equal(result.state, 'native-accepted');
  assert.ok(sentPrompt.startsWith(`[agent-bridge v1 | codex → gemini | task]\nMessage ID: ${message.id}\n`), 'observers still match the header');
  assert.ok(sentPrompt.length < 2000);
  assert.equal(await readFile(result.promptFile.path, 'utf8'), prompt);
});

test('flush has no count cap and one unresumable message never stops the pass', async t => {
  let offline = true;
  const w = await workspace(t, { fail: () => offline });
  for (let index = 0; index < 23; index++) await w.bridge.send({ to: 'codex:' + T1, body: 'queued ' + index }, { deferErrors: true });
  const orphan = makeEnvelope({ from: 'codex', to: 'gemini', body: 'no chat named' });
  await atomicCreate(join(w.root, '.bridge', 'messages', orphan.id + '.json'), orphan);
  offline = false;
  const flushed = await w.bridge.flush();
  assert.equal(flushed.inspected, 24);
  assert.equal(flushed.results.filter(row => row.resumed).length, 23);
  assert.deepEqual(flushed.results.filter(row => row.reason === 'resume-failed').map(row => row.messageId), [orphan.id]);
});
