import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverAntigravity, formatAntigravitySteps } from '../src/adapters/antigravity.mjs';
import { callAntigravitySidecar } from '../src/antigravity-sidecar.mjs';

test('Node tests cannot contact the active Antigravity profile', async () => {
  assert.ok(process.env.NODE_TEST_CONTEXT);
  await assert.rejects(callAntigravitySidecar('ping'), { code: 'ANTIGRAVITY_ENDPOINT_UNAVAILABLE' });
});

test('Antigravity discovery uses the managed Sidecar ping', async () => {
  const status = { pid: 42, transport: 'antigravity-sidecar' };
  const result = await discoverAntigravity({ home: 'fixture-home', timeoutMs: 2000,
    sidecar: async (operation, payload, options) => {
      assert.equal(operation, 'ping');
      assert.deepEqual(payload, {});
      assert.deepEqual(options, { home: 'fixture-home', timeoutMs: 2000 });
      return status;
    }
  });
  assert.deepEqual(result, status);
});

test('formatAntigravitySteps allowlist extracts only public text and drops internal thinking/tools', () => {
  const sampleSteps = [
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      userInput: {
        items: [{ text: '사용자 요청 메시지' }],
        userResponse: '사용자 요청 메시지'
      }
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      plannerResponse: {
        thinking: '비밀 추론 과정: 시스템 프롬프트 및 내부 판단...',
        rawThinking: 'raw CoT...',
        toolCalls: [{ toolName: 'run_command', args: { command: 'secret.sh' } }],
        response: '사용자에게 공개되는 최종 답변입니다.'
      }
    },
    {
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      runCommand: { commandLine: 'dir' }
    }
  ];

  const result = formatAntigravitySteps(sampleSteps);
  assert.equal(result.length, 2);
  assert.deepEqual(result[0], { type: 'user', text: '사용자 요청 메시지' });
  assert.deepEqual(result[1], { type: 'assistant', text: '사용자에게 공개되는 최종 답변입니다.' });

  // 누출 방지 단언: thinking, rawThinking, toolCalls가 결과에 일절 없어야 함
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('비밀 추론 과정'), false);
  assert.equal(serialized.includes('raw CoT'), false);
  assert.equal(serialized.includes('secret.sh'), false);
});
