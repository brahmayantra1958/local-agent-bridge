import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/;
const ERROR_ID = /^[0-9a-f-]{36}-\d+$/i;
const JOIN_CODE = /^ab-join-[a-f0-9]{16}$/;
const MAX_LINE_CHARS = 16 * 1024 * 1024;
const MODEL = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i;
const BRIDGE_INPUT = /^\[agent-bridge v1 \| (?:codex|claude|gemini|ext:[a-z][a-z0-9-]{1,31}) → gemini \| [a-z-]+\]\nMessage ID: [0-9a-f-]{36}\n/i;
const SYSTEM_WRAPPER = /^The following is a <SYSTEM_MESSAGE> not actually sent by the user\. It is provided by the system as important information to pay attention to\.\n\n<SYSTEM_MESSAGE>\n\[Message\] timestamp=[\dT:.-]+Z sender=system priority=MESSAGE_PRIORITY_HIGH content=/;
const PUBLIC_TYPES = new Set(['USER_INPUT', 'SYSTEM_MESSAGE', 'PLANNER_RESPONSE', 'ERROR_MESSAGE', 'GENERIC']);
const STATUSES = new Set(['DONE', 'RUNNING', 'ERROR', 'CANCELLED', 'QUEUED', 'UNSPECIFIED']);

function bridgeSystemInput(content) {
  const normalized = content.replaceAll('\r\n', '\n');
  const wrapper = SYSTEM_WRAPPER.exec(normalized);
  const input = wrapper ? normalized.slice(wrapper[0].length).replace(/\n<\/SYSTEM_MESSAGE>\s*$/, '') : normalized;
  return BRIDGE_INPUT.test(input) ? input : '';
}

function safeError(error) {
  const details = typeof error === 'string' ? error : [
    error?.userErrorMessage, error?.shortError, error?.fullError
  ].filter(value => typeof value === 'string').join('\n');
  const userErrorMessage = /plan model not specified|must specify a valid model/i.test(details)
    ? 'plan model not specified'
    : /The stream was interrupted\. Please continue the task you were working on\./i.test(details)
      ? 'The stream was interrupted. Please continue the task you were working on.'
      : 'Antigravity executor error';
  const id = error?.errorId;
  return { userErrorMessage, ...(ERROR_ID.test(id ?? '') ? { errorId: id } : {}) };
}

function transcriptStep(row) {
  const content = typeof row.content === 'string' ? row.content : '';
  const step = {
    type: 'CORTEX_STEP_TYPE_' + (PUBLIC_TYPES.has(row.type) ? row.type : 'UNSPECIFIED'),
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: row.step_index },
      ...(TIMESTAMP.test(row.created_at ?? '') && Number.isFinite(Date.parse(row.created_at))
        ? { createdAt: row.created_at } : {}),
      ...(row.source === 'MODEL' && MODEL.test(row.model ?? '') ? { generatorModel: row.model } : {}),
      ...(UUID.test(row.execution_id ?? '') ? { executionId: row.execution_id } : {})
    },
    ...(STATUSES.has(row.status) ? { status: 'CORTEX_STEP_STATUS_' + row.status } : {})
  };

  if (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT') {
    step.userInput = { userResponse: content };
  } else if (row.type === 'USER_INPUT') {
    step.type = 'CORTEX_STEP_TYPE_UNSPECIFIED';
  } else if (row.type === 'SYSTEM_MESSAGE' && row.source === 'SYSTEM') {
    const input = bridgeSystemInput(content);
    if (input) step.systemMessage = { agentMessage: { content: input } };
  } else if (row.type === 'ERROR_MESSAGE' && row.source === 'SYSTEM') {
    step.errorMessage = { error: safeError(row.error) };
  } else if (row.type === 'ERROR_MESSAGE') {
    step.type = 'CORTEX_STEP_TYPE_UNSPECIFIED';
  } else if (row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL' && !row.tool_calls?.length && content) {
    step.plannerResponse = { response: content };
  }
  return step;
}

function transcriptUnavailable() {
  return Object.assign(new Error('Antigravity conversation transcript is unavailable'), {
    code: 'ANTIGRAVITY_TRANSCRIPT_UNAVAILABLE'
  });
}

function containsJoinCommand(row, command) {
  if (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT') {
    return typeof row.content === 'string' && command.test(row.content);
  }
  return row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL' && Array.isArray(row.tool_calls)
    && row.tool_calls.some(call => call?.name === 'run_command' && typeof call.args?.CommandLine === 'string'
      && command.test(call.args.CommandLine));
}

function containsCommandMarkers(row, forms) {
  return row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL' && Array.isArray(row.tool_calls)
    && row.tool_calls.some(call => call?.name === 'run_command' && typeof call.args?.CommandLine === 'string'
      && forms.every(variants => variants.some(value => call.args.CommandLine.includes(value))));
}

/** Read the official hooks transcript without returning tool calls, thinking, or private system rows. */
export async function readAntigravityTranscript(home, conversationId, { joinCode, commandMarkers } = {}) {
  if (!UUID.test(conversationId ?? '')) throw transcriptUnavailable();
  const path = join(home, '.gemini', 'antigravity', 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  const joinCommand = JOIN_CODE.test(joinCode ?? '')
    ? new RegExp('(?:^|[\\s"\';&|])join\\s+--agent\\s+gemini\\s+--code\\s+' + joinCode + '(?=$|[\\s"\';&|])')
    : null;
  const byIndex = new Map();
  let pending = '', skipped = false, joinCodeObserved = false, commandObserved = false;
  try {
    if (!(await stat(path)).isFile()) throw transcriptUnavailable();
    for await (const chunk of createReadStream(path, { encoding: 'utf8' })) {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      if (pending.length > MAX_LINE_CHARS) throw transcriptUnavailable();
      for (const line of lines) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); }
        catch { skipped = true; continue; }
        if (!Number.isSafeInteger(row?.step_index) || row.step_index < 0) {
          skipped = true;
          continue;
        }
        if (!joinCodeObserved && joinCommand) joinCodeObserved = containsJoinCommand(row, joinCommand);
        if (!commandObserved && commandMarkers?.length) commandObserved = containsCommandMarkers(row, commandMarkers);
        byIndex.set(row.step_index, transcriptStep(row));
      }
    }
  } catch {
    throw transcriptUnavailable();
  }
  if (!byIndex.size) throw transcriptUnavailable();
  const indexes = [...byIndex.keys()].sort((left, right) => left - right);
  const numTotalSteps = indexes.at(-1) + 1;
  return {
    source: 'antigravity-transcript',
    numTotalSteps,
    historyComplete: !skipped && !pending && indexes.length === numTotalSteps,
    ...(joinCode !== undefined ? { joinCodeObserved } : {}),
    ...(commandMarkers !== undefined ? { commandObserved } : {}),
    trajectory: { cascadeId: conversationId, steps: indexes.map(index => byIndex.get(index)) }
  };
}
