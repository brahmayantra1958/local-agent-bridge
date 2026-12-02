import { readFile, writeFile, readdir, mkdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileAsync } from './runtime.mjs';
import { withEndpointLock } from './transport-runtime.mjs';
import { configPath, configLockKey, backupConfig, readJsonFile, replaceJson } from './join.mjs';
import {
  DEFAULT_CODE_ROOT,
  sanitizeReportText,
  assertCleanReportText,
  assertSafeRepoRelativePath,
  parseUnifiedDiff,
  applyUnifiedDiffToTree,
  collectLocalFixChanges,
  recordIncident,
  readIncident,
  listIncidents,
  updateIncidentResolution,
} from './incident-repair.mjs';

export const REPORT_BUNDLE_CONTRACT = 'error-report-bundle.v1';
export const REPORT_MODES = Object.freeze(['auto', 'branch', 'issue', 'bundle']);
const REMOTE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const BRANCH_NAME_RE = /^(?:fix|report)\/incident-[A-Za-z0-9._/-]{4,120}$/;

async function defaultRunGit(git, args, cwd) {
  const { stdout } = await execFileAsync(git, cwd ? ['-C', cwd, ...args] : args, {
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 32 * 1024 * 1024,
    encoding: 'utf8',
  });
  return stdout;
}

async function defaultRunGh(args, cwd) {
  const { stdout } = await execFileAsync('gh', args, {
    ...(cwd ? { cwd } : {}),
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'utf8',
  });
  return stdout;
}

/** Strip inline HTTP credentials from a git remote URL for display/logging. */
export function stripUrlCredentials(url) {
  if (typeof url !== 'string') return '';
  return url.replace(/(https?:\/\/)([^/\s:@]+(?::[^/\s@]*)?)@/gi, '$1');
}

/** Parse a GitHub slug (`owner/repo`) or git remote URL into `{ remoteUrl, displayUrl, githubSlug }`. */
export function parseRepositorySpec(spec) {
  if (typeof spec !== 'string' || !spec.trim()) return null;
  const raw = spec.trim();
  // Shorthand `owner/repo`
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw) && !raw.startsWith('./') && !raw.startsWith('../')) {
    const slug = raw.replace(/\.git$/i, '');
    const remoteUrl = `https://github.com/${slug}.git`;
    return { remoteUrl, displayUrl: remoteUrl, githubSlug: slug };
  }
  const ghHttps = raw.match(/^https?:\/\/(?:[^/\s@]+@)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (ghHttps) {
    const slug = ghHttps[1];
    return { remoteUrl: raw, displayUrl: stripUrlCredentials(raw), githubSlug: slug };
  }
  const ghSsh = raw.match(/^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i);
  if (ghSsh) {
    return { remoteUrl: raw, displayUrl: raw, githubSlug: ghSsh[1] };
  }
  return { remoteUrl: raw, displayUrl: stripUrlCredentials(raw), githubSlug: null };
}

function normalizeRepositoryField(pkgRepo) {
  if (typeof pkgRepo === 'string') return pkgRepo.replace(/^git\+/, '');
  if (pkgRepo && typeof pkgRepo.url === 'string') return pkgRepo.url.replace(/^git\+/, '');
  return null;
}

/** Resolve target upstream repository from CLI option -> `.bridge/config.json` -> `package.json` -> git remote. */
export async function resolveReportTarget({
  stateRoot,
  codeRoot = DEFAULT_CODE_ROOT,
  repo,
  remote,
  mode,
  git = 'git',
  runGit = defaultRunGit,
} = {}) {
  stateRoot = resolve(stateRoot ?? codeRoot);
  codeRoot = resolve(codeRoot);
  const settings = await readJsonFile(configPath(stateRoot), {}) ?? {};
  const configured = settings?.reporting && typeof settings.reporting === 'object' ? settings.reporting : {};
  const resolvedMode = mode ?? configured.mode ?? 'auto';
  if (!REPORT_MODES.includes(resolvedMode)) {
    throw new Error('Report mode must be one of: ' + REPORT_MODES.join(', '));
  }
  const remoteName = remote ?? configured.remote ?? null;
  if (remoteName !== null && !REMOTE_NAME_RE.test(remoteName)) {
    throw new Error('Invalid git remote name: ' + String(remoteName));
  }

  let parsed = parseRepositorySpec(repo) ?? parseRepositorySpec(configured.repository);
  if (!parsed) {
    const pkg = await readJsonFile(join(codeRoot, 'package.json'), null);
    parsed = parseRepositorySpec(normalizeRepositoryField(pkg?.repository));
  }
  if (!parsed) {
    const candidates = remoteName ? [remoteName] : ['upstream', 'origin'];
    for (const candidate of candidates) {
      try {
        const url = (await runGit(git, ['remote', 'get-url', candidate], codeRoot)).trim();
        if (url) { parsed = { ...parseRepositorySpec(url), remoteName: candidate }; break; }
      } catch { /* Try next remote. */ }
    }
  }
  return {
    mode: resolvedMode,
    autoSubmit: configured.autoSubmit === true,
    remoteName: parsed?.remoteName ?? remoteName ?? 'origin',
    remoteUrl: parsed?.remoteUrl ?? null,
    displayUrl: parsed?.displayUrl ?? null,
    githubSlug: parsed?.githubSlug ?? null,
  };
}

/** Save upstream error-reporting preferences in `.bridge/config.json`. */
export async function configureReporting(bridge, {
  repository,
  remote,
  mode,
  autoSubmit,
  now = () => new Date(),
} = {}) {
  const stateRoot = resolve(bridge.root);
  if (mode !== undefined && !REPORT_MODES.includes(mode)) {
    throw new Error('Report mode must be one of: ' + REPORT_MODES.join(', '));
  }
  if (remote !== undefined && !REMOTE_NAME_RE.test(remote)) {
    throw new Error('Invalid git remote name: ' + String(remote));
  }
  if (autoSubmit !== undefined && typeof autoSubmit !== 'boolean') {
    throw new Error('autoSubmit must be true or false');
  }
  if (repository !== undefined && repository !== '' && !parseRepositorySpec(repository)) {
    throw new Error('Invalid repository specification');
  }

  return withEndpointLock(configLockKey(stateRoot), async () => {
    const current = await readJsonFile(configPath(stateRoot), { version: 1, agents: {} }) ?? { version: 1, agents: {} };
    const prev = current.reporting && typeof current.reporting === 'object' ? current.reporting : {};
    const nextReporting = {
      ...prev,
      ...(repository !== undefined ? (repository === '' ? { repository: undefined } : { repository: stripUrlCredentials(repository.trim()) }) : {}),
      ...(remote !== undefined ? { remote } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(autoSubmit !== undefined ? { autoSubmit } : {}),
      updatedAt: now().toISOString(),
    };
    if (nextReporting.repository === undefined) delete nextReporting.repository;
    await backupConfig(stateRoot, now());
    await replaceJson(configPath(stateRoot), { ...current, reporting: nextReporting });
    return { ok: true, reporting: nextReporting };
  });
}

function renderReportMarkdown({ incident, fix, branchName }) {
  const apps = incident.environment?.apps ?? {};
  const appSummary = ['codex', 'claude', 'gemini']
    .map(app => `${app}: ${apps[app]?.version ?? apps[app]?.verifiedVersion ?? 'n/a'}`)
    .join(', ');
  const shortSummary = fix.summary || incident.resolution?.summary || incident.error?.message || 'Runtime failure';
  const title = `[agent-bridge-incident] ${incident.error?.code ?? 'ERROR'}: ${shortSummary.replace(/\s+/g, ' ').slice(0, 90)} (${incident.incidentId})`;

  const lines = [
    `# ${title}`,
    '',
    '## Environment',
    `- **Incident ID:** \`${incident.incidentId}\``,
    `- **Fingerprint:** \`${incident.fingerprint}\``,
    `- **Command / Surface:** \`${incident.command}\` (${incident.surface})`,
    `- **OS / Arch:** \`${incident.environment?.platform ?? 'unknown'} ${incident.environment?.arch ?? ''} (${incident.environment?.osRelease ?? ''})\``,
    `- **Node / Bridge:** \`${incident.environment?.nodeVersion ?? 'unknown'}\` / \`${incident.environment?.bridgeVersion ?? '0.0.0'}\``,
    `- **Detected Apps:** ${appSummary}`,
    `- **Suggested Branch:** \`${branchName}\``,
    '',
    '## Error Diagnostics',
    `- **Code / Phase:** \`${incident.error?.code ?? 'UNKNOWN'}\` / \`${incident.error?.phase ?? 'unknown'}\``,
    `- **Occurrences:** ${incident.occurrences ?? 1}`,
    `- **Message:** ${incident.error?.message ?? 'n/a'}`,
  ];
  if (incident.error?.stack) {
    lines.push('', '```text', incident.error.stack, '```');
  }

  lines.push('', '## Local Resolution & Fix');
  lines.push(`- **Status:** \`${fix.hasCodeFix ? 'fixed-in-code' : (incident.resolution?.status ?? 'open')}\``);
  lines.push(`- **Verified by tests:** \`${Boolean(incident.resolution?.verifiedByTest)}\``);
  if (fix.summary) lines.push(`- **Summary:** ${fix.summary}`);
  if (fix.files.length) {
    lines.push('- **Changed Files:**');
    for (const file of fix.files) {
      lines.push(`  - \`${file.path}\` (${file.status}, +${file.additions}/-${file.deletions})`);
    }
  } else {
    lines.push('- **Changed Files:** none (error report only)');
  }

  if (fix.patch) {
    lines.push('', '### Patch (`git apply` compatible)', '', '```diff', fix.patch.trimEnd(), '```');
  }

  const embeddedMeta = {
    contract: REPORT_BUNDLE_CONTRACT,
    incident,
    fix: {
      hasCodeFix: fix.hasCodeFix,
      source: fix.source,
      baseCommit: fix.baseCommit ?? null,
      summary: fix.summary ?? null,
      files: fix.files,
    },
    branchName,
  };
  lines.push('', '<!-- agent-bridge-report-v1', JSON.stringify(embeddedMeta), '-->', '');
  return { title, markdown: lines.join('\n') };
}

/** Build, sanitize, privacy-check, and persist a local report bundle (`.bundle.json`, `.md`, `.patch`). */
export async function buildErrorReportBundle({
  stateRoot,
  codeRoot = DEFAULT_CODE_ROOT,
  home = homedir(),
  incidentId,
  summary,
  includeFix = true,
  git = 'git',
  runGit = defaultRunGit,
  now = () => new Date(),
} = {}) {
  stateRoot = resolve(stateRoot ?? codeRoot);
  codeRoot = resolve(codeRoot);
  const sanitizeCtx = { root: stateRoot, codeRoot, home };

  let incident = null;
  if (incidentId) {
    incident = await readIncident(stateRoot, incidentId);
  } else {
    const open = await listIncidents(stateRoot, { status: 'open' });
    incident = open.incidents[0] ?? (await listIncidents(stateRoot)).incidents[0] ?? null;
    if (!incident) {
      if (!summary) throw new Error('No recorded incident found. Pass --incident <id> or --summary "<error description>".');
      incident = await recordIncident({
        stateRoot,
        codeRoot,
        surface: 'manual',
        command: 'report',
        error: new Error(summary),
        createStateIfMissing: true,
        context: { home },
        now,
      });
    }
  }

  const collected = includeFix !== false
    ? await collectLocalFixChanges({ codeRoot, stateRoot, git, runGit, context: { home } })
    : { source: 'excluded', baseCommit: null, changes: [], patch: '' };

  const cleanSummary = summary
    ? sanitizeReportText(summary, sanitizeCtx).slice(0, 500)
    : (incident.resolution?.summary ?? null);
  const hasCodeFix = collected.changes.length > 0 && Boolean(collected.patch);
  const prefix = hasCodeFix ? 'fix' : 'report';
  const branchName = `${prefix}/incident-${incident.incidentId.slice(4)}`;
  const fix = {
    hasCodeFix,
    source: collected.source,
    baseCommit: collected.baseCommit ?? null,
    summary: cleanSummary,
    files: collected.changes,
    patch: collected.patch ? sanitizeReportText(collected.patch, sanitizeCtx) : '',
  };

  const { title, markdown } = renderReportMarkdown({ incident, fix, branchName });
  const bundle = {
    contract: REPORT_BUNDLE_CONTRACT,
    generatedAt: now().toISOString(),
    title,
    branchName,
    incident,
    fix,
  };

  const serializedJson = JSON.stringify(bundle, null, 2) + '\n';
  assertCleanReportText(serializedJson, sanitizeCtx);
  assertCleanReportText(markdown, sanitizeCtx);
  if (fix.patch) assertCleanReportText(fix.patch, sanitizeCtx);

  const outDir = join(stateRoot, '.bridge', 'reports');
  await mkdir(outDir, { recursive: true });
  const jsonPath = join(outDir, `${incident.incidentId}.bundle.json`);
  const mdPath = join(outDir, `${incident.incidentId}.md`);
  const patchPath = fix.patch ? join(outDir, `${incident.incidentId}.patch`) : null;
  await writeFile(jsonPath, serializedJson, 'utf8');
  await writeFile(mdPath, markdown, 'utf8');
  if (patchPath) await writeFile(patchPath, fix.patch, 'utf8');

  return {
    bundle,
    title,
    markdown,
    branchName,
    files: { jsonPath, mdPath, ...(patchPath ? { patchPath } : {}) },
  };
}

async function pushReportBranch({
  stateRoot,
  codeRoot,
  home,
  target,
  branchName,
  bundle,
  markdown,
  pr = false,
  fork = false,
  git = 'git',
  runGit = defaultRunGit,
  runGh = defaultRunGh,
}) {
  if (!target.remoteUrl) {
    throw new Error('No git remote URL configured. Pass --repo <owner/repo|url> or run report-config --repo <owner/repo|url>.');
  }
  if (!BRANCH_NAME_RE.test(branchName)) {
    throw new Error('Branch name must match fix/incident-* or report/incident-*: ' + branchName);
  }
  const sanitizeCtx = { root: stateRoot, codeRoot, home };
  const workParent = join(stateRoot, '.bridge', 'report-work');
  const workDir = join(workParent, randomUUID());
  await mkdir(workDir, { recursive: true });

  try {
    await runGit(git, ['init'], workDir);
    let fetchedHead = false;
    try {
      await runGit(git, ['fetch', '--depth=1', target.remoteUrl, 'HEAD'], workDir);
      await runGit(git, ['checkout', '-b', branchName, 'FETCH_HEAD'], workDir);
      fetchedHead = true;
    } catch {
      // Remote may be an empty repository; fall back to local HEAD if available, else orphan branch.
      let clonedLocal = false;
      try {
        const localTop = (await runGit(git, ['rev-parse', '--show-toplevel'], codeRoot)).trim();
        if (localTop && resolve(localTop).toLowerCase() === codeRoot.toLowerCase()) {
          await rm(workDir, { recursive: true, force: true });
          await runGit(git, ['clone', '--local', '--no-hardlinks', codeRoot, workDir], null);
          await runGit(git, ['checkout', '-B', branchName], workDir);
          clonedLocal = true;
        }
      } catch { clonedLocal = false; }
      if (!clonedLocal) {
        await runGit(git, ['checkout', '--orphan', branchName], workDir);
      }
    }

    if (bundle.fix.hasCodeFix && bundle.fix.patch) {
      if (fetchedHead) {
        await applyUnifiedDiffToTree(workDir, bundle.fix.patch, { force: true });
      } else {
        // Empty orphan repo fallback: copy only the explicitly changed files from codeRoot.
        for (const item of bundle.fix.files) {
          const safePath = assertSafeRepoRelativePath(item.path);
          const dest = join(workDir, ...safePath.split('/'));
          if (item.status === 'deleted') {
            await rm(dest, { force: true });
          } else {
            const content = await readFile(join(codeRoot, ...safePath.split('/')), 'utf8');
            assertCleanReportText(content, sanitizeCtx);
            await mkdir(join(workDir, ...safePath.split('/').slice(0, -1)), { recursive: true });
            await writeFile(dest, content, 'utf8');
          }
        }
      }
    }

    const reportRelDir = join(workDir, 'reports', 'incidents');
    await mkdir(reportRelDir, { recursive: true });
    const jsonRel = `reports/incidents/${bundle.incident.incidentId}.json`;
    const mdRel = `reports/incidents/${bundle.incident.incidentId}.md`;
    await writeFile(join(workDir, ...jsonRel.split('/')), JSON.stringify(bundle, null, 2) + '\n', 'utf8');
    await writeFile(join(workDir, ...mdRel.split('/')), markdown, 'utf8');

    const pathsToStage = [jsonRel, mdRel, ...bundle.fix.files.map(row => assertSafeRepoRelativePath(row.path))];
    await runGit(git, ['add', '-A', '--', ...pathsToStage], workDir);
    const stagedDiff = await runGit(git, ['diff', '--cached'], workDir);
    assertCleanReportText(stagedDiff, sanitizeCtx);

    const commitPrefix = bundle.fix.hasCodeFix ? 'fix(incident)' : 'report(incident)';
    const commitMsg = `${commitPrefix}: ${bundle.incident.error?.code ?? bundle.incident.command} (${bundle.incident.incidentId})`;
    await runGit(git, [
      '-c', 'user.name=agent-bridge-reporter',
      '-c', 'user.email=noreply@local-agent-bridge',
      'commit', '-m', commitMsg,
    ], workDir);
    const commitSha = (await runGit(git, ['rev-parse', 'HEAD'], workDir)).trim();

    let pushedRemoteUrl = target.remoteUrl;
    let pushedViaFork = false;
    let forkOwner = null;
    try {
      await runGit(git, ['push', target.remoteUrl, `HEAD:refs/heads/${branchName}`], workDir);
    } catch (pushError) {
      if (!fork || !target.githubSlug) throw pushError;
      const repoName = target.githubSlug.split('/')[1];
      await runGh(['repo', 'fork', target.githubSlug, '--clone=false', '--remote=false'], workDir);
      forkOwner = (await runGh(['api', 'user', '--jq', '.login'], workDir)).trim();
      if (!forkOwner) throw pushError;
      pushedRemoteUrl = `https://github.com/${forkOwner}/${repoName}.git`;
      await runGit(git, ['push', pushedRemoteUrl, `HEAD:refs/heads/${branchName}`], workDir);
      pushedViaFork = true;
    }

    const compareUrl = target.githubSlug
      ? (pushedViaFork && forkOwner
        ? `https://github.com/${target.githubSlug}/compare/main...${forkOwner}:${branchName}?expand=1`
        : `https://github.com/${target.githubSlug}/compare/${branchName}?expand=1`)
      : null;

    let prUrl = null;
    if (pr && target.githubSlug) {
      try {
        const headSpec = pushedViaFork && forkOwner ? `${forkOwner}:${branchName}` : branchName;
        const bodyPath = join(workDir, 'pr-body.md');
        await writeFile(bodyPath, markdown, 'utf8');
        prUrl = (await runGh(['pr', 'create', '--repo', target.githubSlug, '--head', headSpec, '--title', bundle.title, '--body-file', bodyPath], workDir)).trim();
      } catch { prUrl = null; }
    }

    return {
      method: 'branch',
      state: 'branch-pushed',
      remote: stripUrlCredentials(pushedRemoteUrl),
      branch: branchName,
      commit: commitSha,
      ...(pushedViaFork ? { pushedViaFork: true } : {}),
      ...(compareUrl ? { compareUrl } : {}),
      ...(prUrl ? { prUrl } : {}),
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function submitReportIssue({
  target,
  title,
  markdown,
  mdPath,
  issueSubmitter,
  runGh = defaultRunGh,
  fetchImpl = globalThis.fetch,
}) {
  if (typeof issueSubmitter === 'function') {
    const custom = await issueSubmitter({ target, title, markdown, mdPath });
    return { method: 'issue', state: 'issue-created', ...custom };
  }
  if (!target.githubSlug) {
    return {
      method: 'bundle',
      state: 'bundle-ready',
      reason: 'non-github-or-unconfigured-repository',
      nextAction: 'Share the generated .bundle.json / .md / .patch file or pass --repo <owner/repo> to create a GitHub issue.',
    };
  }

  // 1. Prefer `gh issue create` using the user's authenticated GitHub CLI.
  try {
    const out = (await runGh(['issue', 'create', '--repo', target.githubSlug, '--title', title, '--body-file', mdPath])).trim();
    const issueUrl = out.split(/\r?\n/).map(line => line.trim()).find(line => line.startsWith('https://')) ?? out;
    return { method: 'issue', state: 'issue-created', via: 'gh-cli', issueUrl };
  } catch { /* Fall through to token or pre-filled URL fallback. */ }

  // 2. Fallback to GitHub REST API if GITHUB_TOKEN or GH_TOKEN is available.
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token && typeof fetchImpl === 'function') {
    try {
      const res = await fetchImpl(`https://api.github.com/repos/${target.githubSlug}/issues`, {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'local-agent-bridge-reporter',
        },
        body: JSON.stringify({ title, body: markdown }),
      });
      if (res.ok) {
        const created = await res.json();
        return { method: 'issue', state: 'issue-created', via: 'github-api', issueUrl: created.html_url, issueNumber: created.number };
      }
    } catch { /* Fall through to URL fallback. */ }
  }

  // 3. Offline / unauthenticated fallback: pre-filled GitHub issue URL + saved bundle.
  const truncatedBody = markdown.length > 5500
    ? markdown.slice(0, 5500) + '\n\n*(Truncated for URL length — attach the local `.md` / `.patch` bundle file.)*'
    : markdown;
  const newIssueUrl = `https://github.com/${target.githubSlug}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(truncatedBody)}`;
  return {
    method: 'issue',
    state: 'issue-url-ready',
    via: 'prefilled-url',
    newIssueUrl,
    nextAction: 'Open newIssueUrl in a browser (or authenticate `gh auth login`) and attach the saved bundle if needed.',
  };
}

/** Submit a sanitized error report + local fix upstream via Git branch push or GitHub Issue. */
export async function submitErrorReport(bridge, {
  codeRoot = DEFAULT_CODE_ROOT,
  home = homedir(),
  incidentId,
  summary,
  repo,
  remote,
  mode,
  branch,
  pr = false,
  fork = false,
  includeFix = true,
  dryRun = false,
  git = 'git',
  runGit = defaultRunGit,
  runGh = defaultRunGh,
  issueSubmitter,
  fetchImpl,
  now = () => new Date(),
} = {}) {
  const stateRoot = resolve(bridge.root);
  codeRoot = resolve(codeRoot);
  const target = await resolveReportTarget({ stateRoot, codeRoot, repo, remote, mode, git, runGit });
  const built = await buildErrorReportBundle({
    stateRoot,
    codeRoot,
    home,
    incidentId,
    summary,
    includeFix,
    git,
    runGit,
    now,
  });
  const branchName = branch ?? built.branchName;

  if (dryRun || target.mode === 'bundle') {
    return {
      ok: true,
      dryRun: Boolean(dryRun),
      state: dryRun ? 'dry-run' : 'bundle-saved',
      incidentId: built.bundle.incident.incidentId,
      hasCodeFix: built.bundle.fix.hasCodeFix,
      changedFiles: built.bundle.fix.files,
      branchName,
      target: { mode: target.mode, remoteUrl: target.displayUrl, githubSlug: target.githubSlug },
      files: built.files,
    };
  }

  let outcome;
  if (target.mode === 'branch') {
    outcome = await pushReportBranch({
      stateRoot, codeRoot, home, target, branchName, bundle: built.bundle, markdown: built.markdown,
      pr, fork, git, runGit, runGh,
    });
  } else if (target.mode === 'issue') {
    outcome = await submitReportIssue({
      target, title: built.title, markdown: built.markdown, mdPath: built.files.mdPath,
      issueSubmitter, runGh, fetchImpl,
    });
  } else {
    // `auto`: prefer pushing a branch when a git remote URL is available (especially with a code fix),
    // and automatically fall back to GitHub Issue / bundle if push access is denied or unavailable.
    if (target.remoteUrl) {
      try {
        outcome = await pushReportBranch({
          stateRoot, codeRoot, home, target, branchName, bundle: built.bundle, markdown: built.markdown,
          pr, fork, git, runGit, runGh,
        });
      } catch (branchError) {
        const fallback = await submitReportIssue({
          target, title: built.title, markdown: built.markdown, mdPath: built.files.mdPath,
          issueSubmitter, runGh, fetchImpl,
        });
        outcome = {
          ...fallback,
          fallbackFrom: 'branch',
          branchError: sanitizeReportText(branchError.message ?? 'branch push failed', { root: stateRoot, codeRoot, home }),
        };
      }
    } else {
      outcome = await submitReportIssue({
        target, title: built.title, markdown: built.markdown, mdPath: built.files.mdPath,
        issueSubmitter, runGh, fetchImpl,
      });
    }
  }

  if (['branch-pushed', 'issue-created'].includes(outcome.state)) {
    await updateIncidentResolution(stateRoot, built.bundle.incident.incidentId, {
      status: 'reported',
      actions: [`reported-${outcome.method}`],
      fixedFiles: built.bundle.fix.files.map(row => row.path),
      ...(built.bundle.fix.summary ? { summary: built.bundle.fix.summary } : {}),
      reported: {
        at: now().toISOString(),
        method: outcome.method,
        state: outcome.state,
        ...(outcome.branch ? { branch: outcome.branch, commit: outcome.commit } : {}),
        ...(outcome.issueUrl ? { issueUrl: outcome.issueUrl } : {}),
        ...(outcome.prUrl ? { prUrl: outcome.prUrl } : {}),
      },
    }, { now }).catch(() => {});
  }

  return {
    ok: true,
    incidentId: built.bundle.incident.incidentId,
    hasCodeFix: built.bundle.fix.hasCodeFix,
    changedFiles: built.bundle.fix.files,
    files: built.files,
    ...outcome,
  };
}

// --------------------------------------------------------- Maintainer Intake (`reports` / `intake`)

/** List incoming remote fix/report branches, open GitHub incident issues, and local bundles. */
export async function listIncomingReports(bridge, {
  codeRoot = DEFAULT_CODE_ROOT,
  repo,
  remote,
  git = 'git',
  runGit = defaultRunGit,
  runGh = defaultRunGh,
} = {}) {
  const stateRoot = resolve(bridge.root);
  codeRoot = resolve(codeRoot);
  const target = await resolveReportTarget({ stateRoot, codeRoot, repo, remote, git, runGit });
  const branches = [], issues = [], warnings = [];

  if (target.remoteUrl) {
    try {
      const lsOut = await runGit(git, ['ls-remote', '--heads', target.remoteUrl, 'refs/heads/fix/incident-*', 'refs/heads/report/incident-*'], null);
      for (const line of lsOut.split(/\r?\n/).filter(Boolean)) {
        const [commit, ref] = line.trim().split(/\s+/);
        if (commit && ref?.startsWith('refs/heads/')) {
          branches.push({ branch: ref.slice('refs/heads/'.length), commit });
        }
      }
    } catch (err) {
      warnings.push({ source: 'git-ls-remote', detail: stripUrlCredentials(err.message ?? 'unavailable') });
    }
  }

  if (target.githubSlug) {
    try {
      const ghOut = await runGh([
        'issue', 'list',
        '--repo', target.githubSlug,
        '--state', 'open',
        '--search', '[agent-bridge-incident] in:title',
        '--json', 'number,title,url,createdAt,author',
      ]);
      const parsed = JSON.parse(ghOut);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          issues.push({
            number: item.number,
            title: item.title,
            url: item.url,
            createdAt: item.createdAt,
            author: item.author?.login ?? null,
          });
        }
      }
    } catch { /* `gh` may be unauthenticated or offline; remote branches and local bundles still work. */ }
  }

  const localBundles = [];
  try {
    const reportsDir = join(stateRoot, '.bridge', 'reports');
    for (const name of await readdir(reportsDir)) {
      if (!name.endsWith('.bundle.json')) continue;
      const item = JSON.parse(await readFile(join(reportsDir, name), 'utf8'));
      localBundles.push({
        incidentId: item.incident?.incidentId ?? name.slice(0, -12),
        title: item.title,
        hasCodeFix: Boolean(item.fix?.hasCodeFix),
        generatedAt: item.generatedAt,
        bundlePath: join(reportsDir, name),
      });
    }
  } catch { /* No local bundles yet. */ }

  return {
    target: { remoteUrl: target.displayUrl, githubSlug: target.githubSlug },
    branches,
    issues,
    localBundles,
    ...(warnings.length ? { warnings } : {}),
  };
}

function extractReportFromMarkdown(bodyText) {
  let embedded = null;
  const metaMatch = bodyText.match(/<!--\s*agent-bridge-report-v1\s*\r?\n([\s\S]*?)\r?\n-->/);
  if (metaMatch) {
    try { embedded = JSON.parse(metaMatch[1]); } catch { embedded = null; }
  }
  let patch = '';
  const diffMatch = bodyText.match(/```diff\r?\n([\s\S]*?)\r?\n```/);
  if (diffMatch) patch = diffMatch[1] + '\n';
  return { embedded, patch };
}

/** Fetch, validate, stage, and optionally apply/checkout an incoming branch, issue, or bundle for the maintainer. */
export async function intakeErrorReport(bridge, {
  codeRoot = DEFAULT_CODE_ROOT,
  repo,
  remote,
  branch,
  issue,
  bundlePath,
  apply = false,
  checkout,
  force = false,
  git = 'git',
  runGit = defaultRunGit,
  runGh = defaultRunGh,
  now = () => new Date(),
} = {}) {
  const stateRoot = resolve(bridge.root);
  codeRoot = resolve(codeRoot);
  const sources = [branch ? 'branch' : null, issue !== undefined ? 'issue' : null, bundlePath ? 'bundle' : null].filter(Boolean);
  if (sources.length === 0) {
    return listIncomingReports(bridge, { codeRoot, repo, remote, git, runGit, runGh });
  }
  if (sources.length > 1) {
    throw new Error('Specify exactly one intake source: --branch, --issue, or --bundle');
  }

  const target = await resolveReportTarget({ stateRoot, codeRoot, repo, remote, git, runGit });
  let incident = null, markdown = '', patch = '', intakeKey = '', sourceMeta = {};

  if (bundlePath) {
    const loaded = JSON.parse(await readFile(resolve(bundlePath), 'utf8'));
    incident = loaded.incident ?? null;
    patch = loaded.fix?.patch ?? '';
    markdown = `# ${loaded.title ?? 'Imported Bundle'}\n`;
    intakeKey = incident?.incidentId ?? `bundle-${randomUUID().slice(0, 8)}`;
    sourceMeta = { source: 'bundle', bundlePath: resolve(bundlePath) };
  } else if (issue !== undefined) {
    const issueNum = Number(issue);
    if (!Number.isSafeInteger(issueNum) || issueNum < 1) throw new Error('--issue must be a positive integer');
    if (!target.githubSlug) throw new Error('GitHub repository slug required for --issue. Pass --repo <owner/repo>.');
    const raw = JSON.parse(await runGh(['issue', 'view', String(issueNum), '--repo', target.githubSlug, '--json', 'number,title,body,url,author,createdAt']));
    markdown = String(raw.body ?? '');
    const extracted = extractReportFromMarkdown(markdown);
    incident = extracted.embedded?.incident ?? { incidentId: `issue-${issueNum}`, error: { message: raw.title } };
    patch = extracted.patch;
    intakeKey = incident.incidentId ?? `issue-${issueNum}`;
    sourceMeta = { source: 'issue', issueNumber: issueNum, url: raw.url, title: raw.title, author: raw.author?.login ?? null };
  } else {
    const cleanBranch = String(branch).replace(/^refs\/heads\//, '');
    if (!BRANCH_NAME_RE.test(cleanBranch)) {
      throw new Error('Refusing unexpected remote branch name (expected fix/incident-* or report/incident-*): ' + cleanBranch);
    }
    if (!target.remoteUrl) throw new Error('No git remote URL configured. Pass --repo <owner/repo|url>.');
    const tempDir = join(stateRoot, '.bridge', 'intake-work', randomUUID());
    await mkdir(tempDir, { recursive: true });
    try {
      await runGit(git, ['init'], tempDir);
      await runGit(git, ['fetch', '--depth=2', target.remoteUrl, `refs/heads/${cleanBranch}`], tempDir);
      await runGit(git, ['checkout', 'FETCH_HEAD'], tempDir);
      const commitSha = (await runGit(git, ['rev-parse', 'HEAD'], tempDir)).trim();
      const incDir = join(tempDir, 'reports', 'incidents');
      let loadedBundle = null;
      try {
        const files = await readdir(incDir);
        const jsonName = files.find(name => name.endsWith('.json'));
        const mdName = files.find(name => name.endsWith('.md'));
        if (jsonName) loadedBundle = JSON.parse(await readFile(join(incDir, jsonName), 'utf8'));
        if (mdName) markdown = await readFile(join(incDir, mdName), 'utf8');
      } catch { /* Branch may contain commits without reports/incidents metadata. */ }

      incident = loadedBundle?.incident ?? { incidentId: cleanBranch.replaceAll('/', '-'), error: { message: cleanBranch } };
      if (loadedBundle?.fix?.patch) {
        patch = loadedBundle.fix.patch;
      } else {
        try {
          const gitDiff = await runGit(git, ['diff', 'HEAD~1..HEAD', '--', 'bin', 'src', 'installer', 'config', 'test', 'docs', 'Setup.cmd', 'package.json', 'AI_INSTALL.md', 'README.md', 'AGENTS.md'], tempDir);
          patch = gitDiff;
        } catch { patch = ''; }
      }
      intakeKey = incident.incidentId ?? cleanBranch.replaceAll('/', '-');
      sourceMeta = { source: 'branch', branch: cleanBranch, commit: commitSha, remote: target.displayUrl };
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Validate every file touched in `patch` before staging or applying!
  const parsedFiles = patch ? parseUnifiedDiff(patch) : [];
  for (const row of parsedFiles) assertSafeRepoRelativePath(row.path);

  const safeFolder = String(intakeKey).replace(/[^A-Za-z0-9._-]/g, '_');
  const stageDir = join(stateRoot, '.bridge', 'intake', safeFolder);
  await mkdir(stageDir, { recursive: true });
  const stagedJsonPath = join(stageDir, 'report.json');
  const stagedMdPath = join(stageDir, 'report.md');
  const stagedPatchPath = patch ? join(stageDir, 'fix.patch') : null;
  await writeFile(stagedJsonPath, JSON.stringify({ fetchedAt: now().toISOString(), ...sourceMeta, incident, files: parsedFiles.map(f => ({ path: f.path, status: f.status })) }, null, 2) + '\n', 'utf8');
  if (markdown) await writeFile(stagedMdPath, markdown, 'utf8');
  if (stagedPatchPath) await writeFile(stagedPatchPath, patch, 'utf8');

  let checkedOutBranch = null;
  if (checkout) {
    const reviewBranch = checkout === true || checkout === 'true' ? `review/${safeFolder}` : String(checkout);
    if (!/^[A-Za-z0-9._/-]{2,120}$/.test(reviewBranch) || reviewBranch.includes('..')) {
      throw new Error('Invalid local checkout branch name: ' + reviewBranch);
    }
    await runGit(git, ['checkout', '-B', reviewBranch], codeRoot);
    checkedOutBranch = reviewBranch;
  }

  let applied = null;
  if (apply || checkout) {
    if (patch) {
      const backupDir = join(stageDir, 'backup', now().toISOString().replace(/[:.]/g, '-'));
      const res = await applyUnifiedDiffToTree(codeRoot, patch, { backupDir, force });
      applied = { applied: res.applied, files: res.files, backupDir };
    } else {
      applied = { applied: false, reason: 'no-code-patch-in-report', files: [] };
    }
  }

  return {
    ok: true,
    intakeId: safeFolder,
    ...sourceMeta,
    incidentId: incident?.incidentId ?? null,
    error: incident?.error ?? null,
    hasPatch: Boolean(patch),
    changedFiles: parsedFiles.map(row => ({ path: row.path, status: row.status })),
    stagedFiles: {
      reportJson: stagedJsonPath,
      ...(markdown ? { reportMd: stagedMdPath } : {}),
      ...(stagedPatchPath ? { patchFile: stagedPatchPath } : {}),
    },
    ...(checkedOutBranch ? { checkedOutBranch } : {}),
    ...(applied ? { applyResult: applied } : {}),
    nextAction: applied?.applied
      ? 'Run `node --test` to verify the applied fix before merging or releasing.'
      : patch
        ? `Inspect ${stagedPatchPath} and run with --apply true (or --checkout review/${safeFolder}) to apply.`
        : `Inspect ${stagedJsonPath} to reproduce and fix the reported incident.`,
  };
}
