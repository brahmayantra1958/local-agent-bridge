import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAntigravityTranscript } from '../src/antigravity-transcript.mjs';

const conversationId = '1852506e-17f6-4b9e-a47c-4ef0f27e8b54';
const messageId = '21102d8d-6d5a-4ad7-9058-fc39b21c522e';
const joinCode = 'ab-join-ab1234cd5678ef00';
const time = '2026-11-04T04:29:31.882468800Z';
const input = '[agent-bridge v1 | codex → gemini | task]\nMessage ID: ' + messageId + '\n검증 전송';

async function transcript(t, rows, tail = '') {
  const home = await mkdtemp(join(tmpdir(), 'agent-bridge-transcript-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, '.gemini', 'antigravity', 'brain', conversationId, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'transcript.jsonl'), rows.map(row => JSON.stringify(row) + '\n').join('') + tail);
  return home;
}

test('unwraps only native bridge input, allows public assistant text, and redacts internal data', async t => {
  const wrapper = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. ' +
    'It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n' +
    '[Message] timestamp=2026-11-04T04:29:31Z sender=system priority=MESSAGE_PRIORITY_HIGH content=';
  const home = await transcript(t, [
    { step_index: 0, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'PRIVATE ROW\n' + input },
    { step_index: 1, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', created_at: time,
      content: wrapper + input + '\n</SYSTEM_MESSAGE>' },
    { step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', content: '공개 응답', thinking: 'PRIVATE THINKING' },
    { step_index: 3, type: 'GENERIC', source: 'MODEL', content: 'PRIVATE COMMAND OUTPUT' },
    { step_index: 4, type: 'ERROR_MESSAGE', source: 'SYSTEM',
      error: 'PRIVATE PATH: failed to construct executor: plan model not specified' }
  ]);
  const result = await readAntigravityTranscript(home, conversationId);
  const [unrelated, received, reply, toolOutput, failed] = result.trajectory.steps;
  assert.equal(result.trajectory.cascadeId, conversationId);
  assert.equal(result.historyComplete, true);
  assert.equal(result.numTotalSteps, 5);
  assert.equal(unrelated.systemMessage, undefined);
  assert.equal(received.systemMessage.agentMessage.content, input);
  assert.equal(received.metadata.sourceTrajectoryStepInfo.stepIndex, 1);
  assert.equal(received.metadata.createdAt, time);
  assert.equal(reply.plannerResponse.response, '공개 응답');
  assert.equal(toolOutput.content, undefined);
  assert.equal(failed.errorMessage.error.userErrorMessage, 'plan model not specified');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test('correlates the exact registration command without exposing its tool call or a partial write', async t => {
  const home = await transcript(t, [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'public question' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'PRIVATE TOOL PREFACE',
      tool_calls: [{ name: 'run_command',
        args: { CommandLine: 'node "PRIVATE PATH" join --agent gemini --code ' + joinCode } }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL',
      content: 'join --agent gemini --code ab-join-1111111111111111' }
  ], '{"type":"USER_INPUT"');
  const result = await readAntigravityTranscript(home, conversationId, { joinCode });
  assert.equal(result.trajectory.steps[0].userInput.userResponse, 'public question');
  assert.equal(result.joinCodeObserved, true);
  assert.equal(result.historyComplete, false);
  assert.equal(result.numTotalSteps, 3);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|ab-join-/);
  const unrelated = await readAntigravityTranscript(home, conversationId, { joinCode: 'ab-join-1111111111111111' });
  assert.equal(unrelated.joinCodeObserved, false);
});

test('rejects missing or invalid transcript identities with a stable redacted error', async () => {
  for (const id of ['../private', '07045639-fc19-4bc1-9a93-3752a5083cc4']) {
    await assert.rejects(() => readAntigravityTranscript(tmpdir(), id), {
      code: 'ANTIGRAVITY_TRANSCRIPT_UNAVAILABLE', message: 'Antigravity conversation transcript is unavailable'
    });
  }
});
