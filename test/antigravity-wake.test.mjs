import test from 'node:test';
import assert from 'node:assert/strict';
import { wakeAntigravity } from '../src/antigravity-wake.mjs';

const target = { conversationId: '1852506e-17f6-4b9e-a47c-4ef0f27e8b54', projectId: 'project-1' };
const outage = () => Object.assign(new Error('PRIVATE PROCESS DATA'), { code: 'ANTIGRAVITY_ENDPOINT_UNAVAILABLE' });

test('running Sidecar checks only the identity and project of the existing conversation', async () => {
  const calls = [];
  const result = await wakeAntigravity(target, {}, {
    launchApplication: async () => assert.fail('running application must not be relaunched'),
    sidecar: async (operation, payload) => { calls.push({ operation, payload }); return target; },
  });
  assert.deepEqual(calls, [{ operation: 'ping', payload: {} }, { operation: 'metadata', payload: { conversationId: target.conversationId } }]);
  assert.equal(result.ready, true);
  assert.equal(result.appStarted, false);
  assert.equal(result.method, 'managed-sidecar');
});

test('missing App launches once and waits for the Sidecar before checking the exact conversation', async () => {
  let discovered = 0, launched = 0, tick = 0;
  const paths = [];
  const result = await wakeAntigravity(target, { home: 'C:/owner' }, {
    now: () => tick, wait: async ms => { tick += ms; },
    isFile: async path => { paths.push(path); return true; },
    sidecarEnabled: async () => true, applicationRunning: async () => false,
    discover: async () => { if (++discovered < 3) throw outage(); return {}; },
    launchApplication: async path => { launched++; assert.match(path, /Antigravity\.exe$/); },
    sidecar: async () => target,
  });
  assert.equal(result.ready, true);
  assert.equal(result.appStarted, true);
  assert.equal(launched, 1);
  assert.equal(discovered, 3);
  assert.equal(paths.length, 2);
  assert.match(paths[0], new RegExp(target.conversationId + '\\.db$'));
});

test('a disabled sidecar or missing original prerequisites never starts the app', async () => {
  for (const [state, reason] of [['disabled', 'sidecar-not-enabled'], ['history', 'stored-conversation-unavailable'], ['app', 'app-executable-unavailable']]) {
    let checks = 0;
    const result = await wakeAntigravity(target, {}, {
      discover: async () => { throw outage(); }, sidecarEnabled: async () => state !== 'disabled',
      applicationRunning: async () => false, isFile: async () => ++checks === 1 ? state !== 'history' : false,
      launchApplication: async () => assert.fail('nothing should launch'), sidecar: async () => assert.fail('nothing should be queried'),
    });
    assert.equal(result.ready, false);
    assert.equal(result.reasonCode, reason);
  }
});

test('authentication, changed target, and query errors remain distinct', async () => {
  const observed = async value => wakeAntigravity(target, {}, { discover: async () => ({}), sidecar: async () => value });
  assert.equal((await observed({})).reasonCode, 'conversation-identity-unconfirmed');
  assert.equal((await observed({ ...target, projectId: 'changed' })).reasonCode, 'conversation-project-mismatch');
  assert.equal((await wakeAntigravity(target, {}, { discover: async () => { throw Object.assign(new Error('SECRET'),
    { code: 'ANTIGRAVITY_CREDENTIAL_UNAVAILABLE' }); } })).reasonCode, 'endpoint-not-recoverable');
  const failed = await wakeAntigravity(target, {}, { discover: async () => ({}), sidecar: async () => { throw new Error('SECRET'); } });
  assert.equal(failed.reasonCode, 'conversation-metadata-unavailable');
  assert.doesNotMatch(JSON.stringify(failed), /SECRET|PRIVATE/);
  assert.equal((await wakeAntigravity({ conversationId: '../bad' })).reasonCode, 'invalid-conversation-id');
});

test('running app with an unready Sidecar receives one bounded readiness wait', async () => {
  let tick = 0, discoveries = 0;
  const result = await wakeAntigravity(target, {}, { wakeTimeoutMs: 1000,
    now: () => tick, wait: async ms => { tick += ms; }, sidecarEnabled: async () => true, applicationRunning: async () => true,
    discover: async () => { discoveries++; throw outage(); },
    launchApplication: async () => assert.fail('a running app must not be replaced'),
  });
  assert.equal(result.reasonCode, 'app-readiness-timeout');
  assert.equal(tick, 1000);
  assert.equal(discoveries, 3);
});

test('an expired discovery has no launch or sidecar side effects', async () => {
  let tick = 0;
  const result = await wakeAntigravity(target, {}, { wakeTimeoutMs: 1000, now: () => tick,
    discover: async ({ timeoutMs }) => { assert.equal(timeoutMs, 1000); tick = 1200; throw outage(); },
    sidecarEnabled: async () => assert.fail('expired work must stop'),
  });
  assert.equal(result.reasonCode, 'app-readiness-timeout');
});
