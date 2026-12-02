import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, utimes, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  createBridge,
  sanitizeReportText,
  findPersonalLeaks,
  assertCleanReportText,
  createUnifiedDiff,
  applyUnifiedDiffToTree,
  ensureSourceBaseline,
  restoreSourceBaseline,
  collectLocalFixChanges,
  recordIncident,
  listIncidents,
  repairBridge,
  configureReporting,
  submitErrorReport,
  listIncomingReports,
  intakeErrorReport,
} from '../src/index.mjs';

const execFileP = promisify(execFile);
const CLI = fileURLToPath(new URL('../bin/agent-bridge.mjs', import.meta.url));
const exists = path => access(path).then(() => true, () => false);

async function makeTemp(t, prefix = 'agent-bridge-report-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function git(cwd, ...args) {
  const { stdout } = await execFileP('git', cwd ? ['-C', cwd, ...args] : args, {
    windowsHide: true,
    timeout: 20000,
    encoding: 'utf8',
  });
  return stdout.replace(/[\r\n]+$/, '');
}

function runCli(...args) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CLI, ...args], { windowsHide: true, timeout: 30000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') return reject(error);
      try {
        resolve({
          exitCode: error?.code ?? 0,
          stdout,
          stderr,
          result: stdout.trim() ? JSON.parse(stdout) : null,
          errorObj: stderr.trim() ? JSON.parse(stderr) : null,
        });
      } catch (parseErr) {
        reject(new Error(`CLI JSON parse failed: ${parseErr.message}\nstdout: ${stdout}\nstderr: ${stderr}`));
      }
    });
  });
}

test('sanitizer strips personal paths, tokens, pipes, UUIDs and emails while keeping incident IDs', () => {
  const fakeHome = 'C:\\Users\\SecretPerson';
  const fakeRoot = 'C:\\Users\\SecretPerson\\Downloads\\local-agent-bridge';
  const raw = [
    'Incident inc-20261127-a1b2c3d4e5f6 failed at file:///C:/Users/SecretPerson/Downloads/local-agent-bridge/src/adapters/codex.mjs:42:9',
    'Raw path: C:\\Users\\SecretPerson\\AppData\\Roaming and C:\\\\Users\\\\SecretPerson\\\\.claude',
    'Other POSIX: /Users/macuser/.claude/sessions and /home/linuxdev/work',
    'Pipe: \\\\.\\pipe\\codex-app-tools-987654abcdef and session local_12345678-1234-4234-8234-1234567890ab',
    'Thread 87654321-4321-4321-8321-ba0987654321 mail alice.dev@example.com',
    `Auth: ${'ghp_'}${'1234567890abcdefghijklmnopqrstuvwx'} Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 https://myuser:mypass@github.com/org/repo.git`,
    'JSON: {"senderToken":"super-secret-value-1234567890","csrfToken":"csrf-999"}',
  ].join('\n');

  const cleaned = sanitizeReportText(raw, { home: fakeHome, root: fakeRoot, codeRoot: fakeRoot, username: 'SecretPerson' });
  assert.match(cleaned, /inc-20261127-a1b2c3d4e5f6/);
  assert.match(cleaned, /file:\/\/\/<BRIDGE_ROOT>\/src\/adapters\/codex\.mjs:42:9/);
  assert.equal(cleaned.includes('SecretPerson'), false);
  assert.equal(cleaned.includes('macuser'), false);
  assert.equal(cleaned.includes('linuxdev'), false);
  assert.equal(cleaned.includes('ghp_'), false);
  assert.equal(cleaned.includes('mypass'), false);
  assert.equal(cleaned.includes('super-secret-value'), false);
  assert.equal(cleaned.includes('csrf-999'), false);
  assert.equal(cleaned.includes('alice.dev@example.com'), false);
  assert.equal(cleaned.includes('87654321-4321-4321-8321-ba0987654321'), false);
  assert.deepEqual(findPersonalLeaks(cleaned, { home: fakeHome }), []);
  assert.doesNotThrow(() => assertCleanReportText(cleaned, { home: fakeHome }));

  assert.throws(() => assertCleanReportText('diff --git a/.bridge/config.json b/.bridge/config.json\n'), /bridge-state-file/);
  assert.throws(() => assertCleanReportText('leaked C:\\Users\\RealName\\secret.txt'), /windows-user-path/);
});

test('pure-JS unified diff matches git apply and applies cleanly to non-git trees with backup', async t => {
  const root = await makeTemp(t, 'agent-bridge-diff-');
  const gitWork = join(root, 'git-work');
  const plainWork = join(root, 'plain-work');
  await mkdir(join(gitWork, 'src'), { recursive: true });
  await mkdir(join(plainWork, 'src'), { recursive: true });

  const original = 'export function greet(name) {\n  return "hi " + name;\n}\n';
  const updated = 'export function greet(name) {\n  if (!name) return "hi stranger";\n  return "hello " + name;\n}\n';
  const addedFile = 'export const EXTRA = 42;\n';

  await writeFile(join(gitWork, 'src', 'greet.mjs'), original, 'utf8');
  await writeFile(join(gitWork, 'src', 'obsolete.mjs'), 'export const OLD = true;\n', 'utf8');
  await writeFile(join(plainWork, 'src', 'greet.mjs'), original, 'utf8');
  await writeFile(join(plainWork, 'src', 'obsolete.mjs'), 'export const OLD = true;\n', 'utf8');

  await git(gitWork, 'init');

  const d1 = createUnifiedDiff('src/greet.mjs', original, updated);
  const d2 = createUnifiedDiff('src/extra.mjs', null, addedFile);
  const d3 = createUnifiedDiff('src/obsolete.mjs', 'export const OLD = true;\n', null);
  const combinedPatch = d1.patch + d2.patch + d3.patch;

  const patchFile = join(root, 'changes.patch');
  await writeFile(patchFile, combinedPatch, 'utf8');

  // Verify real `git apply` accepts our generated unified diff without warnings or errors.
  await git(gitWork, 'apply', '--check', patchFile);
  await git(gitWork, 'apply', patchFile);
  assert.equal((await readFile(join(gitWork, 'src', 'greet.mjs'), 'utf8')).replaceAll('\r\n', '\n'), updated);
  assert.equal((await readFile(join(gitWork, 'src', 'extra.mjs'), 'utf8')).replaceAll('\r\n', '\n'), addedFile);
  assert.equal(await exists(join(gitWork, 'src', 'obsolete.mjs')), false);

  // Verify our pure-JS applier works identically in a plain folder with no `.git`.
  const backupDir = join(root, 'backup');
  const applied = await applyUnifiedDiffToTree(plainWork, combinedPatch, { backupDir });
  assert.equal(applied.applied, true);
  assert.equal(await readFile(join(plainWork, 'src', 'greet.mjs'), 'utf8'), updated);
  assert.equal(await readFile(join(plainWork, 'src', 'extra.mjs'), 'utf8'), addedFile);
  assert.equal(await exists(join(plainWork, 'src', 'obsolete.mjs')), false);
  assert.equal(await readFile(join(backupDir, 'src', 'greet.mjs'), 'utf8'), original);

  // Security: reject path traversal or `.bridge` targets in patches.
  const evilPatch = 'diff --git a/../escape.mjs b/../escape.mjs\n--- /dev/null\n+++ b/../escape.mjs\n@@ -0,0 +1 @@\n+bad\n';
  await assert.rejects(() => applyUnifiedDiffToTree(plainWork, evilPatch), /unsafe or non-repository path/);
});

test('repairBridge restores corrupt config from backup, quarantines corrupt app versions, cleans stale joins and tracks ZIP baseline', async t => {
  const root = await makeTemp(t, 'agent-bridge-repair-');
  const codeRoot = join(root, 'app');
  const home = join(root, 'home');
  await mkdir(join(codeRoot, 'src'), { recursive: true });
  await mkdir(join(codeRoot, 'installer', 'skill-template', 'agent-bridge', 'references'), { recursive: true });
  await writeFile(join(codeRoot, 'package.json'), JSON.stringify({ name: 'local-agent-bridge', version: '0.1.0' }) + '\n');
  await writeFile(join(codeRoot, 'src', 'worker.mjs'), 'export const MODE = "v1";\n');
  await writeFile(join(codeRoot, 'installer', 'skill-template', 'agent-bridge', 'SKILL.md'), 'Skill {{APPS}} {{NODE_PS}} {{CLI_PS}} {{ROOT_PS}}\n{{ROLES}}\n{{MISSING}}\n');
  await writeFile(join(codeRoot, 'installer', 'skill-template', 'agent-bridge', 'references', 'commands.md'), 'Commands ref\n');

  const bridgeDir = join(codeRoot, '.bridge');
  await mkdir(join(bridgeDir, 'joins'), { recursive: true });
  const goodConfig = {
    version: 1,
    agents: {
      codex: { threadId: randomUUID(), hostId: 'local', permissionClass: 'bypass' },
      claude: { sessionId: randomUUID(), permissionClass: 'bypass' },
    },
  };
  await writeFile(join(bridgeDir, 'config.backup-2026-11-27T01-00-00-000Z.json'), JSON.stringify(goodConfig, null, 2));
  await writeFile(join(bridgeDir, 'config.json'), '{ broken json !!!');
  await writeFile(join(bridgeDir, 'verified-app-versions.json'), '{ invalid versions');

  const oldJoin = join(bridgeDir, 'joins', 'ab-join-0011223344556677.json');
  await writeFile(oldJoin, JSON.stringify({ code: 'ab-join-0011223344556677' }));
  const oldDate = new Date(Date.now() - 60 * 60 * 1000);
  await utimes(oldJoin, oldDate, oldDate);

  const bridge = createBridge({ root: codeRoot, adapters: {}, inspectors: {} });
  const inc = await recordIncident({
    stateRoot: codeRoot,
    codeRoot,
    surface: 'cli',
    command: 'send',
    error: new Error(`Failed reading ${join(home, 'secret-config.json')}`),
    context: { home },
  });
  assert.ok(inc.incidentId.startsWith('inc-'));
  assert.equal(inc.error.message.includes(home), false);

  const repaired = await repairBridge(bridge, { codeRoot, home, incidentId: inc.incidentId, fixSkills: false, flush: false });
  assert.equal(repaired.ok, true);
  assert.ok(repaired.repairs.some(r => r.action === 'restored-config-from-backup'));
  assert.ok(repaired.repairs.some(r => r.action === 'quarantined-corrupt-app-versions'));
  assert.ok(repaired.repairs.some(r => r.action === 'cleaned-expired-joins'));
  assert.ok(repaired.repairs.some(r => r.action === 'captured-source-baseline'));

  const restoredCfg = JSON.parse(await readFile(join(bridgeDir, 'config.json'), 'utf8'));
  assert.equal(restoredCfg.agents.codex.threadId, goodConfig.agents.codex.threadId);
  assert.equal(await exists(oldJoin), false);

  // Simulate user's AI agent fixing `src/worker.mjs` in this non-git ZIP folder.
  await writeFile(join(codeRoot, 'src', 'worker.mjs'), 'export const MODE = "v2-fixed";\n');
  const diffed = await collectLocalFixChanges({ codeRoot, stateRoot: codeRoot, context: { home } });
  assert.equal(diffed.source, 'source-baseline');
  assert.equal(diffed.changes.length, 1);
  assert.equal(diffed.changes[0].path, 'src/worker.mjs');
  assert.match(diffed.patch, /-export const MODE = "v1";/);
  assert.match(diffed.patch, /\+export const MODE = "v2-fixed";/);

  // Roll back hotfix using `restoreSourceBaseline`.
  const rolledBack = await restoreSourceBaseline({ codeRoot, stateRoot: codeRoot });
  assert.deepEqual(rolledBack.restored, ['src/worker.mjs']);
  assert.equal(await readFile(join(codeRoot, 'src', 'worker.mjs'), 'utf8'), 'export const MODE = "v1";\n');
});

test('end-to-end: ZIP user & git-clone user push fix branches or fallback to issue, and maintainer intakes & applies them', async t => {
  const root = await makeTemp(t, 'agent-bridge-e2e-');
  const upstreamBare = join(root, 'upstream.git');
  const seedRepo = join(root, 'seed');
  const zipUserDir = join(root, 'zip-user');
  const gitUserDir = join(root, 'git-user');
  const maintainerDir = join(root, 'maintainer-plain');
  const maintainerGitDir = join(root, 'maintainer-git');
  const fakeHome = join(root, 'Users', 'JaneUser');

  // 1. Create upstream bare repository with initial commit on `main`.
  await git(null, 'init', '--bare', upstreamBare);
  await mkdir(join(seedRepo, 'src'), { recursive: true });
  await mkdir(join(seedRepo, 'test'), { recursive: true });
  const initialAdapter = [
    'export function parsePipeEndpoint(raw) {',
    '  if (!raw) throw new Error("empty pipe");',
    '  return raw.trim();',
    '}',
    '',
  ].join('\n');
  await writeFile(join(seedRepo, 'package.json'), JSON.stringify({ name: 'local-agent-bridge', version: '0.1.0' }, null, 2) + '\n');
  await writeFile(join(seedRepo, 'src', 'pipe-helper.mjs'), initialAdapter, 'utf8');
  await git(seedRepo, 'init', '-b', 'main');
  await git(seedRepo, 'add', '.');
  await git(seedRepo, '-c', 'user.name=Maintainer', '-c', 'user.email=maintainer@local', 'commit', '-m', 'initial release');
  await git(seedRepo, 'remote', 'add', 'origin', upstreamBare);
  await git(seedRepo, 'push', 'origin', 'main');
  await git(upstreamBare, 'symbolic-ref', 'HEAD', 'refs/heads/main');

  // 2. User A: Installed from ZIP (no `.git` directory!), hits error, AI fixes it locally, pushes `fix/incident-*` branch!
  await mkdir(join(zipUserDir, 'src'), { recursive: true });
  await mkdir(join(zipUserDir, 'test'), { recursive: true });
  await mkdir(join(zipUserDir, '.bridge'), { recursive: true });
  await writeFile(join(zipUserDir, 'package.json'), await readFile(join(seedRepo, 'package.json')));
  await writeFile(join(zipUserDir, 'src', 'pipe-helper.mjs'), initialAdapter, 'utf8');
  await writeFile(join(zipUserDir, '.bridge', 'config.json'), JSON.stringify({
    version: 1,
    agents: { codex: { threadId: randomUUID(), permissionClass: 'bypass' } },
  }));

  await ensureSourceBaseline({ codeRoot: zipUserDir, stateRoot: zipUserDir });
  const zipBridge = createBridge({ root: zipUserDir, adapters: {}, inspectors: {} });
  await configureReporting(zipBridge, { repository: upstreamBare, mode: 'auto', autoSubmit: false });

  const zipIncident = await recordIncident({
    stateRoot: zipUserDir,
    codeRoot: zipUserDir,
    surface: 'cli',
    command: 'send',
    error: Object.assign(new Error(`Pipe trailing newline broke connect at ${fakeHome}\\pipe`), { code: 'CODEX_PIPE_PARSE_ERROR' }),
    context: { home: fakeHome },
  });

  const fixedAdapter = [
    'export function parsePipeEndpoint(raw) {',
    '  if (!raw) throw new Error("empty pipe");',
    '  return String(raw).replace(/[\\r\\n]+$/g, "").trim();',
    '}',
    '',
  ].join('\n');
  await writeFile(join(zipUserDir, 'src', 'pipe-helper.mjs'), fixedAdapter, 'utf8');
  await writeFile(join(zipUserDir, 'test', 'pipe-helper.test.mjs'), 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n', 'utf8');

  await repairBridge(zipBridge, {
    codeRoot: zipUserDir,
    home: fakeHome,
    incidentId: zipIncident.incidentId,
    markFixed: 'Strip CRLF in parsePipeEndpoint before connecting',
    verifiedByTest: true,
    fixSkills: false,
    flush: false,
  });

  const preview = await submitErrorReport(zipBridge, {
    codeRoot: zipUserDir,
    home: fakeHome,
    incidentId: zipIncident.incidentId,
    dryRun: true,
  });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.hasCodeFix, true);
  assert.match(preview.branchName, /^fix\/incident-/);

  const pushed = await submitErrorReport(zipBridge, {
    codeRoot: zipUserDir,
    home: fakeHome,
    incidentId: zipIncident.incidentId,
    mode: 'auto',
  });
  assert.equal(pushed.state, 'branch-pushed');
  assert.equal(pushed.branch, preview.branchName);
  assert.equal((await listIncidents(zipUserDir)).incidents[0].resolution.status, 'reported');

  // 3. User B: Cloned with Git on `main`, branch push fails -> `auto` mode falls back to creating a GitHub Issue!
  await git(null, 'clone', upstreamBare, gitUserDir);
  await mkdir(join(gitUserDir, '.bridge'), { recursive: true });
  await writeFile(join(gitUserDir, '.bridge', 'config.json'), JSON.stringify({ version: 1, agents: {} }));
  const gitBridge = createBridge({ root: gitUserDir, adapters: {}, inspectors: {} });
  const gitIncident = await recordIncident({
    stateRoot: gitUserDir,
    codeRoot: gitUserDir,
    surface: 'cli',
    command: 'discover',
    error: Object.assign(new Error('Antigravity port read timed out'), { code: 'ANTIGRAVITY_ENDPOINT_UNAVAILABLE' }),
    context: { home: fakeHome },
  });
  await writeFile(join(gitUserDir, 'src', 'pipe-helper.mjs'), fixedAdapter, 'utf8');

  let capturedIssueArgs = null;
  let capturedIssueMarkdown = '';
  const fallbackOutcome = await submitErrorReport(gitBridge, {
    codeRoot: gitUserDir,
    home: fakeHome,
    incidentId: gitIncident.incidentId,
    repo: 'https://127.0.0.1:1/nonexistent-owner/local-agent-bridge.git',
    mode: 'auto',
    runGit: async (bin, args, cwd) => {
      if (args[0] === 'push') throw new Error('remote: Permission to owner/local-agent-bridge.git denied to external-user (403)');
      return git(cwd, ...args);
    },
    issueSubmitter: async ({ title, markdown }) => {
      capturedIssueArgs = { title };
      capturedIssueMarkdown = markdown;
      return { via: 'mock-gh', issueUrl: 'https://github.com/owner/local-agent-bridge/issues/42', issueNumber: 42 };
    },
  });
  assert.equal(fallbackOutcome.state, 'issue-created');
  assert.equal(fallbackOutcome.fallbackFrom, 'branch');
  assert.equal(fallbackOutcome.issueNumber, 42);
  assert.match(capturedIssueArgs.title, /^\[agent-bridge-incident\] ANTIGRAVITY_ENDPOINT_UNAVAILABLE:/);
  assert.match(capturedIssueMarkdown, /```diff/);
  assert.equal(await git(gitUserDir, 'branch', '--show-current'), 'main', 'user working branch was never switched');

  // 4. Maintainer Side: `listIncomingReports` & `intakeErrorReport` (both branch intake on non-git dir AND issue intake on git dir!).
  await mkdir(join(maintainerDir, 'src'), { recursive: true });
  await mkdir(join(maintainerDir, '.bridge'), { recursive: true });
  await writeFile(join(maintainerDir, 'package.json'), await readFile(join(seedRepo, 'package.json')));
  await writeFile(join(maintainerDir, 'src', 'pipe-helper.mjs'), initialAdapter, 'utf8');
  const maintainerBridge = createBridge({ root: maintainerDir, adapters: {}, inspectors: {} });

  const incoming = await listIncomingReports(maintainerBridge, { codeRoot: maintainerDir, repo: upstreamBare });
  assert.equal(incoming.branches.length, 1);
  assert.equal(incoming.branches[0].branch, pushed.branch);

  // Maintainer inspects first without applying, then applies onto plain (non-git) workspace!
  const stagedOnly = await intakeErrorReport(maintainerBridge, {
    codeRoot: maintainerDir,
    repo: upstreamBare,
    branch: pushed.branch,
    apply: false,
  });
  assert.equal(stagedOnly.hasPatch, true);
  assert.equal(await readFile(join(maintainerDir, 'src', 'pipe-helper.mjs'), 'utf8'), initialAdapter, 'not modified before --apply true');

  const appliedBranch = await intakeErrorReport(maintainerBridge, {
    codeRoot: maintainerDir,
    repo: upstreamBare,
    branch: pushed.branch,
    apply: true,
  });
  assert.equal(appliedBranch.applyResult.applied, true);
  assert.equal(await readFile(join(maintainerDir, 'src', 'pipe-helper.mjs'), 'utf8'), fixedAdapter);
  assert.equal(await exists(join(maintainerDir, 'test', 'pipe-helper.test.mjs')), true);
  assert.equal(await readFile(join(appliedBranch.applyResult.backupDir, 'src', 'pipe-helper.mjs'), 'utf8'), initialAdapter);

  // Maintainer intakes from GitHub Issue #42 onto a Git clone with `--checkout true`!
  await git(null, 'clone', upstreamBare, maintainerGitDir);
  const maintainerGitBridge = createBridge({ root: maintainerGitDir, adapters: {}, inspectors: {} });
  const appliedIssue = await intakeErrorReport(maintainerGitBridge, {
    codeRoot: maintainerGitDir,
    repo: 'owner/local-agent-bridge',
    issue: 42,
    checkout: true,
    runGh: async () => JSON.stringify({
      number: 42,
      title: capturedIssueArgs.title,
      body: capturedIssueMarkdown,
      url: 'https://github.com/owner/local-agent-bridge/issues/42',
      author: { login: 'contributor1' },
      createdAt: new Date().toISOString(),
    }),
  });
  assert.match(appliedIssue.checkedOutBranch, /^review\//);
  assert.equal(appliedIssue.applyResult.applied, true);
  assert.equal(await git(maintainerGitDir, 'branch', '--show-current'), appliedIssue.checkedOutBranch);
  assert.equal((await readFile(join(maintainerGitDir, 'src', 'pipe-helper.mjs'), 'utf8')).replaceAll('\r\n', '\n'), fixedAdapter);
});

test('CLI: doctor, repair, incident, report, reports, intake and external-sender guard', async t => {
  const root = await makeTemp(t, 'agent-bridge-cli-report-');
  const bare = join(root, 'remote.git');
  const seed = join(root, 'seed');
  const work = join(root, 'work');
  await git(null, 'init', '--bare', bare);
  await mkdir(join(seed, 'src'), { recursive: true });
  await writeFile(join(seed, 'package.json'), JSON.stringify({ name: 'local-agent-bridge', version: '0.1.0' }) + '\n');
  await writeFile(join(seed, 'src', 'demo.mjs'), 'export const VAL = 1;\n');
  await git(seed, 'init', '-b', 'main');
  await git(seed, 'add', '.');
  await git(seed, '-c', 'user.name=Seed', '-c', 'user.email=seed@local', 'commit', '-m', 'init');
  await git(seed, 'push', bare, 'main');
  await git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');

  await git(null, 'clone', bare, work);
  await mkdir(join(work, '.bridge'), { recursive: true });
  await writeFile(join(work, '.bridge', 'config.json'), JSON.stringify({ version: 1, agents: {} }));

  const rec = await runCli('incident', '--root', work, '--code-root', work, '--record', 'true', '--code', 'DEMO_ERR', '--summary', 'Demo failure');
  assert.equal(rec.exitCode, 0);
  const incidentId = rec.result.incidentId;
  assert.match(incidentId, /^inc-/);

  const list = await runCli('incidents', '--root', work);
  assert.equal(list.exitCode, 0);
  assert.equal(list.result.incidents.length, 1);

  const doc = await runCli('doctor', '--root', work, '--code-root', work);
  assert.equal(doc.exitCode, 0);
  assert.equal(doc.result.dryRun, true);

  await writeFile(join(work, 'src', 'demo.mjs'), 'export const VAL = 2;\n');
  const rep = await runCli('repair', '--root', work, '--code-root', work, '--incident', incidentId, '--mark-fixed', 'Updated VAL to 2', '--verified-by-test', 'true', '--fix-skills', 'false', '--flush', 'false');
  assert.equal(rep.exitCode, 0);
  assert.equal(rep.result.incident.status, 'fixed-in-code');

  const cfg = await runCli('report-config', '--root', work, '--repo', bare, '--mode', 'branch');
  assert.equal(cfg.exitCode, 0);

  const pub = await runCli('report', '--root', work, '--code-root', work, '--incident', incidentId);
  assert.equal(pub.exitCode, 0);
  assert.equal(pub.result.state, 'branch-pushed');

  const reps = await runCli('reports', '--root', work, '--code-root', work);
  assert.equal(reps.exitCode, 0);
  assert.equal(reps.result.branches.length, 1);

  // Guard: external sender token file is rejected on management/reporting commands.
  const tokFile = join(root, 'tok.txt');
  await writeFile(tokFile, 'x'.repeat(40));
  for (const cmd of ['repair', 'doctor', 'report', 'reports', 'intake', 'report-config']) {
    const denied = await runCli(cmd, '--root', work, '--sender-token-file', tokFile);
    assert.equal(denied.exitCode, 1, `${cmd} must reject --sender-token-file`);
  }
});
