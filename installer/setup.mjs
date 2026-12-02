#!/usr/bin/env node
// agent-bridge Setup (console): detect the installed apps, let the user pick which
// to connect (two or three), install the rendered skill into each picked app and
// prepare the registration folder. Chats are registered afterwards, from each
// chat, with `join`. Nothing here changes an app's settings or permissions.
// The steps are the shared engine's (installer/engine.mjs), as in the Setup window.
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { AGENTS } from '../src/protocol.mjs';
import { recordIncident } from '../src/incident-repair.mjs';
import { DEFAULT_INSTALL_ROOT, SKILL_LABELS as LABEL, detectApps, renderSkills, planSkills, conflictsOf, receiptBase, writeReceipt,
  createInstallContext, runAllSteps, withSetupLock } from './engine.mjs';

const installRoot = DEFAULT_INSTALL_ROOT;
const USAGE = `Usage: setup.mjs [--apps codex,claude,gemini] [--non-interactive] [--replace-skills] [--dry-run]
                [--home DIR] [--state-root DIR] [--detect-file JSON]`;

function parseArgs(argv) {
  const flags = new Set(['--non-interactive', '--replace-skills', '--dry-run', '--help']);
  const valued = new Set(['--apps', '--home', '--state-root', '--detect-file']);
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (flags.has(arg)) options[arg.slice(2)] = true;
    else if (valued.has(arg) && argv[index + 1] !== undefined) options[arg.slice(2)] = argv[++index];
    else throw new Error('Unknown or incomplete argument: ' + arg + '\n' + USAGE);
  }
  return options;
}

function parseApps(text) {
  const apps = text.split(',').map(value => value.trim().toLowerCase()).filter(Boolean)
    .map(value => ({ antigravity: 'gemini', 'claude-desktop': 'claude' }[value] ?? value));
  const unknown = apps.filter(app => !AGENTS.includes(app));
  if (unknown.length) throw new Error('Unknown app: ' + unknown.join(', ') + ' (use codex, claude, gemini)');
  return AGENTS.filter(app => apps.includes(app));
}

async function chooseApps(detected, options) {
  if (options.apps) return parseApps(options.apps);
  const installed = AGENTS.filter(app => detected[app]?.installed);
  if (options['non-interactive']) return installed;
  console.log('\n설치된 앱');
  AGENTS.forEach((app, index) => console.log(`  ${index + 1}. ${LABEL[app]}  ${detected[app]?.installed
    ? '(설치됨' + (detected[app].version ? ' ' + detected[app].version : '') + ')' : '(찾지 못함)'}`));
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await prompt.question(`\n연결할 앱 번호를 쉼표로 입력하세요 (Enter = 설치된 앱 모두: ${installed.map(app => LABEL[app]).join(', ') || '없음'}): `)).trim();
    if (!answer) return installed;
    const picked = answer.split(/[,\s]+/).filter(Boolean).map(value => AGENTS[Number(value) - 1]);
    if (picked.some(app => !app)) throw new Error('1, 2, 3 중에서 고르세요.');
    return AGENTS.filter(app => picked.includes(app));
  } finally { prompt.close(); }
}

function printConflicts(conflicts) {
  console.log('\n이미 있는 스킬 파일과 충돌해 아무것도 바꾸지 않았습니다. 내용을 확인한 뒤 바꿔도 되면 -ReplaceSkills로 다시 실행하세요.');
  for (const conflict of conflicts) console.log(`  ${LABEL[conflict.app]}: ${conflict.target}\\${conflict.file} (${conflict.reason})`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { console.log(USAGE); return 0; }
  if (process.platform !== 'win32' && !options.home) throw new Error('agent-bridge는 Windows용입니다.');
  const home = resolve(options.home ?? homedir());
  const stateRoot = resolve(options['state-root'] ?? installRoot);
  const detected = options['detect-file'] ? JSON.parse(await readFile(options['detect-file'], 'utf8')) : await detectApps(home);
  const apps = await chooseApps(detected, options);
  const at = new Date(), dryRun = options['dry-run'] === true, replace = options['replace-skills'] === true;
  const record = fields => withSetupLock(stateRoot, async () =>
    writeReceipt(stateRoot, { ...await receiptBase({ installRoot, stateRoot, detected, apps, at }), ...fields }));

  if (apps.length < 2) {
    console.log('\n에이전트 브리지는 서로 다른 앱 두 개 이상(Codex·Claude·Antigravity 중)을 이어 줄 때 쓸 수 있습니다.');
    console.log(`지금 고른 앱: ${apps.map(app => LABEL[app]).join(', ') || '없음'}. 다른 앱을 하나 더 설치한 뒤 Setup을 다시 실행하세요.`);
    console.log('한 앱 안에서 여러 일을 나누려면 그 앱의 서브에이전트 기능을 쓰면 됩니다.');
    if (!dryRun) await record({ status: 'needs-two-apps' });
    return 3;
  }
  const notInstalled = apps.filter(app => !detected[app]?.installed);
  if (notInstalled.length) console.log(`\n주의: ${notInstalled.map(app => LABEL[app]).join(', ')}을(를) 찾지 못했습니다. 설치 후 그 앱에서 새 채팅을 열면 스킬이 보입니다.`);

  // Read-only plan first: a conflict or a dry run writes no skill file.
  const { files } = await renderSkills({ installRoot, stateRoot, apps });
  const plans = await planSkills({ home, apps, files, replace });
  const conflicts = conflictsOf(plans);
  if (conflicts.length) {
    printConflicts(conflicts);
    if (!dryRun) await record({ status: 'CONFLICT', conflicts });
    return 1;
  }
  if (dryRun) {
    console.log(JSON.stringify({ status: 'PLANNED', apps, skills: plans.map(plan => ({ app: plan.app, target: plan.destination,
      write: plan.changes.length, remove: plan.removals.length })) }, null, 2));
    return 0;
  }

  const ctx = createInstallContext({ home, installRoot, stateRoot, apps, replace, consent: 'plan', detected, now: () => at });
  try { await withSetupLock(stateRoot, () => runAllSteps(ctx)); }
  catch (error) {
    if (!error.conflicts) throw error;
    printConflicts(error.conflicts);
    await record({ status: 'CONFLICT', conflicts: error.conflicts });
    return 1;
  }
  const { installed, next } = ctx.results;

  console.log(`\n설치를 마쳤습니다. 연결할 앱: ${apps.map(app => LABEL[app]).join(', ')}`);
  for (const item of installed) console.log(`  스킬: ${LABEL[item.app]} → ${item.target}`);
  console.log('\n다음 단계');
  console.log('  1. 각 앱에서 함께 일할 채팅을 새로 엽니다. 스킬은 새로 연 채팅부터 보입니다.');
  console.log('  2. 그 채팅에 이렇게 말합니다: "에이전트 브리지에 이 채팅을 등록해줘"');
  console.log('  3. 모든 앱을 등록했으면 아무 채팅에서나: "브리지 연결 시험해줘"');
  console.log('\n채팅이 스킬을 못 찾으면, 그 채팅에 아래 명령을 실행하라고 말하세요.');
  for (const item of next) console.log(`  ${LABEL[item.app]}: ${item.command}`);
  console.log('  (Codex·Antigravity는 출력에 나온 next 명령을 한 번 더 실행합니다.)');
  return 0;
}

main().then(code => { process.exitCode = code; }, async error => {
  let incidentMeta = {};
  try {
    if (!process.argv.includes('--dry-run')) {
      const idx = process.argv.indexOf('--state-root');
      const stateRoot = idx >= 0 && process.argv[idx + 1] ? resolve(process.argv[idx + 1]) : installRoot;
      const rec = await recordIncident({ stateRoot, codeRoot: installRoot, surface: 'installer', command: 'setup', error });
      if (rec) incidentMeta = { incidentId: rec.incidentId };
    }
  } catch {}
  console.error(JSON.stringify({ error: error.message, ...incidentMeta }));
  process.exitCode = 1;
});
