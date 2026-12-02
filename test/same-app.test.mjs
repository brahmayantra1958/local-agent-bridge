import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridge, makeEnvelope } from '../src/index.mjs';
import { selectChat } from '../src/chats.mjs';

// Two chats of the same app talk through that app's own path; only a chat sending
// to itself is refused, and claim/receive/reply are separated by chat id.
const chats = {
  codex: [{ app: 'codex', threadId: '01a1ae22-58d5-7123-a78c-e7381ae108b1', title: 'Codex A', updatedAt: '2026-11-16T03:00:00Z' },
    { app: 'codex', threadId: '01a1e119-f3d8-7d00-8cb4-a10ba603ba08', title: 'Codex B', updatedAt: '2026-11-16T02:00:00Z' }],
  claude: [{ app: 'claude', sessionId: '0ad2928b-9995-4af2-b2f0-e2c6c66180c5', hostSessionId: 'local_0ad2928b-9995-4af2-b2f0-e2c6c66180c5', title: 'Claude A', updatedAt: '2026-11-16T03:00:00Z' },
    { app: 'claude', sessionId: 'cf5694c2-788c-4a35-9384-caa3e9aef66a', hostSessionId: 'local_fd10be8a-04ba-4774-a4e7-1601accd771a', title: 'Claude B', updatedAt: '2026-11-16T02:00:00Z' }],
  gemini: [{ app: 'gemini', conversationId: '2c86e354-39cb-440e-a8a6-cdd1bb54a46e', title: 'Gemini A', updatedAt: '2026-11-16T03:00:00Z' },
    { app: 'gemini', conversationId: '1b0fe5b5-8936-4cc5-ac32-ea120580865f', title: 'Gemini B', updatedAt: '2026-11-16T02:00:00Z' }],
};
const identity = (app, chat) => app === 'codex' ? { threadId: chat.threadId, hostId: 'local' }
  : app === 'claude' ? { sessionId: chat.sessionId, hostSessionId: chat.hostSessionId } : { conversationId: chat.conversationId };
const ref = (app, chat) => app === 'codex' ? chat.threadId : app === 'claude' ? chat.hostSessionId : chat.conversationId;

function directory(running) {
  return { list: async app => chats[app], permissionClass: async () => 'bypass',
    detect: async () => ({ detected: true, app: running.app, session: running.session, permissionClass: 'bypass', source: 'test' }) };
}

async function workspace(t, running, config) {
  const root = await mkdtemp(join(tmpdir(), 'agent-bridge-same-app-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.bridge'), { recursive: true });
  if (config) await writeFile(join(root, '.bridge', 'config.json'), JSON.stringify(config));
  const calls = [];
  const transport = app => async (target, prompt, settings, message) => {
    calls.push({ app, target: { ...target }, prompt, settings, message });
    return { state: app === 'claude' ? 'transport-written' : 'native-accepted', transport: 'fixture' };
  };
  const make = state => createBridge({ root, adapters: { codex: transport('codex'), claude: transport('claude'), gemini: transport('gemini') },
    inspectors: {}, chatDirectory: directory(state) });
  return { root, calls, as: (app, chat) => make({ app, session: identity(app, chat) }), bridge: make(running) };
}

for (const app of ['codex', 'claude', 'gemini']) {
  test(`${app} → another ${app} chat: the app's own path, claim and reply by chat id`, async t => {
    const [a, b] = chats[app];
    const w = await workspace(t, { app, session: identity(app, a) });
    const sent = await w.bridge.send({ to: `${app}:${b.title}`, kind: 'task', body: 'same-app task' });
    assert.deepEqual([sent.message.from, sent.message.to], [app, app]);
    assert.deepEqual(sent.message.senderSession, identity(app, a));
    assert.deepEqual(sent.message.recipientSession, identity(app, b));
    const delivered = w.calls.at(-1);
    assert.equal(delivered.app, app, 'the recipient app transport carries it');
    assert.equal(ref(app, delivered.target), ref(app, b));
    assert.deepEqual(delivered.settings.senderChat && ref(app, delivered.settings.senderChat), ref(app, a), 'the sending chat travels separately');
    if (app === 'codex') assert.equal(delivered.settings.codexCallerThreadId, a.threadId, 'Codex calls as the sending thread');
    assert.match(delivered.prompt, new RegExp(`\\nChats: ${app} ${ref(app, a)} → ${app} ${ref(app, b)}\\n`));
    assert.match(delivered.prompt, new RegExp(` claim --root .* --agent ${app} --id ${sent.message.id} --chat '${app}:${ref(app, b)}'\\n`));
    // Inbox, claim and receipt are separated by chat id within the app.
    assert.deepEqual((await w.bridge.inbox(app, { session: identity(app, b) })).map(row => row.id), [sent.message.id]);
    assert.deepEqual(await w.bridge.inbox(app, { session: identity(app, a) }), []);
    await assert.rejects(w.bridge.claim(app, sent.message.id), /--chat/);
    await assert.rejects(w.bridge.claim(`${app}:${ref(app, a)}`, sent.message.id), /does not match/);
    await assert.rejects(w.bridge.receive(app, sent.message.id), /--chat/);
    assert.equal((await w.bridge.claim(`${app}:${ref(app, b)}`, sent.message.id)).claimed, true);
    // The sending chat cannot answer its own task; the recipient chat can.
    await assert.rejects(w.as(app, a).reply(app, sent.message.id, { body: 'self answer' }), /Only the recipient chat may reply/);
    const answer = await w.as(app, b).reply(app, sent.message.id, { body: 'done' });
    assert.deepEqual([answer.message.from, answer.message.to], [app, app]);
    assert.deepEqual(answer.message.senderSession, identity(app, b));
    assert.deepEqual(answer.message.recipientSession, identity(app, a));
    assert.equal(ref(app, w.calls.at(-1).target), ref(app, a), 'the reply goes back to the sending chat');
    if (app === 'codex') assert.equal(w.calls.at(-1).settings.codexCallerThreadId, b.threadId);
  });
}

test('a chat never sends to itself; within one app both chats must be named', async t => {
  const [a, b] = chats.codex;
  const w = await workspace(t, { app: 'codex', session: identity('codex', a) });
  await assert.rejects(w.bridge.send({ to: 'codex:' + a.threadId, body: 'to myself' }), /cannot send to itself/);
  assert.throws(() => makeEnvelope({ from: 'claude', to: 'claude', body: 'x', senderSession: { sessionId: chats.claude[0].sessionId } }), /both chats named/);
  assert.throws(() => makeEnvelope({ from: 'claude', to: 'claude', body: 'x', senderSession: { hostSessionId: chats.claude[1].hostSessionId },
    recipientSession: { sessionId: chats.claude[1].sessionId, hostSessionId: chats.claude[1].hostSessionId } }), /cannot send to itself/);
  assert.equal(w.calls.length, 0);
  // A bare app or a title that also matches the sender picks another chat of that app.
  const bare = await w.bridge.send({ to: 'codex', body: 'any other codex chat' });
  assert.equal(bare.message.recipientSession.threadId, b.threadId);
  const titled = await w.bridge.send({ to: 'codex:Codex', body: 'title matching both' });
  assert.equal(titled.message.recipientSession.threadId, b.threadId);
  assert.equal(selectChat('codex', undefined, chats.codex, { exclude: identity('codex', a) }).chat.threadId, b.threadId);
});

test('the registered default is used for the same app unless it is the sending chat', async t => {
  const [a, b] = chats.gemini;
  const registered = { version: 1, agents: { gemini: { conversationId: a.conversationId } } };
  const fromOther = await workspace(t, { app: 'gemini', session: identity('gemini', b) }, registered);
  assert.equal((await fromOther.bridge.send({ to: 'gemini', body: 'to the default' })).message.recipientSession.conversationId, a.conversationId);
  const fromDefault = await workspace(t, { app: 'gemini', session: identity('gemini', a) }, registered);
  assert.equal((await fromDefault.bridge.send({ to: 'gemini', body: 'default is me' })).message.recipientSession.conversationId, b.conversationId);
});
