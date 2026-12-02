// Shared Setup steps for the console (setup.mjs) and the Setup window
// (gui/server.mjs): detection, the four-step install runner, the manage
// operations (add, remove, update/reinstall, uninstall), the install receipt
// and the setup lock. Detection reads metadata and files only. Nothing here
// starts an app, changes its permissions or sends a message. For Gemini, Setup
// configures the managed Agent Bridge Sidecar.
// Callers hold the setup lock (withSetupLock) around every writing operation.
import { readFile, writeFile, readdir, mkdir, access, copyFile, unlink, rename, rmdir, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir as systemTmpdir } from 'node:os';
import { join, resolve, dirname, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS } from '../src/protocol.mjs';
import { loadRoutingProfile, routingProfileForApps, DEFAULT_ROUTING_PROFILE } from '../src/routing.mjs';
import { ensureSourceBaseline } from '../src/incident-repair.mjs';
import { discoverInstalledApps } from './app-discovery.mjs';
import { SKILL_NAME, SKILL_MANIFEST, skillTargets, renderSkillFiles, planSkillInstall, applySkillInstall, listFiles, sha, findCustomBridgeSkill } from './skills.mjs';
import { installAntigravitySidecar, planAntigravitySidecar, removeAntigravitySidecar } from './antigravity-sidecar.mjs';

export const APPS = AGENTS;
export const APP_NAMES = Object.freeze({ codex: 'Codex (ChatGPT)', claude: 'Claude (Claude Code)', gemini: 'Gemini (Antigravity)' });
/** Names written into the rendered skill and the console messages. */
export const SKILL_LABELS = Object.freeze({ codex: 'Codex', claude: 'Claude', gemini: 'Antigravity(Gemini)' });
export const DOWNLOAD_LINKS = Object.freeze({ codex: 'https://openai.com/codex/', claude: 'https://claude.ai/download',
  gemini: 'https://antigravity.google/download' });
export const INSTALL_STEPS = Object.freeze(['s_prepare', 's_skills', 's_config', 's_receipt']);
export const DEFAULT_INSTALL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const RECEIPT_FILE = 'install-receipt.json';
export const LOCK_FILE = 'setup.lock';
export const REGISTER_PHRASE = '에이전트 브리지에 이 채팅을 등록해줘';
/** Skill states that replace another installation's or the user's files: they need consent. */
export const CONSENT_STATES = Object.freeze(['elsewhere', 'modified']);
const RUN_ERROR_CODES = new Set(['needs-confirmation', 'needs-two-apps', 'locked', 'blocked', 'failed']);

export const setupError = (code, message, details = {}) => Object.assign(new Error(message), { code, ...details });
const exists = path => access(path).then(() => true, () => false);
const psQuote = value => String(value).replaceAll("'", "''");
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const names = apps => apps.map(app => APP_NAMES[app]).join(', ');
const stampOf = date => date.toISOString().replace(/[:.]/g, '-');
const replaceFor = (replace, app) => replace === true || (Array.isArray(replace) && replace.includes(app));
const samePath = (left, right) => {
  const a = resolve(left), b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
};
const isInside = (child, parent) => {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

function assertApp(app) {
  if (!AGENTS.includes(app)) throw setupError('invalid', 'Unknown app: ' + app);
  return app;
}

async function readJson(path) {
  try { return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
const readJsonQuiet = path => readJson(path).catch(() => null);

/** Replace a JSON file atomically; a reader never sees half a file. */
async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID() + '.tmp';
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  for (let attempt = 0; ; attempt++) {
    try { await rename(temp, path); return; }
    catch (error) {
      // Windows can refuse a rename for a moment while a scanner holds the file.
      if (attempt < 4 && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) { await new Promise(done => setTimeout(done, 50)); continue; }
      await unlink(temp).catch(() => {});
      throw error;
    }
  }
}

const versions = new Map();
export function packageVersion(installRoot = DEFAULT_INSTALL_ROOT) {
  const key = resolve(installRoot);
  if (!versions.has(key)) versions.set(key, readJson(join(key, 'package.json'))
    .then(pkg => typeof pkg?.version === 'string' ? pkg.version : '0.0.0', () => '0.0.0'));
  return versions.get(key);
}

// ---------------------------------------------------------------- detection

/** Installed apps via multi-case location discovery (filesystem, Squirrel, MSIX,
 * Registry, Start Menu shortcuts, PATH) plus PE/MSIX/ICO icon extraction. */
export async function detectApps(home, options = {}) {
  return discoverInstalledApps({ home, ...options });
}

export function checkOs(platform = process.platform, arch = process.arch) {
  const name = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : platform;
  return { ok: platform === 'win32' && arch === 'x64', label: `${name} ${arch}` };
}

/** temp blocks installing (the skill would point into a folder Windows cleans);
 * downloads is only a warning. */
export function checkFolder(installRoot, { home, tmpdir = systemTmpdir() } = {}) {
  const path = resolve(installRoot);
  const temps = [tmpdir, process.env.TEMP, process.env.TMP, home && join(home, 'AppData', 'Local', 'Temp')].filter(Boolean);
  const warn = temps.some(dir => isInside(path, dir)) ? 'temp' : /(^|[\\/])downloads([\\/]|$)/i.test(path) ? 'downloads' : null;
  return { path, warn };
}

/** The `$bridgeRoot = '...'` line of an installed SKILL.md (PowerShell quoting). */
export function parseBridgeRoot(text) {
  const match = /^[ \t]*\$bridgeRoot[ \t]*=[ \t]*'((?:[^']|'')*)'[ \t]*\r?$/m.exec(text ?? '');
  return match ? match[1].replaceAll("''", "'") : null;
}

const manifestFiles = manifest => manifest?.skill === SKILL_NAME && object(manifest.files) ? manifest.files : null;

/** none | here | elsewhere (root: that folder) | modified, from the app's
 * skills folder: the manifest, the files on disk and SKILL.md's $bridgeRoot. */
export async function inspectSkill({ home, app, stateRoot }) {
  const target = skillTargets(home)[assertApp(app)], destination = join(target, SKILL_NAME);
  let files = [];
  try { files = await listFiles(destination); }
  catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
  if (!files.length) {
    const customSkill = await findCustomBridgeSkill(target);
    if (customSkill) {
      const text = await readFile(join(target, customSkill, 'SKILL.md'), 'utf8').catch(() => '');
      const root = parseBridgeRoot(text);
      return { state: root && samePath(root, stateRoot) ? 'here' : 'elsewhere', root, customSkill };
    }
    return { state: 'none', root: null };
  }
  const managed = manifestFiles(await readJsonQuiet(join(target, SKILL_MANIFEST)));
  if (!managed) return { state: 'modified', root: null };
  const listed = Object.keys(managed).sort();
  if (listed.length !== files.length || listed.some((file, index) => file !== files[index])) return { state: 'modified', root: null };
  for (const file of files) if (sha(await readFile(join(destination, file))) !== managed[file]) return { state: 'modified', root: null };
  const root = files.includes('SKILL.md') ? parseBridgeRoot(await readFile(join(destination, 'SKILL.md'), 'utf8')) : null;
  return { state: root && samePath(root, stateRoot) ? 'here' : 'elsewhere', root };
}

export const readRegistration = async stateRoot => {
  const value = await readJsonQuiet(join(stateRoot, '.bridge', 'config.json'));
  return object(value) ? value : null;
};
export const registeredApps = async stateRoot => {
  const settings = await readRegistration(stateRoot);
  return AGENTS.filter(app => settings?.agents?.[app]);
};
/** A registered chat: its title when the registration recorded one. */
export const chatOf = entry => typeof entry?.title === 'string' && entry.title.trim() ? { title: entry.title.slice(0, 200) } : {};

export async function detect({ home, installRoot = DEFAULT_INSTALL_ROOT, stateRoot, platform = process.platform, arch = process.arch,
  detected, tmpdir, node = process.execPath, nodeVersion = process.version } = {}) {
  home = resolve(home ?? homedir());
  installRoot = resolve(installRoot);
  stateRoot = resolve(stateRoot ?? installRoot);
  const [metadata, registration, receipt] = await Promise.all([detected ?? detectApps(home), readRegistration(stateRoot), readReceipt(stateRoot)]);
  const apps = {};
  for (const app of AGENTS) {
    const skill = await inspectSkill({ home, app, stateRoot }).catch(() => ({ state: 'modified', root: null }));
    const entry = registration?.agents?.[app];
    const appMeta = metadata?.[app];
    apps[app] = { installed: appMeta?.installed === true,
      version: typeof appMeta?.version === 'string' ? appMeta.version : null,
      ...(typeof appMeta?.path === 'string' && appMeta.path ? { path: appMeta.path } : {}),
      ...(typeof appMeta?.icon === 'string' && appMeta.icon.startsWith('data:image/') ? { icon: appMeta.icon } : {}),
      skill, registered: Boolean(entry), chat: entry ? chatOf(entry) : null };
  }
  return { os: checkOs(platform, arch), folder: checkFolder(installRoot, { home, tmpdir }), node: { version: nodeVersion }, apps,
    installedApps: currentApps(receipt), update: await checkUpdate({ home, installRoot, stateRoot, receipt, node }) };
}

/** Found apps whose skill is absent or already ours: the window's preselection. */
export const defaultPicks = detection => AGENTS.filter(app => detection.apps[app].installed
  && ['none', 'here'].includes(detection.apps[app].skill.state));

/** The window opens on the manage screen when this folder has an installation. */
export const startPhase = (detection, receipt) => receipt?.status === 'INSTALLED'
  && AGENTS.some(app => detection.apps[app].skill.state === 'here') ? 'manage' : 'select';

// ------------------------------------------------------------------ receipt

export const receiptPath = stateRoot => join(stateRoot, '.bridge', RECEIPT_FILE);
export const readReceipt = stateRoot => readJsonQuiet(receiptPath(stateRoot));
export async function writeReceipt(stateRoot, value) { await writeJsonAtomic(receiptPath(stateRoot), value); return value; }

/** The apps this installation manages (receipt `apps`; `selected` in older receipts). */
export function currentApps(receipt) {
  if (receipt?.status !== 'INSTALLED') return [];
  const list = Array.isArray(receipt.apps) ? receipt.apps : Array.isArray(receipt.selected) ? receipt.selected : [];
  return AGENTS.filter(app => list.includes(app));
}

/** Receipt fields shared by every outcome. `version` is the package version
 * (update detection compares it); `format` marks this receipt layout. */
export async function receiptBase({ installRoot = DEFAULT_INSTALL_ROOT, stateRoot, detected = null, apps, at = new Date(),
  node = process.execPath, nodeVersion = process.version, kind }) {
  return { version: await packageVersion(installRoot), format: 2, at: at.toISOString(), ...(kind ? { kind } : {}),
    installRoot: resolve(installRoot), stateRoot: resolve(stateRoot), node, nodeVersion, detected, selected: apps, apps };
}

/** Creates `.bridge/config.json` only when it is missing; never edits one. */
export async function ensureConfig(stateRoot) {
  const path = join(stateRoot, '.bridge', 'config.json');
  if (await exists(path)) return false;
  await mkdir(dirname(path), { recursive: true });
  try { await writeFile(path, JSON.stringify({ version: 1, agents: {} }, null, 2) + '\n', { flag: 'wx' }); return true; }
  catch (error) { if (error.code === 'EEXIST') return false; throw error; }
}

// ------------------------------------------------------------- skill render

export function rolesTable(profile) {
  const name = { logic: '논리·코딩', backend: '백엔드', analysis: '분석', coordination: '조율', supervision: '감독·검토',
    writing: '글쓰기', revision: '개고·다듬기' };
  return ['| task-type | 하는 일 | 맡는 앱 |', '|---|---|---|', ...profile.routes.map(route =>
    `| \`${route.taskType}\` | ${name[route.taskType] ?? route.taskType} | ${SKILL_LABELS[route.app]}${route.reassignedFrom ? ` (원래 ${SKILL_LABELS[route.reassignedFrom]})` : ''} |`)].join('\n');
}

export function missingNotes(apps) {
  const notes = [];
  if (!apps.includes('codex')) notes.push('Codex가 없어 논리·코딩·분석은 다른 앱이 맡는다. 닫힌 Claude 채팅을 자동으로 다시 여는 기능도 쓸 수 없다. 메시지는 대기했다가 그 채팅을 다시 열면 전달된다.');
  if (!apps.includes('claude')) notes.push('Claude가 없어 조율·감독은 Codex가 맡는다.');
  if (!apps.includes('gemini')) notes.push('Antigravity가 없어 글쓰기·개고는 Claude(없으면 Codex)가 맡는다.');
  return notes.length ? notes.map(note => '- ' + note).join('\n') : '- 세 앱이 모두 연결되어 기본 분업을 그대로 쓴다.';
}

export function joinCommand(stateRoot, app, { installRoot = DEFAULT_INSTALL_ROOT, node = process.execPath } = {}) {
  return `& '${psQuote(node)}' '${psQuote(join(installRoot, 'bin', 'agent-bridge.mjs'))}' join --root '${psQuote(stateRoot)}' --agent ${app}`;
}

/** The skill rendered for this app set, node, CLI and registration folder. */
export async function renderSkills({ installRoot = DEFAULT_INSTALL_ROOT, stateRoot, apps, node = process.execPath }) {
  const profile = routingProfileForApps(await loadRoutingProfile(DEFAULT_ROUTING_PROFILE), apps);
  const cli = join(installRoot, 'bin', 'agent-bridge.mjs');
  const files = await renderSkillFiles(join(installRoot, 'installer', 'skill-template'), { apps, vars: {
    APPS: apps.map(app => SKILL_LABELS[app]).join(', '), NODE_PS: psQuote(node), CLI_PS: psQuote(cli),
    ROOT_PS: psQuote(stateRoot), ROLES: rolesTable(profile), MISSING: missingNotes(apps) } });
  return { files, profile };
}

/** Read-only plan per app. `replace` is true (all apps) or a list of apps. */
export async function planSkills({ home, apps, files, replace = false }) {
  const targets = skillTargets(home), plans = [];
  for (const app of apps) plans.push({ app, ...await planSkillInstall({ target: targets[app], files, replace: replaceFor(replace, app) }) });
  return plans;
}
export const conflictsOf = plans => plans.flatMap(plan => plan.conflicts.map(conflict => ({ app: plan.app, target: plan.destination, ...conflict })));

/** Update when the receipt's package version differs from this package, or the
 * skill rendered now differs from an installed app's manifest. */
export async function checkUpdate({ home, installRoot = DEFAULT_INSTALL_ROOT, stateRoot, receipt, node = process.execPath }) {
  if (receipt === undefined) receipt = await readReceipt(stateRoot);
  const to = await packageVersion(installRoot);
  const from = typeof receipt?.version === 'string' ? receipt.version : null;
  const apps = currentApps(receipt);
  if (apps.length < 2) return { available: false, from, to };
  if (from !== to) return { available: true, from, to };
  if (apps.includes('gemini')) {
    const sidecar = await planAntigravitySidecar({ home, installRoot, node }).catch(() => null);
    if (!sidecar?.ready) return { available: true, from, to };
  }
  try {
    const { files } = await renderSkills({ installRoot, stateRoot, apps, node });
    const wanted = [...files].map(([file, content]) => [file, sha(content)]);
    for (const app of apps) {
      const target = skillTargets(home)[app];
      const managed = manifestFiles(await readJsonQuiet(join(target, SKILL_MANIFEST)));
      if (!managed && await findCustomBridgeSkill(target)) continue;
      if (!managed || Object.keys(managed).length !== wanted.length || wanted.some(([file, hash]) => managed[file] !== hash)) {
        return { available: true, from, to };
      }
    }
  } catch { /* An unreadable template is reported by the install step, not here. */ }
  return { available: false, from, to };
}

// ------------------------------------------------------------------ backups

async function freshBackupDir(stateRoot, stamp, suffix) {
  const base = join(stateRoot, '.bridge', 'skill-backups', suffix ? `${stamp}-${suffix}` : stamp);
  let path = base;
  for (let index = 2; await exists(path); index++) path = `${base}-${index}`;
  return path;
}

/** Undo applySkillInstall for plans that already succeeded (another app failed later). */
async function rollbackApplied(applied) {
  for (const { plan, backupDir } of applied.reverse()) {
    const copyOf = path => join(backupDir, relative(plan.target, path));
    for (const { file, before } of plan.changes) {
      const path = join(plan.destination, file);
      if (before === null) await unlink(path).catch(() => {});
      else await copyFile(copyOf(path), path).catch(() => {});
    }
    for (const file of plan.removals) {
      const path = join(plan.destination, file);
      await mkdir(dirname(path), { recursive: true }).catch(() => {});
      await copyFile(copyOf(path), path).catch(() => {});
    }
    if (await exists(copyOf(plan.manifestPath))) await copyFile(copyOf(plan.manifestPath), plan.manifestPath).catch(() => {});
    else await unlink(plan.manifestPath).catch(() => {});
  }
}

/** A manifest key must stay inside the skill folder: no absolute path, drive or `..`. */
function managedPath(destination, file) {
  if (typeof file !== 'string' || !file || isAbsolute(file) || /[\\:]/.test(file)) return null;
  const parts = file.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return null;
  const path = join(destination, ...parts);
  return resolve(path).startsWith(resolve(destination) + sep) ? path : null;
}

async function pruneEmptyDirectories(directory) {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) if (entry.isDirectory()) await pruneEmptyDirectories(join(directory, entry.name));
  await rmdir(directory).catch(() => {});
}

/** Back up and delete the files the manifest lists, then the manifest. Files the
 * installer did not write stay. Returns restore() for a later rollback. */
export async function removeManagedSkill({ home, app, backupDir }) {
  const target = skillTargets(home)[assertApp(app)], destination = join(target, SKILL_NAME), manifestPath = join(target, SKILL_MANIFEST);
  const managed = manifestFiles(await readJsonQuiet(manifestPath));
  if (!managed) return { app, removed: 0, manifest: false, skipped: 'unmanaged', backupDir: null, restore: async () => {} };
  const moved = [];
  const restore = async () => {
    for (const { path, copy } of [...moved].reverse()) {
      await mkdir(dirname(path), { recursive: true }).catch(() => {});
      await copyFile(copy, path).catch(() => {});
    }
  };
  const move = async path => {
    const copy = join(backupDir, relative(target, path));
    await mkdir(dirname(copy), { recursive: true });
    await copyFile(path, copy);
    await unlink(path);
    moved.push({ path, copy });
  };
  try {
    for (const file of Object.keys(managed)) {
      const path = managedPath(destination, file);
      if (path && await exists(path)) await move(path);
    }
    const files = moved.length;
    await move(manifestPath);
    await pruneEmptyDirectories(destination);
    return { app, removed: files, manifest: true, backupDir, restore };
  } catch (error) {
    await restore();
    throw error;
  }
}

// -------------------------------------------------------------- step runner

export function createInstallContext({ home, installRoot = DEFAULT_INSTALL_ROOT, stateRoot, apps, replace = [], consent = 'state',
  detected = null, node = process.execPath, nodeVersion = process.version, kind = 'install', now = () => new Date(), failOnce = false }) {
  if (!home || !stateRoot) throw new Error('home and stateRoot are required');
  if (!Array.isArray(apps) || apps.some(app => !AGENTS.includes(app))) throw setupError('invalid', 'apps must be codex, claude or gemini');
  return { home: resolve(home), installRoot: resolve(installRoot), stateRoot: resolve(stateRoot), apps: AGENTS.filter(app => apps.includes(app)),
    // consent 'state': apps whose skill is elsewhere or modified need consent (window).
    // consent 'plan': only planner conflicts count; replace=true replaces all (console).
    replace, consent, detected, node, nodeVersion, kind, now, failOnce, results: {} };
}

export const createRun = (kind = 'install') => ({ kind, steps: INSTALL_STEPS.map(key => ({ key, status: 'wait' })),
  i: 0, pct: 0, failed: false, done: false, error: null });

/** Read-only: refuses (and changes nothing) when an app needs consent or a file conflicts. */
async function checkInstallable(ctx) {
  const states = {};
  for (const app of ctx.apps) states[app] = await inspectSkill({ home: ctx.home, app, stateRoot: ctx.stateRoot });
  if (ctx.consent === 'state') {
    const unconsented = ctx.apps.filter(app => CONSENT_STATES.includes(states[app].state) && !replaceFor(ctx.replace, app));
    if (unconsented.length) {
      throw setupError('needs-confirmation', `${names(unconsented)}: the skill folder holds another installation's or edited files. `
        + 'Nothing was changed; replacing it needs consent (the old files are backed up first).', { apps: unconsented });
    }
  }
  const plans = await planSkills({ home: ctx.home, apps: ctx.apps, files: ctx.results.files, replace: ctx.replace });
  const conflicts = conflictsOf(plans);
  if (conflicts.length) {
    const apps = AGENTS.filter(app => conflicts.some(conflict => conflict.app === app));
    throw setupError('needs-confirmation', `${names(apps)}: existing skill files conflict. Nothing was changed.`, { apps, conflicts });
  }
  if (ctx.apps.includes('gemini')) await planAntigravitySidecar(ctx);
  return { plans, states };
}

const STEPS = {
  async s_prepare(ctx, log) {
    if (ctx.apps.length < 2) throw setupError('needs-two-apps', 'agent-bridge connects two or more different apps.');
    const { files, profile } = await renderSkills(ctx);
    ctx.results.files = files;
    ctx.results.profile = profile;
    log(`skill rendered for ${names(ctx.apps)} (${files.size} files, routing ${profile.profileId})`);
  },
  async s_skills(ctx, log) {
    if (ctx.failOnce) {
      ctx.failOnce = false;
      throw setupError('failed', 'Simulated failure (--fail-once) before any skill file was written. Retry continues from this step.');
    }
    const { plans, states } = await checkInstallable(ctx);
    const backupRoot = await freshBackupDir(ctx.stateRoot, stampOf(ctx.now()));
    const applied = [], installed = [], outcomes = {};
    try {
      for (const plan of plans) {
        const backupDir = join(backupRoot, plan.app);
        const result = await applySkillInstall(plan, ctx.results.files, { backupDir, now: ctx.now });
        applied.push({ plan, backupDir });
        const count = Object.keys(result.files).length;
        installed.push({ app: plan.app, target: plan.destination, written: result.written, removed: result.removed, files: count });
        const code = !result.written && !result.removed ? 'same' : CONSENT_STATES.includes(states[plan.app]?.state) ? 'replace' : 'add';
        outcomes[plan.app] = { code, files: count };
        log(`${APP_NAMES[plan.app]}: ${code} (${result.written} written, ${result.removed} removed) -> ${plan.destination}`);
      }
      if (ctx.apps.includes('gemini')) {
        ctx.results.antigravitySidecar = await installAntigravitySidecar(ctx);
        if (ctx.results.antigravitySidecar.changed) log('Antigravity Agent Bridge Sidecar enabled.');
      }
    } catch (error) {
      await rollbackApplied(applied);
      throw error;
    }
    ctx.results.installed = installed;
    ctx.results.outcomes = outcomes;
    ctx.results.backupDir = backupRoot;
  },
  async s_config(ctx, log) {
    ctx.results.configCreated = await ensureConfig(ctx.stateRoot);
    log(ctx.results.configCreated ? 'registration file created (.bridge/config.json)' : 'registration file kept as it is');
  },
  async s_receipt(ctx, log) {
    const { stateRoot, apps } = ctx;
    await ensureSourceBaseline({ codeRoot: ctx.installRoot, stateRoot, now: ctx.now }).catch(() => {});
    const registered = await registeredApps(stateRoot);
    const next = apps.map(app => ({ app, say: REGISTER_PHRASE, command: joinCommand(stateRoot, app, ctx) }));
    const receipt = { ...await receiptBase({ installRoot: ctx.installRoot, stateRoot, detected: ctx.detected, apps, at: ctx.now(),
      node: ctx.node, nodeVersion: ctx.nodeVersion, kind: ctx.kind }),
      status: 'INSTALLED', skill: SKILL_NAME, skills: ctx.results.installed, configCreated: ctx.results.configCreated, registered,
      roles: ctx.results.profile.routes.map(route => ({ taskType: route.taskType, app: route.app })), next };
    await writeReceipt(stateRoot, receipt);
    Object.assign(ctx.results, { receipt, registered, next });
    log('install receipt written (.bridge/install-receipt.json)');
  },
};

/** Runs from run.i, so a failed run resumes at the step that failed and reuses
 * the earlier steps' results kept in ctx. Events: start, log, done, fail. */
export async function runInstall(ctx, run, { onEvent = () => {} } = {}) {
  const emit = event => { try { onEvent(event); } catch { /* A listener never breaks a step. */ } };
  run.failed = false;
  run.error = null;
  for (; run.i < run.steps.length; run.i++) {
    const step = run.steps[run.i];
    step.status = 'run';
    run.pct = Math.round(((run.i + 0.4) / run.steps.length) * 100);
    emit({ type: 'start', step: step.key });
    try { await STEPS[step.key](ctx, message => emit({ type: 'log', step: step.key, message })); }
    catch (error) {
      ctx.results.error = error;
      step.status = 'err';
      run.failed = true;
      run.error = { code: RUN_ERROR_CODES.has(error.code) ? error.code : 'failed', message: String(error?.message ?? error) };
      emit({ type: 'fail', step: step.key, error: run.error });
      return run;
    }
    step.status = 'ok';
    run.pct = Math.round(((run.i + 1) / run.steps.length) * 100);
    emit({ type: 'done', step: step.key });
  }
  run.done = true;
  run.pct = 100;
  return run;
}

/** Ready a failed run to resume at the failed step. */
export function prepareRetry(run) {
  if (!run?.failed) throw setupError('not-now', 'Only a failed run can be retried.');
  run.failed = false;
  run.error = null;
  run.steps[run.i].status = 'wait';
  return run;
}

/** All (remaining) steps without screen bookkeeping; throws the failing step's error. */
export async function runAllSteps(ctx, { from = 0, onEvent } = {}) {
  const run = createRun(ctx.kind);
  for (let index = 0; index < from; index++) run.steps[index].status = 'ok';
  run.i = from;
  await runInstall(ctx, run, { onEvent });
  if (run.failed) throw ctx.results.error;
  return ctx.results;
}

// ---------------------------------------------------------- manage actions

/** Adds an app: the skill is rendered again for the new app set and only the
 * files whose content changes are written (every app's list and roles change). */
export async function addApp({ home, installRoot, stateRoot, app, replace = false, detected, node, now } = {}) {
  assertApp(app);
  const current = currentApps(await readReceipt(stateRoot));
  if (current.includes(app)) return { changed: false, apps: current };
  const apps = AGENTS.filter(item => current.includes(item) || item === app);
  const ctx = createInstallContext({ home, installRoot, stateRoot, apps, replace: replace ? [app] : [], detected, node, kind: 'add', now });
  await runAllSteps(ctx);
  return { changed: true, apps, outcomes: ctx.results.outcomes };
}

/** Removes an app: its managed skill files are backed up and deleted, and the
 * remaining apps get the skill rendered for the smaller set. A skill that now
 * belongs to another installation folder (elsewhere) is left alone. */
export async function removeApp({ home, installRoot, stateRoot, app, detected, node, now = () => new Date() } = {}) {
  assertApp(app);
  const current = currentApps(await readReceipt(stateRoot));
  if (!current.includes(app)) return { changed: false, apps: current };
  const apps = current.filter(item => item !== app);
  if (apps.length < 2) throw setupError('needs-two-apps', 'agent-bridge needs two or more apps; uninstall removes it completely.');
  const ctx = createInstallContext({ home, installRoot, stateRoot, apps, detected, node, kind: 'remove', now });
  // The remaining apps are rendered and checked first, so a refusal removes nothing.
  await STEPS.s_prepare(ctx, () => {});
  await checkInstallable(ctx);
  const skill = await inspectSkill({ home: ctx.home, app, stateRoot: ctx.stateRoot });
  let sidecarRemoval, removal;
  try {
    if (app === 'gemini') sidecarRemoval = await removeAntigravitySidecar(ctx);
    if (skill.state !== 'elsewhere') {
      removal = await removeManagedSkill({ home: ctx.home, app,
        backupDir: join(await freshBackupDir(ctx.stateRoot, stampOf(now()), 'remove'), app) });
    }
    await runAllSteps(ctx, { from: 1 });
  } catch (error) {
    await removal?.restore();
    await sidecarRemoval?.restore();
    throw error;
  }
  return { changed: true, apps, removed: removal?.removed ?? 0, backupDir: removal?.backupDir ?? null };
}

/** Backs up and removes every skill this installation installed. Registration,
 * messages and the rest of `.bridge/` stay; the receipt records the removal. */
export async function uninstall({ home, installRoot = DEFAULT_INSTALL_ROOT, stateRoot, detected, node = process.execPath,
  nodeVersion = process.version, now = () => new Date() } = {}) {
  const receipt = await readReceipt(stateRoot), current = currentApps(receipt);
  const targets = [];
  for (const app of AGENTS) {
    const skill = await inspectSkill({ home, app, stateRoot }).catch(() => ({ state: 'modified' }));
    if (skill.state !== 'elsewhere' && (skill.state === 'here' || current.includes(app))) targets.push(app);
  }
  const at = now(), backupRoot = await freshBackupDir(stateRoot, stampOf(at), 'uninstall'), removals = [];
  let sidecarRemoval;
  let removed;
  try {
    sidecarRemoval = await removeAntigravitySidecar({ home, installRoot, node });
    for (const app of targets) removals.push(await removeManagedSkill({ home, app, backupDir: join(backupRoot, app) }));
    removed = removals.filter(removal => removal.manifest).map(removal => ({ app: removal.app, files: removal.removed }));
    await writeReceipt(stateRoot, { ...await receiptBase({ installRoot, stateRoot, detected: detected ?? receipt?.detected ?? null, apps: [],
      at, node, nodeVersion, kind: 'uninstall' }), status: 'UNINSTALLED', skill: SKILL_NAME, previousApps: current, removed,
      backupDir: removed.length ? backupRoot : null });
  } catch (error) {
    for (const removal of removals.reverse()) await removal.restore();
    await sidecarRemoval?.restore();
    throw error;
  }
  return { removed, backupDir: removed.length ? backupRoot : null };
}

// --------------------------------------------------------------------- lock

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

/** `.bridge/setup.lock` holds the PID of the setup that is changing this
 * installation. A live holder refuses (code `locked`); a dead PID's lock, or an
 * unreadable lock older than ten seconds, is removed. */
export async function acquireSetupLock(stateRoot, { pid = process.pid, isAlive = pidAlive, now = () => new Date() } = {}) {
  const directory = join(resolve(stateRoot), '.bridge'), path = join(directory, LOCK_FILE), token = randomUUID();
  await mkdir(directory, { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await writeFile(path, JSON.stringify({ version: 1, pid, token, at: now().toISOString() }) + '\n', { flag: 'wx' });
      return { path, pid, token, release: () => releaseSetupLock(path, token) };
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const holder = await readJsonQuiet(path);
    if (Number.isSafeInteger(holder?.pid)) {
      if (isAlive(holder.pid)) throw setupError('locked', `Another setup (PID ${holder.pid}) is changing this installation.`, { pid: holder.pid });
    } else {
      const info = await stat(path).catch(() => null);
      if (info && Date.now() - info.mtimeMs < 10000) throw setupError('locked', 'Another setup is changing this installation.');
    }
    await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  throw setupError('locked', 'The setup lock could not be taken.');
}

async function releaseSetupLock(path, token) {
  if ((await readJsonQuiet(path))?.token === token) await unlink(path).catch(() => {});
}

export async function withSetupLock(stateRoot, operation, options) {
  const lock = await acquireSetupLock(stateRoot, options);
  try { return await operation(lock); }
  finally { await lock.release(); }
}
