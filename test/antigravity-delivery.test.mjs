import test from 'node:test';
import assert from 'node:assert/strict';
import { observeAntigravityTrajectory, inspectAntigravity, readAntigravity, sendAntigravity } from '../src/adapters/antigravity.mjs';

const target = { conversationId: 'cb1321e8-0ffd-4a34-a38e-6293568f96f6' };
const message = { id: '6d16e05c-3604-43ee-abec-d8f57d4dc055', from: 'codex', kind: 'task' };
const prompt = `[agent-bridge v1 | codex → gemini | task]\nMessage ID: ${message.id}\nCorrelation ID: ${message.id}\nPRIVATE CASE BODY`;
const execId = '17a1ef21-60e5-4f1a-811a-df0a4424db24';
const input = (text = prompt) => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT',
  metadata: { executionId: execId }, userInput: { userResponse: text } });
const agentInput = (text = prompt) => ({ type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
  metadata: { executionId: execId }, systemMessage: { agentMessage: { content: text } } });
const failed = { type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', errorMessage: { error: {
  userErrorMessage: 'failed to construct executor: plan model not specified; you must specify a valid model',
  errorId: '39d6746e-790d-406f-a1f7-004295807c92-5',
  fullError: 'PRIVATE CASE BODY', modelErrorMessage: 'PRIVATE MODEL DETAIL'
} } };
const progress = { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { executionId: execId },
  plannerResponse: { response: 'PRIVATE PUBLIC RESPONSE', thinking: 'PRIVATE THINKING' } };
const trajectory = (steps, status = 'CASCADE_RUN_STATUS_RUNNING') => ({ status, numTotalSteps: steps.length, trajectory: { cascadeId: target.conversationId, steps } });

test('executor failure remains tied to its original input even after another task resumes', () => {
  const result = observeAntigravityTrajectory(target, message, trajectory([
    input('earlier input'), input(), failed, agentInput(`Recovery of ${message.id}`), progress
  ]));
  assert.equal(result.state, 'execution-failed');
  assert.equal(result.recipientObserved, true);
  assert.equal(result.transport, 'antigravity-sidecar');
  assert.equal(result.reasonCode, 'plan-model-not-specified');
  assert.equal(result.conversationStatus, 'CASCADE_RUN_STATUS_RUNNING');
  assert.equal(result.evidence.inputStepIndex, 1);
  assert.equal(result.evidence.errorStepIndex, 2);
  assert.equal(result.evidence.errorId, '39d6746e-790d-406f-a1f7-004295807c92-5');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|SECRET/);
});

test('official agent messages with the exact bridge header can prove execution', () => {
  const result = observeAntigravityTrajectory(target, message, trajectory([agentInput(), progress]));
  assert.equal(result.state, 'execution-running');
  assert.equal(result.transport, 'antigravity-sidecar');
  assert.equal(result.evidence.executionId, execId);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test('mentions, assistant text, unrelated errors and global RUNNING cannot prove this request ran', () => {
  const result = observeAntigravityTrajectory(target, message, trajectory([
    input(`Discuss ${message.id}`), failed, { ...progress, plannerResponse: { response: prompt } }
  ]));
  assert.equal(result.state, 'delivery-unconfirmed');
  assert.equal(result.recipientObserved, false);
  const old = observeAntigravityTrajectory(target, message, trajectory([input(), input('other task'), failed]));
  assert.equal(old.state, 'recipient-observed');
  assert.equal(old.reasonCode, 'input-observed-task-completion-unverified');
});

test('incomplete trajectory and input alone do not imply started or completed', () => {
  const incomplete = { ...trajectory([input(), progress]), numTotalSteps: 50 };
  assert.equal(observeAntigravityTrajectory(target, message, incomplete).state, 'recipient-observed');
  assert.equal(observeAntigravityTrajectory(target, message, trajectory([input()])).state, 'recipient-observed');
  assert.equal(observeAntigravityTrajectory(target, message, trajectory([input(), progress], 'CASCADE_RUN_STATUS_IDLE')).state, 'recipient-observed');
});

test('inspection performs one read-only metadata query and hides native error text', async () => {
  const calls = [];
  const result = await inspectAntigravity(target, {}, message, {
    sidecar: async (operation, payload) => {
      calls.push({ operation, payload });
      throw new Error('SECRET PRIVATE CASE BODY');
    },
    readTranscript: async () => assert.fail('metadata must match before reading the transcript')
  });
  assert.deepEqual(calls, [{ operation: 'metadata', payload: target }]);
  assert.equal(result.reasonCode, 'transcript-query-failed');
  assert.doesNotMatch(JSON.stringify(result), /SECRET|PRIVATE/);
});

test('oversize content and a mismatched header are blocked before contacting the Sidecar', async () => {
  const options = { sidecar: async () => assert.fail('must not contact the Sidecar') };
  const oversize = await sendAntigravity(target, 'a'.repeat(31000), {}, message, options);
  assert.equal(oversize.observation.reasonCode, 'agentapi-content-too-large');
  const wrongHeader = await sendAntigravity(target, prompt.replace(message.id, execId), {}, message, options);
  assert.equal(wrongHeader.observation.reasonCode, 'bridge-message-header-mismatch');
  assert.equal(wrongHeader.observation.transportState, 'not-submitted');
});

test('uncertain native submission is observed once and never replayed or leaked', async () => {
  const operations = [];
  const result = await sendAntigravity(target, prompt, {}, message, {
    sidecar: async operation => {
      operations.push(operation);
      if (operation === 'send') throw Object.assign(new Error('PRIVATE argv SECRET'), {
        code: 'ANTIGRAVITY_AGENTAPI_UNCERTAIN', delivery: { submitted: true, phase: 'response', retryable: false }
      });
      return { ...target, status: 'CASCADE_RUN_STATUS_IDLE' };
    },
    readTranscript: async () => trajectory([input('another input')])
  });
  assert.deepEqual(operations, ['send', 'metadata']);
  assert.equal(result.state, 'delivery-error');
  assert.equal(result.observation.transportState, 'uncertain');
  assert.equal(result.observation.reasonCode, 'agentapi-failed-or-timed-out');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|SECRET/);
});

test('confirmed agentapi start and target failures block without another call', async () => {
  for (const [code, reason] of [
    ['ANTIGRAVITY_AGENTAPI_UNAVAILABLE', 'agentapi-not-started'],
    ['ANTIGRAVITY_TARGET_MISMATCH', 'conversation-identity-mismatch']
  ]) {
    const operations = [];
    const result = await sendAntigravity(target, prompt, {}, message, {
      sidecar: async operation => {
        operations.push(operation);
        throw Object.assign(new Error('PRIVATE native response'), {
          code, delivery: { submitted: false, phase: 'preflight', retryable: false }
        });
      }
    });
    assert.deepEqual(operations, ['send']);
    assert.equal(result.observation.transportState, 'not-submitted');
    assert.equal(result.observation.reasonCode, reason);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  }
});

test('unavailable target and authentication failure preserve distinct preflight diagnostics', async () => {
  for (const code of ['ANTIGRAVITY_TARGET_UNAVAILABLE', 'ANTIGRAVITY_CREDENTIAL_UNAVAILABLE']) {
    const delivery = { submitted: false, phase: 'preflight', retryable: false };
    await assert.rejects(() => sendAntigravity(target, prompt, {}, message, {
      sidecar: async operation => {
        assert.equal(operation, 'send');
        throw Object.assign(new Error(code), { code, delivery });
      }
    }), { code, delivery });
  }
});

test('managed Sidecar sends to the pinned chat once and requires a separate matching transcript input', async () => {
  const pinned = { ...target, projectId: 'registered-project' };
  const envelope = { ...message, correlationId: message.id };
  const home = 'fixture-home';
  let steps = [input('prior context')];
  const operations = [];
  const options = {
    sidecar: async (operation, payload, settings) => {
      operations.push(operation);
      assert.equal(settings.home, home);
      if (operation === 'send') {
        assert.deepEqual(payload, { ...pinned, prompt });
        return { conversationId: target.conversationId, status: 'accepted' };
      }
      assert.equal(operation, 'metadata');
      assert.deepEqual(payload, target);
      return { ...pinned, status: 'CASCADE_RUN_STATUS_IDLE' };
    },
    readTranscript: async (transcriptHome, conversationId) => {
      assert.equal(transcriptHome, home);
      assert.equal(conversationId, target.conversationId);
      return trajectory(steps);
    }
  };
  const sent = await sendAntigravity(pinned, prompt, { home }, envelope, options);
  assert.deepEqual(operations, ['send', 'metadata']);
  assert.equal(sent.state, 'native-accepted');
  assert.equal(sent.observation.state, 'delivery-unconfirmed');
  assert.equal(sent.observation.evidence.matchingInputs, 0);

  steps = [agentInput(prompt.replace(`Correlation ID: ${message.id}`, `Correlation ID: ${execId}`)), agentInput(), progress];
  const seen = await inspectAntigravity(pinned, { home }, envelope, options);
  assert.equal(seen.state, 'recipient-observed');
  assert.equal(seen.evidence.source, 'antigravity-transcript');
  assert.equal(seen.evidence.matchingInputs, 1);
  assert.equal(seen.evidence.inputStepIndex, 1);
  assert.doesNotMatch(JSON.stringify(seen), /PRIVATE/);

  const history = await readAntigravity(pinned, { home }, options);
  assert.equal(history.messages[1].text, prompt);
  assert.deepEqual(history.messages[2], { type: 'assistant', text: 'PRIVATE PUBLIC RESPONSE' });
  assert.doesNotMatch(JSON.stringify(history), /PRIVATE THINKING/);

  steps.push(agentInput());
  const ambiguous = await inspectAntigravity(pinned, { home }, envelope, options);
  assert.equal(ambiguous.reasonCode, 'matching-input-ambiguous');
  assert.equal(ambiguous.recipientObserved, false);
  assert.equal(ambiguous.evidence.matchingInputs, 2);
  assert.equal(operations.filter(operation => operation === 'send').length, 1);
});

test('managed Sidecar treats mismatched acknowledgements as uncertain and rejects wrong project reads', async () => {
  const pinned = { ...target, projectId: 'registered-project' };
  const operations = [];
  const options = {
    sidecar: async operation => {
      operations.push(operation);
      if (operation === 'send') return { conversationId: execId, status: 'accepted' };
      return { ...target, projectId: 'wrong-project' };
    },
    readTranscript: async () => assert.fail('a different project must never expose transcript text')
  };
  const sent = await sendAntigravity(pinned, prompt, {}, message, options);
  assert.equal(sent.state, 'delivery-error');
  assert.equal(sent.observation.transportState, 'uncertain');
  await assert.rejects(() => readAntigravity(pinned, {}, options), { code: 'ANTIGRAVITY_TARGET_MISMATCH' });
  assert.deepEqual(operations, ['send', 'metadata', 'metadata']);
});
