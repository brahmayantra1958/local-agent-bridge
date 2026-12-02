#!/usr/bin/env node
// agent-bridge Setup window server: one page on 127.0.0.1 and a fixed set of
// actions over the shared engine (installer/engine.mjs). Security boundary
// (docs/INSTALLER-GUI-20261119.md section 4):
//  - loopback only, on an OS-assigned port that is not a WHATWG Fetch bad port;
//  - a per-run 32-byte token, passed in the URL fragment and required as the
//    X-Setup-Token header of every API call (constant-time comparison);
//  - Host must be 127.0.0.1:<port> (421), and a POST needs the same Origin;
//  - fixed actions only: no path, command or argument is taken from the page;
//    bodies are at most 16 KB; every response is no-store, nosniff,
//    no-referrer and carries a strict CSP.
// A chat is messaged only by the selftest action. --rehearsal registers chats
// in memory and uses a fake transport, so no real chat is ever messaged.
import http from 'node:http';
import { readFile, writeFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS } from '../../src/protocol.mjs';
import { createBridge } from '../../src/index.mjs';
import { selfTest } from '../../src/join.mjs';
import * as engine from '../engine.mjs';

const PAGE = join(dirname(fileURLToPath(import.meta.url)), 'index.html');

// WHATWG Fetch "bad ports": a browser refuses to load these.
const BAD_PORTS = [1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104,
  109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531,
  532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080];
const BAD_PORT_SET = new Set(BAD_PORTS);
export const FETCH_FORBIDDEN_PORTS = Object.freeze([...BAD_PORTS]);
export const isFetchForbiddenPort = port => BAD_PORT_SET.has(Number(port));

export const BODY_LIMIT = 16 * 1024;
export const SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; "
    + "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
});
export const ACTIONS = Object.freeze(['install', 'retry', 'phase', 'selftest', 'toggle', 'update', 'reinstall', 'uninstall',
  'open-folder', 'open-link', 'close']);

const STATUS = { token: 403, host: 421, origin: 403, method: 405, 'not-found': 404, 'body-too-large': 413, 'invalid-json': 400,
  invalid: 400, 'not-now': 409, blocked: 409, 'needs-two-apps': 409, 'needs-confirmation': 409, locked: 409 };
const MESSAGES = { token: 'The setup token is missing or wrong.', host: 'Requests must use 127.0.0.1 and this port.',
  origin: 'Requests must come from the setup page.', method: 'This method is not allowed here.', 'not-found': 'Not found.',
  'body-too-large': 'Request bodies are limited to 16 KB.', 'invalid-json': 'The request body is not valid JSON.',
  invalid: 'The request is not valid.', 'not-now': 'This action is not available now.', blocked: 'Setup cannot install from here.',
  'needs-two-apps': 'agent-bridge needs two or more apps.', 'needs-confirmation': 'This change needs confirmation.',
  locked: 'Another setup is changing this installation.' };
const apiError = (code, message) => Object.assign(new Error(message ?? MESSAGES[code]), { apiCode: code });

// Rehearsal app detection unless --detect-file is given: two apps found, one missing.
const REHEARSAL_DETECTED = Object.freeze({ codex: { installed: true, version: '26.1.0' }, claude: { installed: true, version: '1.0.0' },
  gemini: { installed: false, version: null } });
const DEFAULT_TIMING = Object.freeze({ detectMs: 3000, registerDetectMs: 1500, metadataMs: 20000, rehearsalRegisterMs: 1500,
  rehearsalPongMs: 1000, okReturnMs: 1000, selftestTimeoutMs: 10 * 60000, idleMs: 90000, idleCheckMs: 5000 });
const names = apps => apps.map(app => engine.APP_NAMES[app]).join(', ');
const isAppList = value => Array.isArray(value) && value.every(app => AGENTS.includes(app)) && new Set(value).size === value.length;

function spawnDetached(command, args) {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => {});
  child.unref();
  return child.pid;
}

/** Opens a folder or an https link with the system handler. */
export function openTarget(target) {
  if (process.platform === 'win32') return spawnDetached('explorer.exe', [target]);
  return spawnDetached(process.platform === 'darwin' ? 'open' : 'xdg-open', [target]);
}

export function findEdge(env = process.env) {
  return [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean)
    .map(base => join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find(path => existsSync(path)) ?? null;
}

/** Edge flags for the Setup window. */
export const EDGE_WINDOW_FLAGS = Object.freeze(['--no-first-run', '--no-default-browser-check', '--disable-sync',
  '--disable-extensions', '--window-size=780,640']);

export function openSetupWindow(url, { profileDir, opener = openTarget } = {}) {
  const edge = process.platform === 'win32' ? findEdge() : null;
  if (edge) {
    const pid = spawnDetached(edge, [`--app=${url}`, `--user-data-dir=${profileDir}`, ...EDGE_WINDOW_FLAGS]);
    return `edge-app pid ${pid}`;
  }
  opener(url);
  return 'default browser';
}

export async function createSetupServer({ home, installRoot = engine.DEFAULT_INSTALL_ROOT, stateRoot, rehearsal = false,
  openWindow = false, profileDir, locale, detected, failOnce = false, opener = openTarget, timing: timingOverrides = {} } = {}) {
  if (rehearsal && (!home || !stateRoot)) throw new Error('Rehearsal needs explicit home and state root folders.');
  home = resolve(home ?? homedir());
  installRoot = resolve(installRoot);
  stateRoot = resolve(stateRoot ?? installRoot);
  profileDir = resolve(profileDir ?? join(stateRoot, '.bridge', 'setup-window'));
  locale = locale || Intl.DateTimeFormat().resolvedOptions().locale || 'ko-KR';
  const timing = { ...DEFAULT_TIMING, ...timingOverrides };
  const token = randomBytes(32).toString('base64url'), tokenBytes = Buffer.from(token);

  const state = { locale, version: await engine.packageVersion(installRoot), rehearsal: Boolean(rehearsal), installRoot, stateRoot,
    phase: 'select', detect: null, picks: [], run: null, log: [], register: null, manage: null, outcomes: {} };

  let port = 0, lastSeen = Date.now(), closing = false, inFlight = 0, actionChain = Promise.resolve();
  let runContext = null, runPromise = null, failOncePending = Boolean(failOnce), detectTimer = null, idleTimer = null;
  let detectSeq = 0, appliedSeq = 0, tracker = null, selftestPromise = null, rehearsalRoot = null;
  let metadata = detected ?? (rehearsal ? REHEARSAL_DETECTED : null), metadataAt = 0, metadataRefresh = null;
  const overlay = new Map();
  const pendingRegistrations = new Set(), timers = new Set();
  let resolveClosed;
  const closed = new Promise(done => { resolveClosed = done; });

  const later = (task, ms) => {
    const timer = setTimeout(() => { timers.delete(timer); task(); }, ms);
    timer.unref?.();
    timers.add(timer);
    return timer;
  };
  const cancel = timer => { if (timer) { clearTimeout(timer); timers.delete(timer); } };
  const log = text => {
    state.log.push(`${new Date().toTimeString().slice(0, 8)} ${text}`);
    if (state.log.length > 400) state.log.splice(0, state.log.length - 400);
  };
  const runActive = () => Boolean(state.run && !state.run.done && !state.run.failed);
  const takeFailOnce = () => { const value = failOncePending; failOncePending = false; return value; };

  async function appMetadata() {
    if (detected || rehearsal) return metadata;
    if (!metadata) { metadata = await engine.detectApps(home); metadataAt = Date.now(); return metadata; }
    if (!metadataRefresh && Date.now() - metadataAt > timing.metadataMs) {
      metadataRefresh = engine.detectApps(home).then(value => { metadata = value; }, () => {})
        .finally(() => { metadataAt = Date.now(); metadataRefresh = null; });
    }
    return metadata;
  }

  async function refreshDetect() {
    const seq = ++detectSeq;
    const next = await engine.detect({ home, installRoot, stateRoot, detected: await appMetadata() });
    for (const [app, chat] of overlay) if (!next.apps[app].registered) Object.assign(next.apps[app], { registered: true, chat: { ...chat } });
    if (seq > appliedSeq) { appliedSeq = seq; state.detect = next; }
    return state.detect;
  }

  let ticking = false;
  function scheduleDetect() {
    if (closing) return;
    cancel(detectTimer);
    detectTimer = later(async () => {
      ticking = true;
      try { await refreshDetect(); await checkSelftest(); }
      catch (error) { log('detection failed: ' + error.message); }
      finally { ticking = false; }
      scheduleDetect();
    }, state.phase === 'register' ? timing.registerDetectMs : timing.detectMs);
  }
  const rescheduleDetect = () => { if (!ticking) scheduleDetect(); };

  const buildManage = (notes = {}) => ({ apps: Object.fromEntries(AGENTS.map(app => [app, {
    on: state.detect.installedApps.includes(app), note: notes[app]?.note ?? null, error: notes[app]?.error ?? null }])) });

  function assertInstallable() {
    const { os, folder } = state.detect;
    if (!os.ok) throw apiError('blocked', `agent-bridge Setup needs Windows x64 (this PC: ${os.label}).`);
    if (folder.warn === 'temp') throw apiError('blocked', 'This is a temporary folder. Extract the ZIP to a regular folder and run Setup there.');
  }

  async function takeLock() {
    try { return await engine.acquireSetupLock(stateRoot); }
    catch (error) { throw error.code === 'locked' ? apiError('locked', error.message) : error; }
  }

  function onRunEvent(event) {
    if (event.type === 'start') log(`${event.step}: start`);
    else if (event.type === 'log') log(`${event.step}: ${event.message}`);
    else if (event.type === 'fail') log(`${event.step}: failed (${event.error.code}) ${event.error.message}`);
    else if (event.type === 'done') {
      log(`${event.step}: ok`);
      if (event.step === 's_skills' && runContext?.results.outcomes) state.outcomes = { ...runContext.results.outcomes };
    }
  }

  function startRun(lock) {
    const run = state.run, ctx = runContext;
    const promise = (async () => {
      try { await engine.runInstall(ctx, run, { onEvent: onRunEvent }); }
      catch (error) { run.failed = true; run.error = { code: 'failed', message: String(error?.message ?? error) }; }
      finally {
        await lock.release().catch(() => {});
        await refreshDetect().catch(() => {});
        if (run.done) log(`${run.kind}: finished`);
        if (runPromise === promise) runPromise = null;
      }
    })();
    runPromise = promise;
  }

  async function startManagedRun(kind) {
    const apps = [...state.detect.installedApps];
    if (apps.length < 2) throw apiError('needs-two-apps');
    assertInstallable();
    const ctx = engine.createInstallContext({ home, installRoot, stateRoot, apps, replace: kind === 'reinstall' ? apps : [],
      detected: await appMetadata(), kind });
    const lock = await takeLock();
    ctx.failOnce = takeFailOnce();
    Object.assign(state, { run: engine.createRun(kind), phase: 'install', outcomes: {}, log: [], register: null, manage: null });
    runContext = ctx;
    log(`${kind}: ${names(apps)}`);
    startRun(lock);
    return { phase: state.phase };
  }

  // ------------------------------------------------ registration (screen S3)

  function scheduleRehearsalRegistrations() {
    cancelRehearsalRegistrations();
    const waiting = (state.register?.apps ?? []).filter(app => !state.detect.apps[app].registered);
    waiting.forEach((app, index) => {
      const timer = later(() => {
        pendingRegistrations.delete(timer);
        if (state.phase !== 'register' || state.detect.apps[app].registered) return;
        const title = /^ko\b/i.test(locale) ? `시연 채팅 ${overlay.size + 1}` : `Rehearsal chat ${overlay.size + 1}`;
        overlay.set(app, { title });
        Object.assign(state.detect.apps[app], { registered: true, chat: { title } });
        log(`rehearsal: ${engine.APP_NAMES[app]} chat "${title}" registered in memory (no chat was contacted)`);
      }, timing.rehearsalRegisterMs * (index + 1));
      pendingRegistrations.add(timer);
    });
  }
  function cancelRehearsalRegistrations() {
    for (const timer of pendingRegistrations) cancel(timer);
    pendingRegistrations.clear();
  }

  function enterRegister(returnTo) {
    const apps = state.detect.installedApps.length ? [...state.detect.installedApps] : [...state.picks];
    Object.assign(state, { register: { apps, returnTo, test: null }, phase: 'register', run: null, manage: null });
    runContext = null;
    rescheduleDetect();
    if (rehearsal) scheduleRehearsalRegistrations();
  }

  function leaveRegister({ keepResult = false } = {}) {
    cancelRehearsalRegistrations();
    const returnTo = state.register?.returnTo ?? 'done';
    tracker = null;
    if (!(keepResult && returnTo === 'done')) state.register = null;
    state.phase = returnTo;
    if (returnTo === 'manage') state.manage = buildManage();
  }

  const rehearsalTransport = Object.fromEntries(AGENTS.map(app => [app,
    async () => ({ state: 'native-accepted', transport: 'setup-rehearsal' })]));

  async function simulatePong(bridge, pair, current) {
    try {
      await bridge.reply(pair.to, pair.messageId, { kind: 'pong', body: `PONG received by ${pair.to}` });
      log(`rehearsal: ${engine.APP_NAMES[pair.to]} answered ${engine.APP_NAMES[pair.from]}`);
    } catch (error) {
      log('rehearsal: pong failed: ' + error.message);
      const row = current.ids.get(pair.messageId);
      if (row?.state === 'sent') row.state = 'failed';
    }
    await checkSelftest().catch(() => {});
  }

  async function startSelftest() {
    const registered = AGENTS.filter(app => state.detect.apps[app].registered);
    if (registered.length < 2) throw apiError('needs-two-apps', 'Register chats of at least two apps first.');
    const test = { status: 'running', pairs: registered.flatMap((from, index) => registered.slice(index + 1)
      .map(to => ({ from, to, state: 'sent' }))) };
    state.register.test = test;
    const current = { test, register: state.register, root: null, ids: new Map(), seen: new Set(), startedAt: Date.now(), sending: true };
    tracker = current;
    log(`selftest: ${test.pairs.length} ping(s)${rehearsal ? ' through the rehearsal transport' : ''}`);
    selftestPromise = (async () => {
      try {
        let bridge;
        if (rehearsal) {
          rehearsalRoot ??= await mkdtemp(join(tmpdir(), 'agent-bridge-setup-rehearsal-'));
          await mkdir(join(rehearsalRoot, '.bridge'), { recursive: true });
          await writeFile(join(rehearsalRoot, '.bridge', 'config.json'), JSON.stringify({ version: 1, agents: Object.fromEntries(
            registered.map(app => [app, { ...(state.detect.apps[app].chat ?? {}) }])) }, null, 2) + '\n');
          bridge = createBridge({ root: rehearsalRoot, adapters: rehearsalTransport, inspectors: {} });
        } else bridge = createBridge({ root: stateRoot });
        current.root = bridge.root;
        const result = await selfTest(bridge);
        if (result.status !== 'sent') throw new Error(result.nextAction ?? 'selftest sent nothing');
        for (const pair of result.pairs) {
          const row = test.pairs.find(item => item.from === pair.from && item.to === pair.to);
          if (!row) continue;
          current.ids.set(pair.messageId, row);
          if (rehearsal) later(() => simulatePong(bridge, pair, current), timing.rehearsalPongMs);
          else if (pair.requiresAttention) row.state = 'failed';
        }
      } catch (error) {
        log('selftest failed: ' + error.message);
        for (const row of test.pairs) if (row.state === 'sent') row.state = 'failed';
      } finally {
        current.sending = false;
        await checkSelftest().catch(() => {});
        selftestPromise = null;
      }
    })();
  }

  async function checkSelftest() {
    const current = tracker;
    if (!current?.root || current.sending || current.test.status !== 'running') return;
    const directory = join(current.root, '.bridge', 'messages');
    let entries = [];
    try { entries = await readdir(directory); } catch { /* no message yet */ }
    for (const name of entries) {
      if (current.seen.has(name) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i.test(name)) continue;
      let message;
      try { message = JSON.parse(await readFile(join(directory, name), 'utf8')); } catch { continue; }
      current.seen.add(name);
      const row = typeof message?.replyTo === 'string' ? current.ids.get(message.replyTo) : undefined;
      if (row) row.state = 'answered';
    }
    if (tracker !== current || current.test.status !== 'running') return;
    const rows = current.test.pairs;
    if (Date.now() - current.startedAt > timing.selftestTimeoutMs) for (const row of rows) if (row.state === 'sent') row.state = 'failed';
    if (rows.every(row => row.state === 'answered')) {
      current.test.status = 'ok';
      log('selftest: every pair answered');
      later(() => { if (state.phase === 'register' && state.register === current.register) leaveRegister({ keepResult: true }); },
        timing.okReturnMs);
    } else if (!current.sending && !rows.some(row => row.state === 'sent')) {
      current.test.status = 'failed';
      log('selftest: not every pair answered');
    }
  }

  // ------------------------------------------------------------------ actions

  const actions = new Map(Object.entries({
    async install(body) {
      const { apps, replace = [] } = body;
      if (!isAppList(apps) || !isAppList(replace)) throw apiError('invalid', 'apps and replace must be lists of codex, claude, gemini.');
      if (state.phase !== 'select' || runActive()) throw apiError('not-now');
      if (apps.length < 2) throw apiError('needs-two-apps');
      await refreshDetect();
      assertInstallable();
      const unconsented = apps.filter(app => engine.CONSENT_STATES.includes(state.detect.apps[app].skill.state) && !replace.includes(app));
      if (unconsented.length) throw apiError('needs-confirmation', `Replacing the skill of ${names(unconsented)} needs consent.`);
      const ordered = AGENTS.filter(app => apps.includes(app));
      const ctx = engine.createInstallContext({ home, installRoot, stateRoot, apps: ordered, replace: replace.filter(app => ordered.includes(app)),
        detected: await appMetadata(), kind: 'install' });
      const lock = await takeLock();
      ctx.failOnce = takeFailOnce();
      Object.assign(state, { picks: ordered, outcomes: {}, log: [], register: null, manage: null, run: engine.createRun('install'), phase: 'install' });
      runContext = ctx;
      log(`install: ${names(ordered)}`);
      startRun(lock);
      return { phase: state.phase };
    },

    async retry() {
      if (state.phase !== 'install' || !state.run?.failed || !runContext) throw apiError('not-now');
      if (runPromise) await runPromise.catch(() => {});
      const lock = await takeLock();
      engine.prepareRetry(state.run);
      log(`${state.run.kind}: retry from ${state.run.steps[state.run.i].key}`);
      startRun(lock);
      return { phase: state.phase };
    },

    async phase(body) {
      const { to } = body;
      if (!['register', 'later', 'manage'].includes(to)) throw apiError('invalid', 'to must be register, later or manage.');
      if (to === 'register') {
        const installed = state.phase === 'install' && state.run?.done === true;
        if (!installed && state.phase !== 'done' && state.phase !== 'manage') throw apiError('not-now');
        const returnTo = state.phase === 'manage' || (installed && state.run.kind !== 'install') ? 'manage' : 'done';
        await refreshDetect();
        enterRegister(returnTo);
      } else if (to === 'later') {
        if (state.phase !== 'register') throw apiError('not-now');
        leaveRegister();
      } else {
        const run = state.run;
        if (state.phase !== 'install' || !run || run.kind === 'install' || runActive() || !(run.done || run.failed)) throw apiError('not-now');
        const apps = runContext?.apps ?? [];
        const failedApps = run.failed ? runContext?.results.error?.apps ?? apps : [];
        Object.assign(state, { run: null });
        runContext = null;
        await refreshDetect();
        state.manage = buildManage(Object.fromEntries(run.done ? apps.map(app => [app, { note: 'updated' }])
          : failedApps.map(app => [app, { note: 'error', error: run.error?.message ?? null }])));
        state.phase = 'manage';
      }
      return { phase: state.phase };
    },

    async selftest() {
      if (state.phase !== 'register' || !state.register || state.register.test?.status === 'running') throw apiError('not-now');
      await refreshDetect();
      await startSelftest();
      return { phase: state.phase };
    },

    async toggle(body) {
      const { app, on, replace } = body;
      if (!AGENTS.includes(app) || typeof on !== 'boolean' || (replace !== undefined && typeof replace !== 'boolean')) {
        throw apiError('invalid', 'app must be codex, claude or gemini; on and replace must be true or false.');
      }
      if (state.phase !== 'manage' || runActive()) throw apiError('not-now');
      await refreshDetect();
      const current = state.detect.installedApps;
      if (on === current.includes(app)) return { app, ...state.manage.apps[app] };
      if (on) {
        assertInstallable();
        if (engine.CONSENT_STATES.includes(state.detect.apps[app].skill.state) && replace !== true) {
          throw apiError('needs-confirmation', `Replacing the skill of ${engine.APP_NAMES[app]} needs consent.`);
        }
      } else if (current.length - 1 < 2) {
        throw apiError('needs-two-apps', 'agent-bridge needs two or more apps; uninstall removes it completely.');
      }
      const lock = await takeLock();
      let note = on ? 'added' : 'removed', error = null;
      try {
        const options = { home, installRoot, stateRoot, app, detected: await appMetadata() };
        if (on) await engine.addApp({ ...options, replace: replace === true });
        else await engine.removeApp(options);
        log(`${engine.APP_NAMES[app]}: ${note}`);
      } catch (failure) {
        if (failure.code === 'needs-two-apps') throw apiError('needs-two-apps', failure.message);
        note = 'error';
        error = String(failure?.message ?? failure);
        log(`${engine.APP_NAMES[app]}: ${on ? 'adding' : 'removing'} failed: ${error}`);
      } finally { await lock.release().catch(() => {}); }
      await refreshDetect();
      const notes = { ...state.manage?.apps, [app]: { note, error } };
      state.manage = buildManage(notes);
      return { app, ...state.manage.apps[app], ok: note !== 'error' };
    },

    async update() {
      if (state.phase !== 'manage' || runActive()) throw apiError('not-now');
      await refreshDetect();
      if (!state.detect.update.available) throw apiError('not-now', 'No update is available.');
      return startManagedRun('update');
    },

    async reinstall() {
      if (state.phase !== 'manage' || runActive()) throw apiError('not-now');
      await refreshDetect();
      return startManagedRun('reinstall');
    },

    async uninstall(body) {
      if (state.phase !== 'manage' || runActive()) throw apiError('not-now');
      if (body.confirm !== true) throw apiError('needs-confirmation', 'Uninstalling needs { "confirm": true }.');
      const lock = await takeLock();
      try {
        const result = await engine.uninstall({ home, installRoot, stateRoot, detected: await appMetadata() });
        log(`uninstall: skills removed for ${names(result.removed.map(item => item.app)) || 'no app'}; registration kept`);
      } catch (failure) {
        const error = String(failure?.message ?? failure);
        log('uninstall failed: ' + error);
        state.manage = buildManage(Object.fromEntries(state.detect.installedApps.map(app => [app, { note: 'error', error }])));
        return { ok: false, error, phase: state.phase };
      } finally { await lock.release().catch(() => {}); }
      await refreshDetect();
      Object.assign(state, { phase: 'select', manage: null, run: null, register: null, outcomes: {}, picks: engine.defaultPicks(state.detect) });
      runContext = null;
      return { phase: state.phase };
    },

    async 'open-folder'() {
      opener(installRoot);
      return { opened: true };
    },

    async 'open-link'(body) {
      if (!AGENTS.includes(body.app)) throw apiError('invalid', 'app must be codex, claude or gemini.');
      opener(engine.DOWNLOAD_LINKS[body.app]);
      return { opened: true };
    },

    async close() {
      return { closing: true };
    },
  }));

  const exclusive = task => {
    inFlight++;
    const result = actionChain.then(task).finally(() => { inFlight--; });
    actionChain = result.catch(() => {});
    return result;
  };

  // --------------------------------------------------------------------- HTTP

  function reply(response, status, body, type = 'application/json; charset=utf-8', extra = {}) {
    const payload = Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body);
    response.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(payload), ...SECURITY_HEADERS, ...extra });
    response.end(payload);
  }
  const fail = (response, code, message, extra) => reply(response, STATUS[code] ?? 400, { error: code, message: message ?? MESSAGES[code] },
    undefined, extra);

  function authorized(request) {
    const header = request.headers['x-setup-token'];
    if (typeof header !== 'string') return false;
    const bytes = Buffer.from(header);
    return bytes.length === tokenBytes.length && timingSafeEqual(bytes, tokenBytes);
  }

  function readBody(request) {
    return new Promise((done, failed) => {
      if (Number(request.headers['content-length']) > BODY_LIMIT) { request.resume(); failed(apiError('body-too-large')); return; }
      const chunks = [];
      let size = 0, settled = false;
      request.on('data', chunk => {
        if (settled) return;
        size += chunk.length;
        if (size > BODY_LIMIT) { settled = true; failed(apiError('body-too-large')); return; }
        chunks.push(chunk);
      });
      request.on('error', error => { if (!settled) { settled = true; failed(error); } });
      request.on('end', () => {
        if (settled) return;
        settled = true;
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (!text) { done({}); return; }
        let value;
        try { value = JSON.parse(text); } catch { failed(apiError('invalid-json')); return; }
        if (value === null || typeof value !== 'object' || Array.isArray(value)) failed(apiError('invalid', 'The request body must be a JSON object.'));
        else done(value);
      });
    });
  }

  async function handle(request, response) {
    const origin = `http://127.0.0.1:${port}`;
    if (request.headers.host !== `127.0.0.1:${port}`) return fail(response, 'host');
    const url = new URL(request.url ?? '/', origin);
    if (!url.pathname.startsWith('/api/')) {
      if (request.method !== 'GET') return fail(response, 'method');
      if (url.pathname !== '/' && url.pathname !== '/index.html') return fail(response, 'not-found');
      let page;
      try { page = await readFile(PAGE); } catch { return fail(response, 'not-found', 'The setup page is missing.'); }
      return reply(response, 200, page, 'text/html; charset=utf-8');
    }
    if (!authorized(request)) return fail(response, 'token');
    if (request.method === 'POST' && request.headers.origin !== origin) return fail(response, 'origin');
    lastSeen = Date.now();
    const name = url.pathname.slice('/api/'.length);
    if (name === 'state') return request.method === 'GET' ? reply(response, 200, state) : fail(response, 'method');
    const action = actions.get(name);
    if (!action) return fail(response, 'not-found');
    if (request.method !== 'POST') return fail(response, 'method');
    let body;
    try { body = await readBody(request); }
    catch (error) { return fail(response, error.apiCode ?? 'invalid-json', error.message, { Connection: 'close' }); }
    try {
      const result = await exclusive(() => action(body));
      if (name === 'close') response.once('finish', () => { setTimeout(() => { close().catch(() => {}); }, 300); });
      return reply(response, 200, { ok: true, ...result });
    } catch (error) {
      const code = error.apiCode ?? (STATUS[error.code] && !['token', 'host', 'origin', 'method'].includes(error.code) ? error.code : null);
      if (code) return fail(response, code, error.message);
      log(`${name}: unexpected error: ${error?.message ?? error}`);
      return reply(response, 500, { error: 'internal', message: String(error?.message ?? error) });
    }
  }

  const server = http.createServer((request, response) => {
    handle(request, response).catch(error => {
      if (!response.headersSent) reply(response, 500, { error: 'internal', message: String(error?.message ?? error) });
      else response.destroy();
    });
  });

  async function listen() {
    for (let attempt = 0; attempt < 32; attempt++) {
      await new Promise((done, failed) => {
        server.once('error', failed);
        server.listen(0, '127.0.0.1', () => { server.off('error', failed); done(); });
      });
      port = server.address().port;
      if (!isFetchForbiddenPort(port)) return;
      await new Promise(done => server.close(() => done()));
    }
    throw new Error('No usable loopback port.');
  }

  async function close() {
    if (closing) return closed;
    closing = true;
    clearInterval(idleTimer);
    cancel(detectTimer);
    cancelRehearsalRegistrations();
    if (runPromise) await runPromise.catch(() => {});
    if (selftestPromise) await Promise.race([selftestPromise, new Promise(done => setTimeout(done, 60000).unref())]);
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    tracker = null;
    await new Promise(done => { server.close(() => done()); server.closeAllConnections?.(); });
    if (rehearsalRoot) await rm(rehearsalRoot, { recursive: true, force: true }).catch(() => {});
    resolveClosed();
    return closed;
  }

  await refreshDetect();
  state.phase = engine.startPhase(state.detect, await engine.readReceipt(stateRoot));
  state.picks = engine.defaultPicks(state.detect);
  if (state.phase === 'manage') state.manage = buildManage();
  await listen();
  const origin = `http://127.0.0.1:${port}`, url = `${origin}/#t=${token}`;
  let window = 'none';
  if (openWindow) {
    try { window = typeof openWindow === 'function' ? String(await openWindow(url) ?? 'custom') : openSetupWindow(url, { profileDir, opener }); }
    catch (error) { window = 'failed: ' + error.message; }
  }
  log(`setup server ready${rehearsal ? ' (rehearsal: in-memory registrations, fake transport)' : ''}`);
  scheduleDetect();
  if (timing.idleMs > 0) {
    idleTimer = setInterval(() => {
      if (!runActive() && !inFlight && Date.now() - lastSeen > timing.idleMs) { log('idle: closing'); close(); }
    }, timing.idleCheckMs);
    idleTimer.unref?.();
  }

  return { port, origin, url, token, window, closed, close, getState: () => JSON.parse(JSON.stringify(state)) };
}

// ---------------------------------------------------------------------- CLI

const USAGE = `Usage: server.mjs [--home DIR] [--state-root DIR] [--no-window] [--profile DIR] [--locale TAG]
                 [--idle-ms MS] [--rehearsal] [--fail-once] [--detect-file JSON]`;

function parseArgs(argv) {
  const flags = new Set(['--no-window', '--rehearsal', '--fail-once', '--help']);
  const valued = new Set(['--home', '--state-root', '--profile', '--detect-file', '--locale', '--idle-ms']);
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (flags.has(arg)) options[arg.slice(2)] = true;
    else if (valued.has(arg) && argv[index + 1] !== undefined) options[arg.slice(2)] = argv[++index];
    else throw new Error('Unknown or incomplete argument: ' + arg + '\n' + USAGE);
  }
  return options;
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) { console.log(USAGE); return 0; }
  if (options.rehearsal && (!options.home || !options['state-root'])) {
    throw new Error('--rehearsal needs explicit --home and --state-root (use temporary folders).');
  }
  if (process.platform !== 'win32' && !options.home) throw new Error('agent-bridge Setup is for Windows.');
  const idleMs = options['idle-ms'] !== undefined ? Number(options['idle-ms']) : undefined;
  if (idleMs !== undefined && (!Number.isFinite(idleMs) || idleMs < 0)) throw new Error('--idle-ms must be a non-negative number.');
  const setup = await createSetupServer({ home: options.home, stateRoot: options['state-root'], rehearsal: options.rehearsal === true,
    openWindow: options['no-window'] !== true, profileDir: options.profile, locale: options.locale, failOnce: options['fail-once'] === true,
    detected: options['detect-file'] ? JSON.parse(await readFile(options['detect-file'], 'utf8')) : undefined,
    ...(idleMs !== undefined ? { timing: { idleMs } } : {}) });
  console.log(`READY ${setup.url}`);
  console.log(`WINDOW ${setup.window}`);
  console.log(`PHASE ${setup.getState().phase}${options.rehearsal ? ' (rehearsal)' : ''}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { setup.close(); });
  await setup.closed;
  return 0;
}

const isMain = (() => {
  try { return Boolean(process.argv[1]) && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase(); }
  catch { return false; }
})();
if (isMain) {
  main(process.argv.slice(2)).then(code => process.exit(code), error => {
    console.error(JSON.stringify({ error: error.message }));
    process.exit(1);
  });
}
