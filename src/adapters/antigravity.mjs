import { homedir } from 'node:os';
import { callAntigravitySidecar } from '../antigravity-sidecar.mjs';
import { readAntigravityTranscript } from '../antigravity-transcript.mjs';
import { AGENTS, KINDS, isExternalAddress } from '../protocol.mjs';
import { handOffPrompt } from '../large-body.mjs';
function discoveryError(code, message) {
  return Object.assign(new Error(message), { code,
    delivery: { submitted: false, phase: 'preflight', retryable: false } });
}
export async function discoverAntigravity({ home, timeoutMs = 15000, sidecar = callAntigravitySidecar } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw new Error('Invalid Antigravity discovery timeout');
  return sidecar('ping', {}, { home, timeoutMs });
}

const USER_INPUT = 'CORTEX_STEP_TYPE_USER_INPUT';
const AGENT_INPUT = 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE';
const ERROR_STEP = 'CORTEX_STEP_TYPE_ERROR_MESSAGE';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIDECAR_TRANSPORT = 'antigravity-sidecar';
const TRANSCRIPT_SOURCE = 'antigravity-transcript';
const PEER_INPUT = /^\[agent-bridge v1 \| ([a-z][a-z0-9:-]*) → gemini \| ([a-z-]+)\]\r?\nMessage ID: ([^\r\n]+)\r?\n/;

function requireSidecarOptions(options) {
  if (options.connection !== undefined || options.rpc !== undefined || options.runAgentApi !== undefined) {
    throw new TypeError('Antigravity test transport overrides require a managed Sidecar callback.');
  }
}

function bridgeHeader(message) {
  if (!UUID.test(message?.id ?? '') || !KINDS.includes(message.kind)
    || !(AGENTS.includes(message.from) || (message.kind === 'task' && isExternalAddress(message.from)))) return undefined;
  const prefix = `[agent-bridge v1 | ${message.from} → gemini | ${message.kind}]\nMessage ID: ${message.id}\n`;
  return message.correlationId === undefined ? prefix
    : UUID.test(message.correlationId) ? `${prefix}Correlation ID: ${message.correlationId}\n` : undefined;
}

function inputText(step) {
  if (step.type === USER_INPUT) return step.userInput?.userResponse
    || step.userInput?.items?.map(item => item.text).filter(Boolean).join('\n') || '';
  if (step.type === AGENT_INPUT && step.systemMessage?.agentMessage) {
    return step.systemMessage.agentMessage.content || '';
  }
  return null;
}

function stepIndex(step, fallback) {
  return step.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? fallback;
}

function executorErrorCode(step) {
  const error = step.errorMessage?.error;
  const text = typeof error === 'string' ? error
    : [error?.userErrorMessage, error?.shortError, error?.fullError].filter(value => typeof value === 'string').join('\n');
  if (/plan model not specified|must specify a valid model/i.test(text)) return 'plan-model-not-specified';
  if (/The stream was interrupted\. Please continue the task you were working on\./i.test(text)) return 'stream-interrupted';
  return 'executor-error';
}

function activityStep(step, index) {
  const sourceIndex = stepIndex(step, index), createdAt = step.metadata?.createdAt ?? step.createdAt;
  return { stepIndex: Number.isSafeInteger(sourceIndex) && sourceIndex >= 0 ? sourceIndex : index,
    ...(/^CORTEX_STEP_TYPE_[A-Z_]{1,80}$/.test(step.type ?? '') ? { type: step.type } : {}),
    ...(/^CORTEX_STEP_STATUS_[A-Z_]{1,80}$/.test(step.status ?? '') ? { status: step.status } : {}),
    ...(UUID.test(step.metadata?.executionId ?? '') ? { executionId: step.metadata.executionId } : {}),
    ...(typeof createdAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(createdAt)
      && Number.isFinite(Date.parse(createdAt)) ? { createdAt } : {}) };
}

/** Later inputs are chronology, not proof of recovery/correlation with this request. */
function laterActivity(steps, start, complete) {
  if (start >= steps.length) return undefined;
  let latestInput = start, latestError;
  for (let index = start; index < steps.length; index++) {
    const step = steps[index];
    if (inputText(step) !== null) latestInput = index;
    if (step.type === ERROR_STEP) {
      const errorId = step.errorMessage?.error?.errorId;
      latestError = { ...activityStep(step, index), kind: 'executor-error', reasonCode: executorErrorCode(step),
        ...(/^[0-9a-f-]{36}-\d+$/i.test(errorId ?? '') ? { errorId } : {}),
        arrayIndex: index };
    }
  }
  const input = activityStep(steps[latestInput], latestInput);
  if (latestError) {
    latestError.afterLatestInput = latestError.arrayIndex > latestInput;
    delete latestError.arrayIndex;
    latestError.executionMatchesLatestInput = latestError.executionId && input.executionId
      ? latestError.executionId === input.executionId : null;
  }
  return { relationship: 'later-input-unattributed', historyComplete: complete,
    latestInput: input, ...(latestError ? { latestError } : {}),
    latestStep: activityStep(steps.at(-1), steps.length - 1), completion: 'unverified' };
}

function observation(target, fields) {
  return { transport: SIDECAR_TRANSPORT, conversationId: target.conversationId,
    observedAt: new Date().toISOString(), ...fields };
}

function blocked(target, reasonCode, nextAction) {
  const result = observation(target, { state: 'send-blocked', executionState: 'not-started',
    transportState: 'not-submitted', reasonCode, nextAction });
  return { state: 'send-blocked', transport: result.transport, observation: result };
}

/** Only explicit bridge headers identify a request. Mentions, tool output and thinking do not. */
export function observeAntigravityTrajectory(target, message, result) {
  const steps = result.trajectory?.steps ?? [];
  const complete = result.historyComplete ?? ((result.numTotalSteps ?? steps.length) <= steps.length);
  const prefix = bridgeHeader(message);
  let input = -1, matchingInputs = 0;
  for (let i = 0; prefix && i < steps.length; i++) {
    const text = inputText(steps[i]);
    if (typeof text !== 'string' || !text.replaceAll('\r\n', '\n').startsWith(prefix)) continue;
    input = i;
    matchingInputs++;
  }
  const common = { conversationStatus: result.status, recipientObserved: matchingInputs === 1,
    evidence: { source: TRANSCRIPT_SOURCE, historyComplete: complete, totalSteps: result.numTotalSteps ?? steps.length, matchingInputs } };
  if (!common.recipientObserved) return observation(target, { ...common, state: 'delivery-unconfirmed',
    executionState: 'unknown', reasonCode: matchingInputs > 1 ? 'matching-input-ambiguous' : 'matching-input-not-observed',
    nextAction: 'Check the recipient or its completion event; do not resend automatically.' });
  let end = steps.length;
  for (let i = input + 1; i < steps.length; i++) {
    if (inputText(steps[i]) !== null) { end = i; break; }
  }
  const activity = laterActivity(steps, end, complete);
  if (activity) common.laterActivity = activity;
  const executionId = steps[input].metadata?.executionId;
  const createdAt = activityStep(steps[input], input).createdAt;
  const evidence = { ...common.evidence, inputStepIndex: stepIndex(steps[input], input), ...(createdAt ? { inputCreatedAt: createdAt } : {}),
    ...(UUID.test(executionId ?? '') ? { executionId } : {}) };
  for (let i = input + 1; i < end; i++) {
    const step = steps[i];
    if (step.type !== ERROR_STEP) continue;
    if (executionId && step.metadata?.executionId && step.metadata.executionId !== executionId) continue;
    const error = step.errorMessage?.error;
    const errorId = error?.errorId;
    return observation(target, { ...common, state: 'execution-failed', executionState: 'failed',
      reasonCode: executorErrorCode(step),
      evidence: { ...evidence, errorStepIndex: stepIndex(step, i),
        ...(/^[0-9a-f-]{36}-\d+$/i.test(errorId ?? '') ? { errorId } : {}) },
      nextAction: 'Inspect the existing conversation and recovery evidence before any resubmission.' });
  }
  const progressed = steps.slice(input + 1, end).some(step =>
    step.type !== ERROR_STEP && (step.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' || step.type === 'CORTEX_STEP_TYPE_GENERIC')
    && (!executionId || !step.metadata?.executionId || step.metadata.executionId === executionId));
  const running = complete && end === steps.length && progressed && result.status === 'CASCADE_RUN_STATUS_RUNNING';
  return observation(target, { ...common, state: running ? 'execution-running' : 'recipient-observed',
    executionState: running ? 'running' : 'unverified', evidence,
    reasonCode: running ? 'matching-execution-running' : 'input-observed-task-completion-unverified',
    nextAction: 'Wait for the existing task completion event; do not resend.' });
}

/** One read-only snapshot. A global RUNNING status never hides an earlier request's executor error. */
async function readSidecarConversation(target, { home = homedir() } = {}, options = {}) {
  requireSidecarOptions(options);
  if (!UUID.test(target.conversationId ?? '')) {
    throw discoveryError('ANTIGRAVITY_TARGET_MISMATCH', 'Use the registered Antigravity conversation ID');
  }
  const sidecar = options.sidecar ?? callAntigravitySidecar;
  const metadata = await sidecar('metadata', { conversationId: target.conversationId }, { home, timeoutMs: options.timeoutMs });
  if (metadata?.conversationId !== target.conversationId || (target.projectId && metadata.projectId !== target.projectId)) {
    throw discoveryError('ANTIGRAVITY_TARGET_MISMATCH', 'Antigravity conversation or project does not match the registered target');
  }
  const readTranscript = options.readTranscript ?? readAntigravityTranscript;
  return { ...await readTranscript(home, target.conversationId), status: metadata.status };
}

export async function inspectAntigravity(target, config, message, options = {}) {
  try {
    return observeAntigravityTrajectory(target, message, await readSidecarConversation(target, config, options));
  } catch (error) {
    return observation(target, { state: 'delivery-unconfirmed', executionState: 'unknown',
      reasonCode: error?.code === 'ANTIGRAVITY_TARGET_MISMATCH'
        ? 'conversation-identity-mismatch' : 'transcript-query-failed',
      nextAction: 'Inspect the existing conversation; do not resend automatically.' });
  }
}

/** Managed agentapi sends to the pinned chat and reuses its selected app settings. */
export async function sendAntigravity(target, prompt, config, message, options = {}) {
  requireSidecarOptions(options);
  const prefix = bridgeHeader(message);
  if (!UUID.test(target.conversationId ?? '') || !prefix || typeof prompt !== 'string') {
    return blocked(target, 'invalid-conversation-or-message-id', 'Use the registered conversation and a bridge message UUID.');
  }
  const fits = value => value.length + (value.match(/["\\]/g)?.length ?? 0) <= 29000 && !value.includes('\0');
  let promptFile;
  if (!fits(prompt) && options.bridgeRoot) {
    const handoff = await handOffPrompt(prompt, message, options.bridgeRoot, 'gemini-prompt');
    prompt = handoff.prompt;
    promptFile = handoff.file;
  }
  if (!fits(prompt)) return blocked(target, 'agentapi-content-too-large',
    'Use a short bridge request referencing a shared task file. Nothing was sent.');
  if (!prompt.replaceAll('\r\n', '\n').startsWith(prefix)) {
    return blocked(target, 'bridge-message-header-mismatch', 'Use the bridge-rendered message for the pinned recipient. Nothing was sent.');
  }
  let accepted = false;
  try {
    const sidecar = options.sidecar ?? callAntigravitySidecar;
    const result = await sidecar('send', { conversationId: target.conversationId,
      ...(target.projectId ? { projectId: target.projectId } : {}), prompt },
    { home: config?.home, timeoutMs: options.timeoutMs ?? 22000 });
    accepted = result?.conversationId === target.conversationId && result.status === 'accepted';
  } catch (error) {
    if (error?.delivery?.submitted === false) {
      if (error.code === 'ANTIGRAVITY_TARGET_MISMATCH') {
        return blocked(target, 'conversation-identity-mismatch', 'Check the registered conversation and project. Nothing was sent.');
      }
      if (error.code === 'ANTIGRAVITY_AGENTAPI_UNAVAILABLE') {
        return blocked(target, 'agentapi-not-started', 'Check the managed Antigravity Sidecar installation. Nothing was sent.');
      }
      throw error;
    }
    // A lost response can follow a real submission. Query the transcript once and never replay here.
  }
  const observed = await inspectAntigravity(target, config, message, options);
  if (!accepted) return { state: 'delivery-error', transport: SIDECAR_TRANSPORT, observation: {
    ...observed, transportState: 'uncertain',
    ...(observed.state === 'delivery-unconfirmed' ? { reasonCode: 'agentapi-failed-or-timed-out' } : {})
  } };
  return { state: 'native-accepted', transport: SIDECAR_TRANSPORT, conversationId: target.conversationId,
    ...(promptFile ? { promptFile } : {}),
    observation: { ...observed, transportState: 'native-accepted' } };
}

export function formatAntigravitySteps(steps) {
  const messages = [];
  for (const step of steps ?? []) {
    if (step.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
      const text = step.userInput?.userResponse
        || step.userInput?.items?.map(item => item.text).filter(Boolean).join('\n') || '';
      if (text) messages.push({ type: 'user', text });
    } else if (step.type === AGENT_INPUT) {
      const text = inputText(step);
      const [, from, kind, id] = PEER_INPUT.exec(text ?? '') ?? [];
      if (bridgeHeader({ from, kind, id })) messages.push({ type: 'user', text });
    } else if (step.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
      const text = step.plannerResponse?.modifiedResponse || step.plannerResponse?.response || '';
      if (text) messages.push({ type: 'assistant', text });
    }
  }
  return messages.slice(-8);
}
export async function readAntigravity(target, config, options = {}) {
  const result = await readSidecarConversation(target, config, options);
  return {
    conversationId: target.conversationId, status: result.status,
    numTotalSteps: result.numTotalSteps,
    messages: formatAntigravitySteps(result.trajectory?.steps)
  };
}
