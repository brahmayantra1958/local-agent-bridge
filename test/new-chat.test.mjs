import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridge } from '../src/index.mjs';
import { weekLabel, chatTitle, createCodexThread, createAntigravityConversation, openClaudeSession } from '../src/new-chat.mjs';

const CODEX_CALLER = '01a1ae22-58d5-7123-a78c-e7381ae108b1', REGISTERED = '01a1d386-93cc-7b83-8a06-700668637401';
const NEW_THREAD = '01a1f000-1111-7222-8333-944455556666', NEW_CONVERSATION = '7d2c1b0a-0f1e-4d2c-8b3a-495867788990';
const SENDER = { sessionId: '0ad2928b-9995-4af2-b2f0-e2c6c66180c5', hostSessionId: 'local_0ad2928b-9995-4af2-b2f0-e2c6c66180c5' };
const GEMINI_SENDER = '2c86e354-39cb-440e-a8a6-cdd1bb54a46e', NEW_CLAUDE = { sessionId: 'f1e2d3c4-b5a6-4978-8899-aabbccddeeff', hostSessionId: 'local_aabbccdd-1122-4334-8556-778899aabbcc' };

test('chat titles follow YYYY.MM.w#: Monday weeks belong to the month of their Thursday (Asia/Seoul)', () => {
  assert.equal(weekLabel(new Date('2026-11-15T22:30:00Z')), '2026.11.w3', 'Monday 07:30 in Seoul, still Sunday in UTC');
  assert.equal(weekLabel(new Date('2026-11-01T03:00:00Z')), '2026.10.w5', 'a Sunday whose Thursday is in October');
  assert.equal(weekLabel(new Date('2027-01-01T03:00:00Z')), '2026.12.w5', 'New Year Friday belongs to the December week');
  assert.equal(weekLabel(new Date('2026-12-03T03:00:00Z')), '2026.12.w1');
  const now = new Date('2026-11-16T00:00:00Z');
  assert.equal(chatTitle('브리지 새 채팅 시험', { now }), '2026.11.w3-브리지 새 채팅 시험');
  assert.equal(chatTitle('2026.11.w2-이미 날짜가 있음', { now }), '2026.11.w2-이미 날짜가 있음');
  assert.equal(chatTitle(undefined, { body: '# 첫 줄 제목\n본문', now }), '2026.11.w3-첫 줄 제목');
});

test('Codex: create_thread with prompt, target, title, model and effort on behalf of the caller thread', async () => {
  const calls = [];
  const call = async (name, args, options) => {
    calls.push({ name, args, options });
    if (name === 'list_projects') return { projects: [{ projectId: 'proj-1', name: 'bridge', rootPaths: ['C:\\work\\bridge'] }] };
    return { threadId: NEW_THREAD, hostId: 'local' };
  };
  assert.deepEqual(await createCodexThread({ prompt: 'P', title: 'T', model: 'gpt-6-luna', effort: 'low', callerThreadId: CODEX_CALLER, call }),
    { threadId: NEW_THREAD, hostId: 'local' });
  assert.deepEqual(calls[0], { name: 'create_thread', args: { prompt: 'P', target: { type: 'projectless' }, title: 'T', model: 'gpt-6-luna', thinking: 'low' },
    options: { callerThreadId: CODEX_CALLER, responseTimeoutMs: 120000 } });
  await createCodexThread({ prompt: 'P', folder: 'C:/work/bridge/', callerThreadId: CODEX_CALLER, call });
  assert.deepEqual(calls.at(-1).args.target, { type: 'project', projectId: 'proj-1', environment: { type: 'local' } });
  await assert.rejects(createCodexThread({ prompt: 'P', effort: 'extreme', callerThreadId: CODEX_CALLER, call }), /effort must be one of/);
  await assert.rejects(createCodexThread({ prompt: 'P', callerThreadId: CODEX_CALLER, call: async () => ({ clientThreadId: 'c-1' }) }), /still preparing/);
});

test('Antigravity: agentapi new-conversation with model and title; id from the output or the conversation list', async () => {
  const connection = { exe: 'C:\\Antigravity\\language_server.exe', address: 'http://127.0.0.1:1', csrfToken: 'x' };
  let args, listed = 0;
  const printed = await createAntigravityConversation({ prompt: 'PROMPT', title: 'T', model: 'flash', connection, waitMs: 0,
    rpc: async () => ({ trajectorySummaries: {} }), run: async (exe, values) => { args = values; return { stdout: 'Created conversation ' + NEW_CONVERSATION + '\n' }; } });
  assert.deepEqual(args, ['agentapi', 'new-conversation', '--model=flash', '--title=T', 'PROMPT']);
  assert.equal(printed.conversationId, NEW_CONVERSATION);
  const listedId = await createAntigravityConversation({ prompt: 'PROMPT', connection, run: async () => ({ stdout: 'ok' }),
    rpc: async () => ({ trajectorySummaries: listed++ ? { [GEMINI_SENDER]: {}, [NEW_CONVERSATION]: {} } : { [GEMINI_SENDER]: {} } }) });
  assert.deepEqual(listedId, { conversationId: NEW_CONVERSATION, source: 'conversation-list' });
  // 2026-11-16 live run: the output echoed the prompt, whose bridge message ID is not the conversation.
  const messageId = '72d772b5-eaff-4257-9876-465c0c492b42';
  let calls = 0;
  const echoed = await createAntigravityConversation({ prompt: 'Message ID: ' + messageId, connection,
    run: async () => ({ stdout: 'Started: Message ID: ' + messageId + '\n' }),
    rpc: async () => ({ trajectorySummaries: calls++ ? { [GEMINI_SENDER]: {}, [NEW_CONVERSATION]: {} } : { [GEMINI_SENDER]: {} } }) });
  assert.deepEqual(echoed, { conversationId: NEW_CONVERSATION, source: 'conversation-list' });
});

test('Antigravity Sidecar reports model choices when a requested model is rejected', async () => {
  await assert.rejects(createAntigravityConversation({ prompt: 'FIRST TASK', title: 'T', model: 'neon',
    sidecar: async operation => {
      if (operation === 'create') throw Object.assign(new Error('unsupported model'), { code: 'ANTIGRAVITY_MODEL_UNAVAILABLE' });
      assert.equal(operation, 'models');
      return { models: [{ id: 'model-a', label: 'Gemini 4 Argon (High)' }, { id: 'model-b', label: 'Gemini 4 Flash' }] };
    } }), /Antigravity model "neon" is unavailable\. Available models: Gemini 4 Argon \(High\), Gemini 4 Flash/);
});

test('Claude: the new-session link carries folder and prompt; long prompts are refused', async () => {
  let opened;
  const result = await openClaudeSession({ prompt: '첫 작업', folder: 'C:\\work dir', open: async url => { opened = url; } });
  assert.equal(opened, 'claude://code/new?folder=' + encodeURIComponent('C:\\work dir') + '&prompt=' + encodeURIComponent('첫 작업'));
  assert.equal(result.state, 'awaiting-user-submit');
  await assert.rejects(openClaudeSession({ prompt: 'x'.repeat(801), open: async () => {} }), /at most 800/);
});

function workspace(t, { running, chats = {}, config } = {}) {
  return (async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-bridge-new-chat-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, '.bridge'), { recursive: true });
    if (config) await writeFile(join(root, '.bridge', 'config.json'), JSON.stringify(config));
    const created = [], delivered = [];
    const creators = {
      codex: async options => { created.push({ app: 'codex', ...options }); return { threadId: NEW_THREAD, hostId: 'local' }; },
      gemini: async options => { created.push({ app: 'gemini', ...options }); return { conversationId: NEW_CONVERSATION }; },
      claude: async options => { created.push({ app: 'claude', ...options }); return { state: 'awaiting-user-submit' }; },
    };
    const transport = app => async (target, prompt, settings, message) => { delivered.push({ app, target: { ...target }, settings, message }); return { state: 'native-accepted', transport: 'fixture' }; };
    const make = found => createBridge({ root, adapters: { codex: transport('codex'), claude: transport('claude'), gemini: transport('gemini') }, inspectors: {},
      chatCreators: creators, chatDirectory: { list: async app => chats[app] ?? [], permissionClass: async () => 'bypass', detect: async () => found } });
    return { root, created, delivered, bridge: make(running), as: found => make(found) };
  })();
}

test('a new Codex chat starts with the bridge message; its reply returns to the sending chat', async t => {
  const w = await workspace(t, { running: { detected: true, app: 'claude', session: SENDER, permissionClass: 'bypass', source: 'test' },
    chats: { codex: [{ app: 'codex', threadId: REGISTERED, title: '2026.11.w2-3D 장면 최적화', updatedAt: '2026-11-16T03:00:00Z' },
      { app: 'codex', threadId: CODEX_CALLER, title: '2026.11.w3-에이전트 브리지 실시간 시험', updatedAt: '2026-11-16T01:00:00Z' }] },
    config: { version: 1, agents: { codex: { threadId: REGISTERED } }, codexCallerThreadId: REGISTERED } });
  const result = await w.bridge.newChat({ app: 'codex', title: '브리지 새 채팅 시험', model: 'gpt-6-luna', effort: 'low', kind: 'task', body: '첫 작업' });
  assert.deepEqual([result.app, result.chat, result.state], ['codex', 'codex:' + NEW_THREAD, 'created']);
  assert.match(result.title, /^\d{4}\.\d{2}\.w\d-브리지 새 채팅 시험$/);
  const creation = w.created[0];
  assert.equal(creation.callerThreadId, CODEX_CALLER, 'a bridge/test chat, never the registered chat, calls create_thread');
  assert.deepEqual([creation.model, creation.effort, creation.title], ['gpt-6-luna', 'low', result.title]);
  assert.match(creation.prompt, new RegExp(` claim --root .* --agent codex --id ${result.message.id} --chat 'codex:self'\\n`));
  assert.match(creation.prompt, new RegExp(` reply --root .* --chat 'codex:self' --to 'claude:${SENDER.hostSessionId}' --kind result`));
  assert.deepEqual(result.message.recipientSession, { threadId: NEW_THREAD, hostId: 'local' });
  assert.deepEqual((await w.bridge.receipts(result.message.id)).map(row => row.state), ['persisted', 'delivery-attempt', 'native-accepted']);
  await assert.rejects(access(join(w.root, '.bridge', 'pending-new', result.message.id + '.json')), /ENOENT/);
  assert.equal(w.delivered.length, 0, 'the first message travels with the creation, never twice');
  const newChat = w.as({ detected: true, app: 'codex', session: { threadId: NEW_THREAD, hostId: 'local' }, permissionClass: 'prompting' });
  assert.equal((await newChat.claim('codex:self', result.message.id)).claimed, true);
  const answer = await newChat.reply('codex:self', result.message.id, { body: 'done' });
  assert.deepEqual([answer.message.to, answer.message.recipientSession], ['claude', SENDER]);
  assert.equal(w.delivered.at(-1).target.sessionId, SENDER.sessionId);
  await assert.rejects(w.bridge.newChat({ app: 'codex', body: 'x' }, {}).then(() => w.as({ detected: true, app: 'claude', session: SENDER })
    .newChat({ app: 'codex', via: 'codex:no such chat', body: 'x' })), /No codex chat matches/);
});

test('Codex → new Codex chat: the sending thread calls create_thread and the pong comes back thread to thread', async t => {
  const w = await workspace(t, { running: { detected: false } });
  const ping = await w.bridge.newChat({ app: 'codex', from: 'codex:' + CODEX_CALLER, title: '브리지 새 채팅 시험', kind: 'ping', body: 'ping' });
  assert.equal(w.created[0].callerThreadId, CODEX_CALLER);
  assert.deepEqual([ping.message.from, ping.message.to], ['codex', 'codex']);
  const created = w.as({ detected: true, app: 'codex', session: { threadId: NEW_THREAD, hostId: 'local' } });
  const pong = await created.reply('codex:self', ping.message.id, { kind: 'pong', body: 'PONG' });
  assert.deepEqual(pong.message.recipientSession, { threadId: CODEX_CALLER, hostId: 'local' });
  assert.equal(w.delivered.at(-1).settings.codexCallerThreadId, NEW_THREAD, 'the new thread sends as itself');
});

test('Antigravity: a new conversation; the first claim stores the message when the creator could not', async t => {
  const w = await workspace(t, { running: { detected: false } });
  const result = await w.bridge.newChat({ app: 'gemini', from: 'gemini:' + GEMINI_SENDER, title: '브리지 새 채팅 시험', model: 'flash', effort: 'low', kind: 'ping', body: 'ping' });
  assert.deepEqual([w.created[0].model, w.created[0].title], ['flash', result.title]);
  assert.equal(result.warnings.find(row => row.code === 'option-unsupported').options[0], '--effort');
  assert.match(result.warnings.find(row => row.code === 'option-unsupported' && row.options.includes('--effort')).action, /ignores effort/);
  assert.ok(w.created[0].prompt.includes('ping'), 'the first prompt is sent during conversation creation');
  assert.deepEqual(result.message.recipientSession, { conversationId: NEW_CONVERSATION });
  const pong = await w.as({ detected: true, app: 'gemini', session: { conversationId: NEW_CONVERSATION } })
    .reply('gemini:self', result.message.id, { kind: 'pong', body: 'PONG' });
  assert.deepEqual(pong.message.recipientSession, { conversationId: GEMINI_SENDER });
});

test('Claude: the link opens a filled-in session; its first claim, after the user sends, stores the message', async t => {
  const w = await workspace(t, { running: { detected: true, app: 'gemini', session: { conversationId: GEMINI_SENDER }, permissionClass: 'bypass' } });
  const result = await w.bridge.newChat({ app: 'claude', folder: 'C:\\work', title: '검토', body: 'Claude 첫 작업' });
  assert.deepEqual([result.state, result.chat], ['awaiting-user-submit', null]);
  const link = w.created[0];
  assert.equal(link.folder, 'C:\\work');
  assert.ok([...link.prompt].length <= 800);
  assert.ok(link.prompt.startsWith('[agent-bridge v1 | gemini → claude | task]\nMessage ID: ' + result.messageId + '\n'));
  const full = await readFile(result.promptFile.path, 'utf8');
  assert.match(full, / claim --root .* --chat 'claude:self'\n/);
  await assert.rejects(w.bridge.get(result.messageId), /ENOENT/);
  const session = w.as({ detected: true, app: 'claude', session: NEW_CLAUDE });
  assert.equal((await session.claim('claude:self', result.messageId)).claimed, true);
  assert.deepEqual((await w.bridge.get(result.messageId)).recipientSession, NEW_CLAUDE);
  const answer = await session.reply('claude:self', result.messageId, { body: 'OK' });
  assert.deepEqual(answer.message.recipientSession, { conversationId: GEMINI_SENDER });
  await assert.rejects(w.as({ detected: true, app: 'claude', session: SENDER }).claim('claude:self', result.messageId), /does not match/);
});

test('send --to <app>:new[:<title>] creates the chat and sends the first message in one step', async t => {
  const w = await workspace(t, { running: { detected: true, app: 'claude', session: SENDER, permissionClass: 'bypass' } });
  const result = await w.bridge.send({ to: 'gemini:new:브리지 새 채팅 시험', kind: 'task', body: '첫 작업' }, { newChat: { model: 'flash' } });
  assert.deepEqual([result.chat, result.state, w.created[0].model], ['gemini:' + NEW_CONVERSATION, 'created', 'flash']);
  assert.match(result.title, /-브리지 새 채팅 시험$/);
  const bare = await w.bridge.send({ to: 'codex:new', via: undefined, body: '이름 없는 새 채팅' }, { newChat: { via: 'codex:' + CODEX_CALLER } });
  assert.equal(bare.chat, 'codex:' + NEW_THREAD);
  assert.match(bare.title, /-이름 없는 새 채팅$/);
});
