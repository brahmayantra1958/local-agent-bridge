import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm, access, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import * as engine from '../installer/engine.mjs';
import { discoverInstalledApps } from '../installer/app-discovery.mjs';
import { createSetupServer, isFetchForbiddenPort, FETCH_FORBIDDEN_PORTS, SECURITY_HEADERS, EDGE_WINDOW_FLAGS } from '../installer/gui/server.mjs';
import { SKILL_NAME, SKILL_MANIFEST } from '../installer/skills.mjs';

const DETECTED = { codex: { installed: true, version: '26.1.0' }, claude: { installed: true, version: '1.0.0' },
  gemini: { installed: false, version: null } };
const FAST = { detectMs: 40, registerDetectMs: 25, rehearsalRegisterMs: 20, rehearsalPongMs: 20, okReturnMs: 400 };
const exists = path => access(path).then(() => true, () => false);
const skillFile = (home, app, file = 'SKILL.md') => join({ codex: join(home, '.agents', 'skills'), claude: join(home, '.claude', 'skills'),
  gemini: join(home, '.gemini', 'config', 'skills') }[app], SKILL_NAME, file);
const manifestOf = (home, app) => join(skillFile(home, app), '..', '..', SKILL_MANIFEST);
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const antigravityConfig = home => join(home, '.gemini', 'config', 'config.json');
const antigravitySidecar = home => join(home, '.gemini', 'config', 'sidecars', 'agent-bridge', 'sidecar.json');

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'agent-bridge-gui-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, home: join(root, 'home'), state: join(root, 'state') };
}

async function install(w, apps, options = {}) {
  const ctx = engine.createInstallContext({ home: w.home, stateRoot: w.state, apps, detected: DETECTED, ...options });
  const events = [];
  const run = await engine.runInstall(ctx, engine.createRun(options.kind ?? 'install'), { onEvent: event => events.push(event) });
  return { ctx, run, events };
}
const detect = (w, stateRoot = w.state) => engine.detect({ home: w.home, stateRoot, detected: DETECTED });

async function server(t, w, options = {}) {
  const setup = await createSetupServer({ home: w.home, stateRoot: w.state, detected: DETECTED, timing: FAST, locale: 'ko-KR', ...options });
  t.after(() => setup.close());
  return setup;
}

function call(setup, { method = 'GET', path = '/api/state', body, token = setup.token, origin = setup.origin, host, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const request = http.request({ host: '127.0.0.1', port: setup.port, method, path, headers: {
      Host: host ?? `127.0.0.1:${setup.port}`, ...(token ? { 'X-Setup-Token': token } : {}),
      ...(method === 'POST' && origin ? { Origin: origin } : {}),
      ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }), ...headers } },
    response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* the page is HTML */ }
        resolve({ status: response.statusCode, headers: response.headers, json, text });
      });
    });
    request.on('error', reject);
    if (payload !== null) request.write(payload);
    request.end();
  });
}
const post = (setup, action, body = {}, options = {}) => call(setup, { method: 'POST', path: '/api/' + action, body, ...options });

async function until(check, label, timeout = 10000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error('Timed out waiting for ' + label);
    await new Promise(done => setTimeout(done, 15));
  }
}

test('the server binds only to a loopback port that browsers accept', async t => {
  for (const port of [1, 21, 22, 6000, 6666, 10080]) assert.equal(isFetchForbiddenPort(port), true, String(port));
  for (const port of [80, 443, 3000, 8080, 49152]) assert.equal(isFetchForbiddenPort(port), false, String(port));
  assert.ok(FETCH_FORBIDDEN_PORTS.length > 70);
  const setup = await server(t, await workspace(t));
  assert.equal(isFetchForbiddenPort(setup.port), false);
  assert.match(setup.url, new RegExp(`^http://127\\.0\\.0\\.1:${setup.port}/#t=[A-Za-z0-9_-]{43}$`));
});

test('the Setup window profile stays unsynced and extension-free', () => {
  for (const flag of ['--no-first-run', '--disable-sync', '--disable-extensions', '--window-size=780,640']) {
    assert.ok(EDGE_WINDOW_FLAGS.includes(flag), flag);
  }
});

test('the setup server refuses requests outside its security boundary', async t => {
  const w = await workspace(t);
  const setup = await server(t, w);
  const wrong = setup.token.slice(0, -1) + (setup.token.endsWith('A') ? 'B' : 'A');
  const cases = [
    [await call(setup, { token: null }), 403, 'token'],
    [await call(setup, { token: wrong }), 403, 'token'],
    [await call(setup, { host: 'localhost:' + setup.port }), 421, 'host'],
    [await call(setup, { host: 'evil.example' }), 421, 'host'],
    [await post(setup, 'phase', { to: 'later' }, { origin: 'http://evil.example' }), 403, 'origin'],
    [await post(setup, 'phase', { to: 'later' }, { origin: null }), 403, 'origin'],
    [await post(setup, 'shutdown-everything'), 404, 'not-found'],
    [await post(setup, 'constructor'), 404, 'not-found'],
    [await call(setup, { path: '/api/install' }), 405, 'method'],
    [await post(setup, 'state'), 405, 'method'],
    [await post(setup, 'phase', JSON.stringify({ to: 'x'.repeat(17 * 1024) })), 413, 'body-too-large'],
    [await post(setup, 'phase', '{not json'), 400, 'invalid-json'],
    [await post(setup, 'phase', '[1]'), 400, 'invalid'],
    [await post(setup, 'phase', { to: 'anywhere' }), 400, 'invalid'],
    [await post(setup, 'install', { apps: ['codex', 'copilot'] }), 400, 'invalid'],
    [await post(setup, 'install', { apps: ['codex'] }), 409, 'needs-two-apps'],
    [await post(setup, 'toggle', { app: 'codex', on: true }), 409, 'not-now'],
    [await post(setup, 'retry'), 409, 'not-now'],
    [await call(setup, { path: '/secret.txt' }), 404, 'not-found'],
  ];
  for (const [response, status, code] of cases) {
    assert.equal(response.status, status, code + ': ' + response.text);
    assert.equal(response.json?.error, code);
    assert.equal(typeof response.json?.message, 'string');
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  const page = await call(setup, { path: '/', token: null });
  assert.ok([200, 404].includes(page.status), 'the page is served when installer/gui/index.html exists');
  assert.equal(page.headers['content-security-policy'], SECURITY_HEADERS['Content-Security-Policy']);
  assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');

  const { json: state } = await call(setup);
  assert.deepEqual(Object.keys(state).sort(), ['detect', 'installRoot', 'locale', 'log', 'manage', 'outcomes', 'phase', 'picks',
    'register', 'rehearsal', 'run', 'stateRoot', 'version'].sort());
  assert.equal(state.phase, 'select');
  assert.equal(state.rehearsal, false);
  assert.equal(state.version, await engine.packageVersion());
  assert.deepEqual(state.picks, ['codex', 'claude']);
  assert.deepEqual([state.run, state.register, state.manage, state.outcomes], [null, null, null, {}]);
  assert.equal(state.detect.node.version, process.version);
  assert.equal(state.detect.os.ok, process.platform === 'win32' && process.arch === 'x64');
  assert.deepEqual(state.detect.folder, engine.checkFolder(engine.DEFAULT_INSTALL_ROOT, { home: w.home }));
  assert.deepEqual(state.detect.apps.codex, { installed: true, version: '26.1.0', skill: { state: 'none', root: null }, registered: false, chat: null });
  assert.deepEqual(state.detect.installedApps, []);
  assert.deepEqual(state.detect.update, { available: false, from: null, to: state.version });

  assert.equal((await post(setup, 'close')).json.closing, true);
  await setup.closed;
});

test('the engine installs two apps: skills, receipt and an empty registration file', async t => {
  const w = await workspace(t);
  const { run, ctx } = await install(w, ['claude', 'codex']);
  assert.equal(run.done, true, JSON.stringify(run.error));
  assert.deepEqual(run.steps.map(step => step.status), ['ok', 'ok', 'ok', 'ok']);
  assert.equal(run.pct, 100);
  const skill = await readFile(skillFile(w.home, 'codex'), 'utf8');
  assert.equal(engine.parseBridgeRoot(skill), w.state);
  assert.match(skill, /연결한 앱: Codex, Claude\./);
  assert.equal((await readJson(manifestOf(w.home, 'claude'))).skill, SKILL_NAME);
  assert.equal(await exists(skillFile(w.home, 'gemini')), false);
  const receipt = await readJson(join(w.state, '.bridge', 'install-receipt.json'));
  assert.equal(receipt.status, 'INSTALLED');
  assert.equal(receipt.version, await engine.packageVersion());
  assert.deepEqual([receipt.apps, receipt.selected, receipt.kind], [['codex', 'claude'], ['codex', 'claude'], 'install']);
  assert.deepEqual(await readJson(join(w.state, '.bridge', 'config.json')), { version: 1, agents: {} });
  assert.deepEqual(ctx.results.outcomes, { codex: { code: 'add', files: 2 }, claude: { code: 'add', files: 2 } });
  const found = await detect(w);
  assert.deepEqual(AGENTS_STATES(found), { codex: 'here', claude: 'here', gemini: 'none' });
  assert.deepEqual(found.installedApps, ['codex', 'claude']);
  assert.equal(found.update.available, false);
  assert.equal(engine.startPhase(found, receipt), 'manage');
  assert.deepEqual((await install(w, ['codex', 'claude'])).ctx.results.outcomes.codex, { code: 'same', files: 2 });
});

function AGENTS_STATES(found) {
  return Object.fromEntries(Object.entries(found.apps).map(([app, value]) => [app, value.skill.state]));
}

test('a skill from another folder or with edited files needs consent; without it nothing changes', async t => {
  const w = await workspace(t);
  await mkdir(join(skillFile(w.home, 'claude'), '..'), { recursive: true });
  await writeFile(skillFile(w.home, 'claude'), 'my own skill');
  assert.equal((await detect(w)).apps.claude.skill.state, 'modified');
  const refused = await install(w, ['codex', 'claude']);
  assert.deepEqual([refused.run.failed, refused.run.i, refused.run.error.code], [true, 1, 'needs-confirmation']);
  assert.deepEqual(refused.run.steps.map(step => step.status), ['ok', 'err', 'wait', 'wait']);
  assert.equal(await readFile(skillFile(w.home, 'claude'), 'utf8'), 'my own skill');
  assert.equal(await exists(skillFile(w.home, 'codex')), false, 'no app changes when one needs consent');
  assert.equal(await exists(join(w.state, '.bridge', 'install-receipt.json')), false);

  const consented = await install(w, ['codex', 'claude'], { replace: ['claude'] });
  assert.equal(consented.run.done, true, JSON.stringify(consented.run.error));
  assert.equal(consented.ctx.results.outcomes.claude.code, 'replace');
  const [stamp] = await readdir(join(w.state, '.bridge', 'skill-backups'));
  assert.equal(await readFile(join(w.state, '.bridge', 'skill-backups', stamp, 'claude', SKILL_NAME, 'SKILL.md'), 'utf8'), 'my own skill');

  const other = join(w.root, 'other-state');
  const elsewhere = await detect(w, other);
  assert.deepEqual([elsewhere.apps.codex.skill.state, elsewhere.apps.codex.skill.root], ['elsewhere', w.state]);
  const blocked = await install(w, ['codex', 'claude'], { stateRoot: other });
  assert.equal(blocked.run.error.code, 'needs-confirmation');
  assert.equal(engine.parseBridgeRoot(await readFile(skillFile(w.home, 'codex'), 'utf8')), w.state);
  assert.equal((await install(w, ['codex', 'claude'], { stateRoot: other, replace: ['codex', 'claude'] })).run.done, true);
  assert.equal((await detect(w, other)).apps.codex.skill.state, 'here');
});

test('a failed step is retried from where it stopped with the earlier results kept', async t => {
  const w = await workspace(t);
  const ctx = engine.createInstallContext({ home: w.home, stateRoot: w.state, apps: ['codex', 'claude'], detected: DETECTED, failOnce: true });
  const run = engine.createRun('install'), events = [];
  await engine.runInstall(ctx, run, { onEvent: event => events.push(event) });
  assert.deepEqual([run.failed, run.i, run.error.code], [true, 1, 'failed']);
  assert.equal(await exists(skillFile(w.home, 'codex')), false);
  events.length = 0;
  await engine.runInstall(ctx, engine.prepareRetry(run), { onEvent: event => events.push(event) });
  assert.equal(run.done, true);
  assert.deepEqual(events.filter(event => event.type === 'start').map(event => event.step), ['s_skills', 's_config', 's_receipt']);
  assert.ok(events.some(event => event.type === 'log' && event.step === 's_skills'));
  assert.throws(() => engine.prepareRetry(run), /Only a failed run/);
});

test('adding and removing an app re-renders the others and backs up what is removed', async t => {
  const w = await workspace(t);
  await install(w, ['codex', 'claude']);
  const appConfig = { sidecars: { other: { enabled: false }, 'agent-bridge': { projectId: 'existing-project' } },
    userSettings: { autoExecutionPolicy: 'ASK' } };
  await mkdir(join(antigravityConfig(w.home), '..'), { recursive: true });
  await writeFile(antigravityConfig(w.home), JSON.stringify(appConfig));
  const added = await engine.addApp({ home: w.home, stateRoot: w.state, app: 'gemini', detected: DETECTED });
  assert.deepEqual(added.apps, ['codex', 'claude', 'gemini']);
  assert.match(await readFile(skillFile(w.home, 'claude'), 'utf8'), /연결한 앱: Codex, Claude, Antigravity\(Gemini\)\./);
  assert.equal((await detect(w)).apps.gemini.skill.state, 'here');
  assert.deepEqual((await readJson(join(w.state, '.bridge', 'install-receipt.json'))).apps, ['codex', 'claude', 'gemini']);
  const sidecar = await readJson(antigravitySidecar(w.home));
  assert.equal(sidecar.command, process.execPath);
  assert.deepEqual(sidecar.args, [join(engine.DEFAULT_INSTALL_ROOT, 'bin', 'antigravity-sidecar-worker.mjs')]);
  assert.equal(sidecar.restart_policy, 'on-failure');
  const enabled = { ...appConfig, sidecars: { ...appConfig.sidecars, 'agent-bridge': { projectId: 'existing-project', enabled: true } } };
  assert.deepEqual(await readJson(antigravityConfig(w.home)), enabled);

  const removed = await engine.removeApp({ home: w.home, stateRoot: w.state, app: 'gemini', detected: DETECTED });
  assert.equal(removed.removed, 2);
  assert.equal(await exists(join(skillFile(w.home, 'gemini'), '..')), false);
  assert.equal(await exists(manifestOf(w.home, 'gemini')), false);
  assert.equal(await readFile(join(removed.backupDir, SKILL_NAME, 'references', 'commands.md'), 'utf8').then(() => true), true);
  assert.equal((await readJson(join(removed.backupDir, SKILL_MANIFEST))).skill, SKILL_NAME);
  assert.match(await readFile(skillFile(w.home, 'claude'), 'utf8'), /연결한 앱: Codex, Claude\./);
  assert.deepEqual((await detect(w)).installedApps, ['codex', 'claude']);
  assert.equal(await exists(antigravitySidecar(w.home)), false);
  assert.deepEqual(await readJson(antigravityConfig(w.home)), appConfig);

  const before = await readFile(skillFile(w.home, 'codex'), 'utf8');
  await assert.rejects(engine.removeApp({ home: w.home, stateRoot: w.state, app: 'claude', detected: DETECTED }),
    error => error.code === 'needs-two-apps');
  assert.equal(await readFile(skillFile(w.home, 'claude'), 'utf8').then(text => text.length > 0), true);
  assert.equal(await readFile(skillFile(w.home, 'codex'), 'utf8'), before, 'a refused removal changes nothing');

  await mkdir(join(skillFile(w.home, 'gemini'), '..'), { recursive: true });
  await writeFile(skillFile(w.home, 'gemini'), 'someone else');
  await assert.rejects(engine.addApp({ home: w.home, stateRoot: w.state, app: 'gemini', detected: DETECTED }),
    error => error.code === 'needs-confirmation');
  assert.equal(await readFile(skillFile(w.home, 'gemini'), 'utf8'), 'someone else');
  assert.equal(await readFile(skillFile(w.home, 'codex'), 'utf8'), before, 'a refused add changes no other app');
});

test('Gemini Setup migrates an old receipt, preserves a foreign Sidecar, and uninstalls its own', async t => {
  const w = await workspace(t);
  assert.equal((await install(w, ['codex', 'gemini'])).run.done, true);
  const path = antigravitySidecar(w.home), config = antigravityConfig(w.home);
  const managed = await readJson(path);
  await rm(path);
  await writeFile(config, JSON.stringify({ sidecars: { other: { enabled: true } } }));
  assert.equal((await detect(w)).update.available, true, 'a pre-Sidecar install is offered an update');
  const oldForeign = { command: 'another-program' };
  await writeFile(path, JSON.stringify(oldForeign));
  assert.equal((await install(w, ['codex', 'gemini'], { kind: 'update' })).run.error.code, 'blocked');
  assert.deepEqual(await readJson(path), oldForeign);
  assert.deepEqual(await readJson(config), { sidecars: { other: { enabled: true } } });
  await rm(path);
  assert.equal((await install(w, ['codex', 'gemini'], { kind: 'update' })).run.done, true);
  assert.deepEqual(await readJson(path), managed);
  await engine.uninstall({ home: w.home, stateRoot: w.state, detected: DETECTED });
  assert.equal(await exists(path), false);
  assert.deepEqual(await readJson(config), { sidecars: { other: { enabled: true } } });
});

test('an update is offered when the receipt version or the rendered skill differs', async t => {
  const w = await workspace(t);
  await install(w, ['codex', 'claude'], { node: 'C:\\old-runtime\\node.exe' });
  const version = await engine.packageVersion();
  assert.deepEqual((await detect(w)).update, { available: true, from: version, to: version }, 'the skill now renders another node path');
  const update = await install(w, ['codex', 'claude'], { kind: 'update' });
  assert.equal(update.run.done, true);
  assert.deepEqual((await detect(w)).update, { available: false, from: version, to: version });
  const receiptFile = join(w.state, '.bridge', 'install-receipt.json');
  await writeFile(receiptFile, JSON.stringify({ ...await readJson(receiptFile), version: '0.0.1' }));
  assert.deepEqual((await detect(w)).update, { available: true, from: '0.0.1', to: version });
});

test('uninstall removes every installed skill with a backup and keeps registration and messages', async t => {
  const w = await workspace(t);
  await install(w, ['codex', 'claude']);
  const config = { version: 1, agents: { claude: { sessionId: '00000000-0000-4000-8000-000000000001', title: '작업 채팅' } } };
  await writeFile(join(w.state, '.bridge', 'config.json'), JSON.stringify(config));
  await mkdir(join(w.state, '.bridge', 'messages'), { recursive: true });
  await writeFile(join(w.state, '.bridge', 'messages', 'kept.json'), '{}');
  const registered = await detect(w);
  assert.deepEqual([registered.apps.claude.registered, registered.apps.claude.chat, registered.apps.codex.chat], [true, { title: '작업 채팅' }, null]);

  const result = await engine.uninstall({ home: w.home, stateRoot: w.state, detected: DETECTED });
  assert.deepEqual(result.removed.map(item => [item.app, item.files]), [['codex', 2], ['claude', 2]]);
  for (const app of ['codex', 'claude']) {
    assert.equal(await exists(join(skillFile(w.home, app), '..')), false);
    assert.equal(await exists(join(result.backupDir, app, SKILL_NAME, 'SKILL.md')), true);
  }
  assert.deepEqual(await readJson(join(w.state, '.bridge', 'config.json')), config);
  assert.equal(await exists(join(w.state, '.bridge', 'messages', 'kept.json')), true);
  const receipt = await readJson(join(w.state, '.bridge', 'install-receipt.json'));
  assert.deepEqual([receipt.status, receipt.apps, receipt.previousApps], ['UNINSTALLED', [], ['codex', 'claude']]);
  const after = await detect(w);
  assert.deepEqual(AGENTS_STATES(after), { codex: 'none', claude: 'none', gemini: 'none' });
  assert.equal(engine.startPhase(after, receipt), 'select');
});

test('the setup lock refuses a live setup and clears the lock of a dead one', async t => {
  const w = await workspace(t);
  const lock = await engine.acquireSetupLock(w.state);
  await assert.rejects(engine.acquireSetupLock(w.state), error => error.code === 'locked');
  await lock.release();
  await (await engine.acquireSetupLock(w.state)).release();
  const lockFile = join(w.state, '.bridge', engine.LOCK_FILE);
  const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
  await writeFile(lockFile, JSON.stringify({ version: 1, pid: dead, token: 'old' }));
  const taken = await engine.acquireSetupLock(w.state);
  assert.equal((await readJson(lockFile)).pid, process.pid);
  await taken.release();
  assert.equal(await exists(lockFile), false);
  await writeFile(lockFile, JSON.stringify({ version: 1, pid: process.ppid, token: 'live' }));
  await assert.rejects(engine.withSetupLock(w.state, async () => {}), error => error.code === 'locked');
});

test('rehearsal walks install, retry, in-memory registration and a selftest every pair answers', async t => {
  const w = await workspace(t);
  const setup = await server(t, w, { rehearsal: true, detected: undefined, failOnce: true });
  let state = setup.getState();
  assert.deepEqual([state.rehearsal, state.phase, state.picks], [true, 'select', ['codex', 'claude']]);

  assert.equal((await post(setup, 'install', { apps: ['gemini', 'codex', 'claude'] })).status, 200);
  state = await until(() => { const value = setup.getState(); return value.run?.failed && value; }, 'the simulated failure');
  assert.deepEqual([state.phase, state.run.kind, state.run.i, state.run.error.code], ['install', 'install', 1, 'failed']);
  assert.equal((await post(setup, 'phase', { to: 'register' })).json.error, 'not-now');
  assert.equal((await post(setup, 'retry')).status, 200);
  state = await until(() => { const value = setup.getState(); return value.run?.done && value; }, 'the install');
  assert.deepEqual(Object.keys(state.outcomes), ['codex', 'claude', 'gemini']);
  assert.ok(state.log.some(line => /s_skills: ok/.test(line)));

  assert.equal((await post(setup, 'phase', { to: 'register' })).json.phase, 'register');
  state = setup.getState();
  assert.deepEqual([state.register.apps, state.register.returnTo, state.register.test], [['codex', 'claude', 'gemini'], 'done', null]);
  state = await until(() => { const value = setup.getState(); return ['codex', 'claude', 'gemini'].every(app => value.detect.apps[app].registered) && value; },
    'the rehearsal registrations');
  assert.deepEqual(['codex', 'claude', 'gemini'].map(app => state.detect.apps[app].chat.title).sort(), ['시연 채팅 1', '시연 채팅 2', '시연 채팅 3']);
  assert.deepEqual(await readJson(join(w.state, '.bridge', 'config.json')), { version: 1, agents: {} }, 'registrations stay in memory');

  assert.equal((await post(setup, 'selftest')).status, 200);
  state = await until(() => { const value = setup.getState(); return value.register?.test?.status === 'ok' && value; }, 'every pong', 15000);
  assert.deepEqual(state.register.test.pairs, [{ from: 'codex', to: 'claude', state: 'answered' }, { from: 'codex', to: 'gemini', state: 'answered' },
    { from: 'claude', to: 'gemini', state: 'answered' }]);
  state = await until(() => { const value = setup.getState(); return value.phase === 'done' && value; }, 'the return to done');
  assert.equal(state.register.test.status, 'ok', 'the done screen can say the connection test passed');

  assert.equal((await post(setup, 'phase', { to: 'register' })).json.phase, 'register');
  assert.equal(setup.getState().register.test, null);
  assert.equal((await post(setup, 'selftest')).status, 200);
  state = await until(() => { const value = setup.getState(); return value.register?.test?.status === 'ok' && value; }, 'the rerun', 15000);
  assert.ok(state.register.test.pairs.every(pair => pair.state === 'answered'));
  await until(() => setup.getState().phase === 'done', 'the second return to done');
  assert.equal(await exists(join(w.state, '.bridge', 'messages')), false, 'the rehearsal never writes messages into the state root');
  assert.deepEqual(await readJson(join(w.state, '.bridge', 'config.json')), { version: 1, agents: {} });
});

test('reopening an installation manages it: toggles, update, reinstall and uninstall', async t => {
  const w = await workspace(t);
  await install(w, ['codex', 'claude', 'gemini']);
  const setup = await server(t, w);
  let state = setup.getState();
  assert.equal(state.phase, 'manage');
  assert.deepEqual(Object.values(state.manage.apps).map(app => app.on), [true, true, true]);

  const off = await post(setup, 'toggle', { app: 'gemini', on: false });
  assert.deepEqual([off.status, off.json.on, off.json.note], [200, false, 'removed']);
  assert.equal(await exists(skillFile(w.home, 'gemini')), false);
  const last = await post(setup, 'toggle', { app: 'claude', on: false });
  assert.deepEqual([last.status, last.json.error], [409, 'needs-two-apps']);
  assert.equal(await exists(skillFile(w.home, 'claude')), true);

  await mkdir(join(skillFile(w.home, 'gemini'), '..'), { recursive: true });
  await writeFile(skillFile(w.home, 'gemini'), 'edited by hand');
  assert.equal((await post(setup, 'toggle', { app: 'gemini', on: true })).json.error, 'needs-confirmation');
  assert.equal(await readFile(skillFile(w.home, 'gemini'), 'utf8'), 'edited by hand');
  const on = await post(setup, 'toggle', { app: 'gemini', on: true, replace: true });
  assert.deepEqual([on.json.on, on.json.note], [true, 'added']);
  assert.match(await readFile(skillFile(w.home, 'gemini'), 'utf8'), /에이전트 브리지/);

  assert.equal((await post(setup, 'update')).json.error, 'not-now', 'no update is available');
  assert.equal((await post(setup, 'reinstall')).json.phase, 'install');
  state = await until(() => { const value = setup.getState(); return value.run?.done && value; }, 'the reinstall');
  assert.equal(state.run.kind, 'reinstall');
  assert.equal((await post(setup, 'phase', { to: 'manage' })).json.phase, 'manage');
  state = setup.getState();
  assert.deepEqual([state.run, state.manage.apps.codex.note], [null, 'updated']);

  assert.equal((await post(setup, 'phase', { to: 'register' })).json.phase, 'register');
  assert.equal(setup.getState().register.returnTo, 'manage');
  assert.equal((await post(setup, 'selftest')).json.error, 'needs-two-apps', 'nothing is registered in this folder');
  assert.equal((await post(setup, 'phase', { to: 'later' })).json.phase, 'manage');

  assert.equal((await post(setup, 'uninstall', {})).json.error, 'needs-confirmation');
  assert.equal((await post(setup, 'uninstall', { confirm: true })).json.phase, 'select');
  state = setup.getState();
  assert.deepEqual([state.manage, state.detect.installedApps, state.picks], [null, [], ['codex', 'claude']]);
  assert.equal(await exists(skillFile(w.home, 'codex')), false);
  assert.deepEqual(await readJson(join(w.state, '.bridge', 'config.json')), { version: 1, agents: {} });

  const lock = await engine.acquireSetupLock(w.state, { pid: process.ppid });
  t.after(() => lock.release());
  const locked = await post(setup, 'install', { apps: ['codex', 'claude'] });
  assert.deepEqual([locked.status, locked.json.error], [409, 'locked']);
  assert.equal(setup.getState().phase, 'select');
});

test('multi-case app discovery finds Squirrel, MSIX, Registry and Shortcut installs with icons, and leaves missing apps without icons', async t => {
  const w = await workspace(t);
  const tinyPng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );

  // 1. Claude in Squirrel layout (%LOCALAPPDATA%\AnthropicClaude\app-6.1.0\claude.exe + app.ico containing embedded PNG)
  const claudeBase = join(w.home, 'AppData', 'Local', 'AnthropicClaude');
  await mkdir(join(claudeBase, 'app-6.1.0'), { recursive: true });
  await writeFile(join(claudeBase, 'app-6.1.0', 'claude.exe'), 'MZ-stub');
  const icoHeader = Buffer.alloc(22);
  icoHeader.writeUInt16LE(0, 0);
  icoHeader.writeUInt16LE(1, 2);
  icoHeader.writeUInt16LE(1, 4);
  icoHeader.writeUInt8(64, 6);
  icoHeader.writeUInt8(64, 7);
  icoHeader.writeUInt16LE(1, 10);
  icoHeader.writeUInt16LE(32, 12);
  icoHeader.writeUInt32LE(tinyPng.length, 14);
  icoHeader.writeUInt32LE(22, 18);
  await writeFile(join(claudeBase, 'app.ico'), Buffer.concat([icoHeader, tinyPng]));

  // 2. Codex in MSIX package layout (via probe.appx + Square44x44Logo.scale-200.png)
  const msixDir = join(w.root, 'WindowsApps', 'OpenAI.Codex_26.2.0_x64');
  await mkdir(join(msixDir, 'app'), { recursive: true });
  await mkdir(join(msixDir, 'assets'), { recursive: true });
  await writeFile(join(msixDir, 'app', 'Codex.exe'), 'MZ-stub');
  await writeFile(join(msixDir, 'assets', 'Square44x44Logo.scale-200.png'), tinyPng);

  // 3. Gemini NOT installed anywhere -> installed: false, path: null, icon: null
  const found = await discoverInstalledApps({
    home: w.home,
    platform: 'win32',
    includeSystemLocations: true,
    env: { LOCALAPPDATA: join(w.home, 'AppData', 'Local'), PATH: '' },
    runPowerShell: async () => JSON.stringify({
      appx: [{ name: 'OpenAI.Codex', version: '26.2.0.0', location: msixDir }],
      registry: [],
      shortcuts: [],
      fileVersions: {},
    }),
  });

  assert.equal(found.claude.installed, true);
  assert.equal(found.claude.version, '6.1.0');
  assert.match(found.claude.path, /claude\.exe$/i);
  assert.match(found.claude.icon, /^data:image\/png;base64,/);

  assert.equal(found.codex.installed, true);
  assert.equal(found.codex.version, '26.2.0.0');
  assert.match(found.codex.path, /Codex\.exe$/i);
  assert.match(found.codex.icon, /^data:image\/png;base64,/);

  assert.deepEqual(found.gemini, { installed: false, version: null, path: null, icon: null });

  // 4. Custom-drive Antigravity discovered via Registry DisplayIcon
  const customDir = join(w.root, 'CustomApps', 'Antigravity');
  await mkdir(customDir, { recursive: true });
  await writeFile(join(customDir, 'Antigravity.exe'), 'MZ-stub');
  await writeFile(join(customDir, 'icon.png'), tinyPng);

  const foundViaReg = await discoverInstalledApps({
    home: w.home,
    platform: 'win32',
    includeSystemLocations: true,
    env: { LOCALAPPDATA: join(w.home, 'AppData', 'Local'), PATH: '' },
    runPowerShell: async () => JSON.stringify({
      appx: [],
      registry: [{ name: 'Google Antigravity', version: '2.30.1', location: customDir, icon: `"${join(customDir, 'Antigravity.exe')}",0` }],
      shortcuts: [],
      fileVersions: {},
    }),
  });
  assert.equal(foundViaReg.gemini.installed, true);
  assert.equal(foundViaReg.gemini.version, '2.30.1');
  assert.equal(foundViaReg.gemini.path, join(customDir, 'Antigravity.exe'));
  assert.match(foundViaReg.gemini.icon, /^data:image\/png;base64,/);

  // Verify Setup server forwards path & icon into `/api/state` only when present
  const setup = await server(t, w, { detected: foundViaReg });
  const { json: apiState } = await call(setup);
  assert.equal(apiState.detect.apps.gemini.path, join(customDir, 'Antigravity.exe'));
  assert.match(apiState.detect.apps.gemini.icon, /^data:image\/png;base64,/);
  assert.equal(apiState.detect.apps.codex.installed, false);
  assert.equal(apiState.detect.apps.codex.icon, undefined);
});
