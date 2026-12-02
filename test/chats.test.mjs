import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listCodexChats, listClaudeChats, listAntigravityChats, detectRunningChat, selectChat, parseChatAddress,
  idSession, chatIdentity } from '../src/chats.mjs';
import { readCodexExecutionEvidence } from '../src/execution-evidence.mjs';

const T1 = '01a1ae22-58d5-7123-a78c-e7381ae108b1', T2 = '01a1d386-93cc-7b83-8a06-700668637401';
const SUB = '01a1e000-0000-7000-8000-000000000001', OLD = '01a10000-0000-7000-8000-000000000002';
const C1 = '0ad2928b-9995-4af2-b2f0-e2c6c66180c5', HOST1 = 'local_0ad2928b-9995-4af2-b2f0-e2c6c66180c5';
const C2 = 'cf5694c2-788c-4a35-9384-caa3e9aef66a', HOST2 = 'local_fd10be8a-04ba-4774-a4e7-1601accd771a';
const G1 = '2c86e354-39cb-440e-a8a6-cdd1bb54a46e', G2 = '295c9457-9230-4903-89e8-9100d6ce559e', PROJECT = 'e8eaf1ae-43c6-4b15-bddd-3dcdccf63fc4';

async function temp(t) {
  const root = await mkdtemp(join(tmpdir(), 'agent-bridge-chats-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const line = value => JSON.stringify(value) + '\n';
async function codexHome(root) {
  const home = join(root, '.codex'), day = join(home, 'sessions', '2026', '11', '16');
  await mkdir(day, { recursive: true });
  await writeFile(join(home, 'session_index.jsonl'),
    line({ id: T1, thread_name: '2026.11.w2-프론트엔드', updated_at: '2026-11-15T10:00:00Z' })
    + line({ id: T2, thread_name: '2026.11.w2-3D 장면 단계별 로딩 최적화', updated_at: '2026-11-15T09:00:00Z' })
    + line({ id: T1, thread_name: '2026.11.w2-프론트엔드 UX 요구 정리', updated_at: '2026-11-15T11:00:00Z' })
    + line({ id: OLD, thread_name: 'archived thread', updated_at: '2026-10-01T00:00:00Z' }));
  const rollout = async (id, { parent, policy, model, cwd, filler = 0 }) => {
    const path = join(day, `rollout-2026-11-16T00-00-00-${id}.jsonl`);
    await writeFile(path, line({ timestamp: '2026-11-16T00:00:00Z', type: 'session_meta',
      payload: { id, timestamp: '2026-11-16T00:00:00Z', cwd, ...(parent ? { parent_thread_id: parent } : {}) } })
      + line({ timestamp: '2026-11-16T00:00:01Z', type: 'turn_context', payload: { model: 'old-model', effort: 'low', approval_policy: 'never' } })
      + line({ type: 'response_item', payload: { type: 'message', text: 'x'.repeat(filler) } })
      + line({ timestamp: '2026-11-16T00:00:02Z', type: 'turn_context',
        payload: { model, effort: 'high', approval_policy: policy, sandbox_policy: { type: 'workspace-write' }, cwd } }));
    return path;
  };
  const paths = { T1: await rollout(T1, { policy: 'on-request', model: 'gpt-6', cwd: 'C:/front', filler: 600 * 1024 }),
    T2: await rollout(T2, { policy: 'never', model: 'gpt-6-astra', cwd: 'C:/scene' }),
    SUB: await rollout(SUB, { parent: T1, policy: 'on-request', model: 'gpt-6-mini', cwd: 'C:/front' }) };
  await utimes(paths.T1, new Date(), new Date('2026-11-16T03:00:00Z'));
  await utimes(paths.T2, new Date(), new Date('2026-11-16T01:00:00Z'));
  await utimes(paths.SUB, new Date(), new Date('2026-11-16T02:00:00Z'));
  return { home, paths };
}

test('chat addresses: app, app:id and app:title', () => {
  assert.deepEqual(parseChatAddress('codex'), { app: 'codex' });
  assert.deepEqual(parseChatAddress('codex:2026.11.w2-프론트엔드 UX 요구 정리'), { app: 'codex', selector: '2026.11.w2-프론트엔드 UX 요구 정리' });
  assert.deepEqual(parseChatAddress(' claude:' + HOST1 + ' '), { app: 'claude', selector: HOST1 });
  assert.equal(parseChatAddress('ext:example'), null);
  assert.equal(parseChatAddress('chatgpt'), null);
  assert.deepEqual(idSession('codex', T1), { threadId: T1, hostId: 'local' });
  assert.deepEqual(idSession('claude', HOST1), { hostSessionId: HOST1 });
  assert.deepEqual(idSession('gemini', G1), { conversationId: G1 });
  assert.equal(idSession('codex', 'not an id'), null);
});

test('tail evidence reads the latest turn_context without streaming the whole rollout', async t => {
  const { paths } = await codexHome(await temp(t));
  const tail = await readCodexExecutionEvidence(paths.T1, { tail: true });
  const full = await readCodexExecutionEvidence(paths.T1);
  assert.equal(tail.observedModel, 'gpt-6');
  assert.equal(tail.approvalPolicy, 'on-request');
  assert.equal(tail.cwd, 'C:/front');
  assert.deepEqual([full.observedModel, full.observedEffort, full.approvalPolicy], [tail.observedModel, tail.observedEffort, tail.approvalPolicy]);
  assert.equal((await readCodexExecutionEvidence(paths.T1, { tail: true, at: '2026-11-16T00:00:01.5Z' })).observedModel, 'old-model',
    'an older cutoff reads further back');
});

test('Codex chats: last title per thread, model and permission class, subagents and threads without rollout', async t => {
  const { home } = await codexHome(await temp(t));
  const chats = await listCodexChats({ codexHome: home });
  assert.deepEqual(chats.map(chat => chat.threadId), [T1, SUB, T2, OLD]);
  const front = chats[0];
  assert.equal(front.title, '2026.11.w2-프론트엔드 UX 요구 정리');
  assert.deepEqual([front.model, front.effort, front.permissionClass, front.cwd], ['gpt-6', 'high', 'prompting', 'C:/front']);
  assert.equal(chats.find(chat => chat.threadId === T2).permissionClass, 'bypass');
  assert.deepEqual([chats[1].subagent, chats[1].parentThreadId], [true, T1]);
  assert.equal(chats.at(-1).rollout, false);
  const plain = await listCodexChats({ codexHome: home, includeModel: false });
  assert.equal(plain[0].model, undefined);
});

test('selecting a chat by id, exact title, partial title (newest wins) or most recent', async t => {
  const { home } = await codexHome(await temp(t));
  const chats = await listCodexChats({ codexHome: home });
  assert.equal(selectChat('codex', T2, chats).chat.threadId, T2);
  assert.equal(selectChat('codex', '2026.11.w2-3d 장면 단계별 로딩 최적화', chats).matchedBy, 'title', 'case and spacing are ignored');
  const partial = selectChat('codex', '2026.11.w2', chats);
  assert.deepEqual([partial.chat.threadId, partial.matchedBy, partial.ambiguous, partial.candidates.length], [T1, 'title-partial', true, 2]);
  assert.equal(selectChat('codex', undefined, chats).chat.threadId, T1, 'the newest top-level chat, never a subagent');
  assert.equal(selectChat('codex', 'no such title', chats), null);
  const unknown = selectChat('codex', '01a1ffff-0000-7000-8000-000000000003', chats);
  assert.deepEqual([unknown.chat, unknown.session.threadId], [null, '01a1ffff-0000-7000-8000-000000000003']);
});

test('Claude chats come from live sessions with model and permission mode from the transcript', async t => {
  const root = await temp(t), project = join(root, '.claude', 'projects', 'C--work');
  await mkdir(project, { recursive: true });
  await writeFile(join(project, C1 + '.jsonl'), line({ type: 'user', sessionId: C1, permissionMode: 'bypassPermissions' })
    + line({ type: 'assistant', sessionId: C1, message: { model: 'claude-opus-5-5' } }));
  const discover = async () => [
    { pid: 1, sessionId: C1, hostSessionId: HOST1, name: 'Bridge sender', cwd: 'C:/work', status: 'busy', updatedAt: Date.parse('2026-11-16T02:00:00Z'), entrypoint: 'claude-desktop' },
    { pid: 2, sessionId: C2, hostSessionId: HOST2, name: '2026.11.w2-Codex 브리지 요청 대기', status: 'idle', updatedAt: Date.parse('2026-11-16T01:00:00Z') }];
  const chats = await listClaudeChats({ home: root, discover });
  assert.deepEqual(chats.map(chat => [chat.sessionId, chat.hostSessionId, chat.title]), [[C1, HOST1, 'Bridge sender'], [C2, HOST2, '2026.11.w2-Codex 브리지 요청 대기']]);
  assert.deepEqual([chats[0].model, chats[0].permissionMode, chats[0].permissionClass], ['claude-opus-5-5', 'bypassPermissions', 'bypass']);
  assert.deepEqual([chats[1].model, chats[1].permissionClass], [null, null]);
  assert.deepEqual(chatIdentity('claude', chats[1]), { sessionId: C2, hostSessionId: HOST2 });
});

function antigravityRpc({ running = [], marker } = {}) {
  const calls = [];
  const rpc = async (method, body) => {
    calls.push(method);
    if (method === 'GetAllCascadeTrajectories') return { trajectorySummaries: {
      [G1]: { summary: 'old summary', annotations: { title: '2026.11.w2-Codex 세션 브리지 대기' }, lastModifiedTime: '2026-11-15T21:14:20Z',
        status: running.includes(G1) ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE', trajectoryMetadata: { projectId: PROJECT },
        workspaces: [{ workspaceFolderAbsoluteUri: 'file:///c:/work/scene' }] },
      [G2]: { summary: '2026.11.w2-스킬 재개정 Shard 3', lastModifiedTime: '2026-11-12T07:03:29Z', status: 'CASCADE_RUN_STATUS_IDLE',
        trajectoryMetadata: { parentConversationId: G1, rootConversationId: G1, projectId: PROJECT } } } };
    if (method === 'GetCascadeModelConfigData') return { clientModelConfigs: [{ label: 'Gemini 4 Argon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M417' } }] };
    if (method === 'GetCascadeTrajectory') return { trajectory: { cascadeId: body.cascadeId, steps: [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M417',
        toolConfig: { runCommand: { autoCommandConfig: { autoExecutionPolicy: body.cascadeId === G1 ? 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER' : 'CASCADE_COMMANDS_AUTO_EXECUTION_OFF' } } } } } } },
      { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', runCommand: { commandLine: body.cascadeId === G1 && marker ? 'node agent-bridge.mjs send --body-file ' + marker : 'dir' } },
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { generatorModel: 'MODEL_PLACEHOLDER_M417' } }] } };
    throw new Error('unexpected ' + method);
  };
  return { rpc, calls };
}

test('Antigravity chats: loaded conversations with title, labelled model, class and subagent parent', async t => {
  const root = await temp(t), { rpc } = antigravityRpc();
  const chats = await listAntigravityChats({ rpc, connection: { address: 'http://127.0.0.1:1' }, home: root });
  assert.deepEqual(chats.map(chat => chat.conversationId), [G1, G2]);
  assert.deepEqual([chats[0].title, chats[0].model, chats[0].modelId, chats[0].permissionClass, chats[0].projectId],
    ['2026.11.w2-Codex 세션 브리지 대기', 'Gemini 4 Argon (High)', 'MODEL_PLACEHOLDER_M417', 'bypass', PROJECT]);
  assert.equal(chats[0].cwd.toLowerCase().replaceAll('\\', '/'), 'c:/work/scene');
  assert.deepEqual([chats[1].subagent, chats[1].parentConversationId, chats[1].permissionClass], [true, G1, 'prompting']);
  assert.equal(selectChat('gemini', undefined, chats).chat.conversationId, G1);
});

test('the running chat is read from each app environment; a subagent answers for its parent', async t => {
  const root = await temp(t), { home: codex } = await codexHome(root);
  const project = join(root, '.claude', 'projects', 'C--work');
  await mkdir(project, { recursive: true });
  await writeFile(join(project, C1 + '.jsonl'), line({ type: 'user', sessionId: C1, permissionMode: 'default' }));
  const discover = async () => [{ pid: 1, sessionId: C1, hostSessionId: HOST1, name: 'Bridge sender' }];
  const claude = await detectRunningChat({ env: { CLAUDE_CODE_SESSION_ID: C1 }, home: root, codexHome: codex, discover });
  assert.deepEqual([claude.app, claude.session, claude.title, claude.permissionClass, claude.source],
    ['claude', { sessionId: C1, hostSessionId: HOST1 }, 'Bridge sender', 'prompting', 'env:CLAUDE_CODE_SESSION_ID']);
  const codex1 = await detectRunningChat({ env: { CODEX_THREAD_ID: SUB }, home: root, codexHome: codex, discover });
  assert.deepEqual([codex1.app, codex1.session.threadId, codex1.subagentThreadId, codex1.title, codex1.permissionClass],
    ['codex', T1, SUB, '2026.11.w2-프론트엔드 UX 요구 정리', 'prompting']);
  const { rpc } = antigravityRpc();
  const gemini = await detectRunningChat({ env: { ANTIGRAVITY_CONVERSATION_ID: G2 }, home: root, codexHome: codex, rpc, connection: {} });
  assert.deepEqual([gemini.app, gemini.session, gemini.subagentConversationId, gemini.permissionClass],
    ['gemini', { conversationId: G1, projectId: PROJECT }, G2, 'bypass']);
  const both = await detectRunningChat({ env: { CLAUDE_CODE_SESSION_ID: C1, CODEX_THREAD_ID: T1 }, home: root, codexHome: codex, discover });
  assert.deepEqual([both.detected, both.reasonCode], [false, 'several-apps-in-environment']);
  const onlyCodex = await detectRunningChat({ app: 'codex', env: { CLAUDE_CODE_SESSION_ID: C1, CODEX_THREAD_ID: T1 }, home: root, codexHome: codex, discover });
  assert.equal(onlyCodex.session.threadId, T1, '--from names the app when two environments are present');
  const none = await detectRunningChat({ env: {}, home: root, codexHome: codex, discover });
  assert.deepEqual([none.detected, none.reasonCode], [false, 'chat-not-identified']);
});

test('without an environment identity the command line is found in the app history', async t => {
  const root = await temp(t), { home: codex, paths } = await codexHome(root);
  const marker = 'C:\\Temp\\bridge-task-7f3a.md';
  await writeFile(paths.T2, line({ type: 'response_item', payload: { type: 'custom_tool_call', input: JSON.stringify("& node agent-bridge.mjs send --body-file '" + marker + "'") } }), { flag: 'a' });
  const found = await detectRunningChat({ app: 'codex', env: {}, home: root, codexHome: codex, markers: [marker] });
  assert.deepEqual([found.detected, found.session.threadId, found.source], [true, T2, 'codex-rollout-command-line']);
  const { rpc } = antigravityRpc({ running: [G1], marker: 'C:\\tasks\\gemini-reply-1.md' });
  const gemini = await detectRunningChat({ app: 'gemini', env: {}, home: root, rpc, connection: {}, markers: ['C:\\tasks\\gemini-reply-1.md'] });
  assert.deepEqual([gemini.session.conversationId, gemini.source], [G1, 'antigravity-trajectory-command-line']);
  assert.equal((await detectRunningChat({ app: 'codex', env: {}, home: root, codexHome: codex, markers: ['not present anywhere'] })).detected, false);
});

test('Antigravity managed chats fall back to conversation_summaries.db when Sidecar list fails', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = await temp(t), agDir = join(root, '.gemini', 'antigravity'), cfgDir = join(root, '.gemini', 'config');
  await mkdir(agDir, { recursive: true });
  await mkdir(cfgDir, { recursive: true });
  await writeFile(join(cfgDir, 'config.json'), JSON.stringify({ userSettings: { autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER' } }));
  const db = new DatabaseSync(join(agDir, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT '', preview text NOT NULL DEFAULT '',
    step_count integer NOT NULL DEFAULT 0, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL,
    status text NOT NULL DEFAULT '', project_id text NOT NULL DEFAULT '', parent_conversation_id text NOT NULL DEFAULT '',
    killed numeric NOT NULL DEFAULT 0
  )`);
  const ins = db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  ins.run(G1, '2026.12.w1-[대기중]-장면 모델 설계', '', 14, '2026-12-02 07:48:42.155151+00:00',
    '["file:///c%3A/work/scene"]', 'CASCADE_RUN_STATUS_IDLE', PROJECT, '', 0);
  ins.run(G2, 'subagent task', '', 3, '2026-12-02 07:40:00.000000+00:00',
    '[]', 'CASCADE_RUN_STATUS_IDLE', PROJECT, G1, 0);
  db.close();

  const failingSidecar = async () => { throw Object.assign(new Error('Antigravity Sidecar: ANTIGRAVITY_TARGET_UNAVAILABLE'), { code: 'ANTIGRAVITY_TARGET_UNAVAILABLE' }); };
  const chats = await listAntigravityChats({ home: root, sidecar: failingSidecar });
  assert.deepEqual(chats.map(c => c.conversationId), [G1, G2]);
  assert.equal(chats[0].title, '2026.12.w1-[대기중]-장면 모델 설계');
  assert.equal(chats[0].cwd.toLowerCase().replaceAll('\\', '/'), 'c:/work/scene');
  assert.equal(chats[0].permissionClass, 'bypass');
  assert.equal(chats[1].subagent, true);
});

test('planSkillInstall and applySkillInstall skip duplicate agent-bridge when a custom *-agent-bridge skill exists', async t => {
  const { planSkillInstall, applySkillInstall } = await import('../installer/skills.mjs');
  const customName = 'team-custom-agent-bridge';
  const root = await temp(t), target = join(root, '.claude', 'skills'), customDir = join(target, customName);
  await mkdir(customDir, { recursive: true });
  await writeFile(join(customDir, 'SKILL.md'), `---\nname: ${customName}\n---\n$bridgeCli = 'C:\\\\tools\\\\agent-bridge\\\\bin\\\\agent-bridge.mjs'\n$bridgeRoot = 'C:\\\\tools\\\\agent-bridge'\n`);
  const files = new Map([['SKILL.md', '# public agent-bridge\n']]);
  const plan = await planSkillInstall({ target, files, replace: false });
  assert.equal(plan.manifestCurrent, true);
  assert.equal(plan.delegatedToCustomSkill, customName);
  assert.equal(plan.changes.length, 0);
  const res = await applySkillInstall(plan, files, { backupDir: join(root, 'bak') });
  assert.equal(res.written, 0);
  assert.equal(res.delegatedToCustomSkill, customName);
});
