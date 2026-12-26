import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, test } from 'node:test';

import type { ChatEngineOptions, ChatEvent, ChatResult } from '../../agent/chatEngine.js';
import { exportToolCallsWithTurns } from '../../agent/chatEngineObservability.js'
import { computeToolCallAggregates } from '../../agent/toolCallExport.js'
import { ChatEngine } from '../../agent/chatEngine.js';
import { ChatTurnTelemetryCollector } from '../../agent/chatTurnTelemetry.js';
import { createSessionEventLog, flushSessionEventLog, recordMutationBatch, recordToolProposed, recordToolStarted, recordToolTerminal, recordVerifierAttempt } from '../../agent/sessionEvents.js';
import { globalCostTracker } from '../../services/costTracker.js';
import { chatSessionDir } from '../../cli/runsLayout.js';
import { acquireSessionPolicyLease, type SessionPolicyLease } from '../../config/sessionPolicyLease.js';
import { loadExecutionPolicyRecord } from '../../config/executionPolicySelection.js';
import type { AgentTargetContext } from '../../services/targetResolver.js';
import {
  buildChatRunPayload,
  consumeChatStream,
  gatherChatPreflightContext,
  runChatEngineOnce,
} from './chatCore.js';

const EMPTY_USAGE = globalCostTracker.getSessionSummary();

function makeTarget(root: string): AgentTargetContext {
  return {
    targetRoot: root,
    workspaceRoot: null,
    project: null,
    source: 'cwd',
    cwd: root,
  };
}

function completedResult(answer: string): ChatResult {
  return {
    status: 'completed',
    answer,
    usage: EMPTY_USAGE,
    conversation: [],
  };
}

function failedResult(error: string): ChatResult {
  return {
    status: 'failed',
    answer: error,
    usage: EMPTY_USAGE,
    conversation: [],
  };
}

test('buildChatRunPayload maps completed ChatResult to ANSWER_READY', () => {
  const payload = buildChatRunPayload(completedResult('All good.'), {
    task: 'explain repo',
    project: 'babel-cli',
    projectRoot: '/tmp/project',
  });

  assert.equal(payload['status'], 'ANSWER_READY');
  assert.equal(payload['user_status'], 'success');
  assert.equal(payload['command'], 'run');
  assert.equal(payload['mode'], 'chat');
  assert.equal(payload['task'], 'explain repo');
  assert.equal(payload['project'], 'babel-cli');
  const routing = payload['routing'] as Record<string, unknown>;
  assert.equal(routing['orchestrator'], 'chat_engine');
  const answer = payload['answer'] as Record<string, unknown>;
  assert.equal(answer['answer'], 'All good.');
  // Slice 2/7: always emit turnRouting (+ alias) for campaign effort rollups
  assert.ok(Array.isArray(payload['turnRouting']));
  assert.ok(Array.isArray(payload['turn_routing']));
  assert.ok(Array.isArray(payload['policy_events']));
  assert.ok(Array.isArray(payload['policyEvents']));
});

test('buildChatRunPayload surfaces turnRouting effort fields for headless JSON', () => {
  const base = completedResult('patched');
  const payload = buildChatRunPayload(
    {
      ...base,
      turnRouting: [
        {
          turn: 0,
          phase: 'mutate',
          model: 'deepseek-v4-flash',
          input_tokens: 100,
          output_tokens: 20,
          cost_usd: 0.01,
          requested_reasoning_effort: 'medium',
          sent_reasoning_effort: 'high',
          observed_reasoning_effort: 'high',
          effort_aliased: true,
          effective_source: 'observed',
        },
      ],
      policyEvents: [{ at_turn: 0, kind: 'force_mutate_shadow' }],
    },
    { task: 'fix', projectRoot: '/tmp/project' },
  );
  const tr = payload['turnRouting'] as Array<Record<string, unknown>>;
  assert.equal(tr.length, 1);
  assert.equal(tr[0]!['requested_reasoning_effort'], 'medium');
  assert.equal(tr[0]!['sent_reasoning_effort'], 'high');
  assert.equal(tr[0]!['effort_aliased'], true);
  const pe = payload['policy_events'] as Array<Record<string, unknown>>;
  assert.equal(pe[0]!['kind'], 'force_mutate_shadow');
});

test('buildChatRunPayload exports existing turn telemetry without changing overlap or unknown values', () => {
  const collector = new ChatTurnTelemetryCollector(0, () => 10);
  collector.recordProviderSpan(8, 0, 8);
  collector.recordToolSpan('read_file', 'sample.ts', 4, true, 4, 8);
  const telemetry = collector.finalize({ turnId: 'headless-turn', taskClass: 'quick_inspect', cumulativeSessionTokens: 0 });
  for (const result of [completedResult('inspected'), failedResult('failed'), { ...failedResult('cancelled'), outcome: 'CANCELLED' as const }]) {
    const payload = buildChatRunPayload({ ...result, turnTelemetry: telemetry }, { task: 'inspect', projectRoot: '/tmp/project' });
    assert.deepEqual(payload['turnTelemetry'], telemetry);
    const serialized = JSON.parse(JSON.stringify(payload));
    assert.equal(serialized.turnTelemetry.timing.totalWallTimeMs, 10);
    assert.equal(serialized.turnTelemetry.timing.providerDurationMs, 8);
    assert.equal(serialized.turnTelemetry.timing.toolDurationMs, 4);
    assert.equal(serialized.turnTelemetry.timing.orchestrationOverheadMs, 2);
    assert.equal(serialized.turnTelemetry.timing.ttftMs, null);
    assert.equal(serialized.turnTelemetry.promptTokens, null);
    assert.equal(serialized.turnTelemetry.completionTokens, null);
  }
});

test('buildChatRunPayload omits unavailable turn telemetry', () => {
  for (const result of [completedResult('inspected'), failedResult('failed')]) {
    const payload = buildChatRunPayload(result, { task: 'inspect', projectRoot: '/tmp/project' });
    assert.equal(Object.hasOwn(payload, 'turnTelemetry'), false);
    assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(payload)), 'turnTelemetry'), false);
  }
});

test('buildChatRunPayload maps failed ChatResult to NEEDS_MORE_CONTEXT', () => {
  const payload = buildChatRunPayload(failedResult('rate limited'), {
    task: 'fix bug',
    projectRoot: '/tmp/project',
  });

  assert.equal(payload['status'], 'NEEDS_MORE_CONTEXT');
  assert.equal(payload['user_status'], 'blocked');
  const answer = payload['answer'] as Record<string, unknown>;
  assert.equal(answer['answer'], 'rate limited');
});

test('Pri-3: env_blocked payload forces ENV_BLOCKED + BLOCKED_EXTERNAL not policy', () => {
  const payload = buildChatRunPayload(
    {
      status: 'blocked',
      outcome: 'BLOCKED_POLICY', // mislabeled upstream — harness must correct
      answer: 'Verification could not start.',
      usage: completedResult('x').usage,
      conversation: [],
      toolCalls: [
        {
          tool: 'run_command',
          target: 'pytest',
          detail: 'Host executable launch failed',
          error: 'spawn pytest ENOENT',
          processExecuted: false,
          processCompleted: false,
        },
      ],
    },
    { task: 't', projectRoot: '/tmp/p' },
  );
  assert.equal(payload['env_blocked'], true);
  assert.equal(payload['status'], 'ENV_BLOCKED');
  assert.equal(payload['terminal_outcome'], 'BLOCKED_EXTERNAL');
  assert.equal(payload['failure_class_hint'], 'env_blocked');
});

test('buildChatRunPayload prefers TerminalOutcome for user_status and terminal_outcome', () => {
  const verified = buildChatRunPayload(
    {
      ...completedResult('done'),
      outcome: 'VERIFIED_COMPLETE',
    },
    { task: 't', projectRoot: '/tmp/p' },
  );
  assert.equal(verified['status'], 'ANSWER_READY');
  assert.equal(verified['user_status'], 'success');
  assert.equal(verified['terminal_outcome'], 'VERIFIED_COMPLETE');

  const unverified = buildChatRunPayload(
    {
      ...completedResult('patched'),
      outcome: 'UNVERIFIED_PATCH',
    },
    { task: 't', projectRoot: '/tmp/p' },
  );
  assert.equal(unverified['user_status'], 'not_verified');
  assert.equal(unverified['terminal_outcome'], 'UNVERIFIED_PATCH');

  const machineReadableUnverified = buildChatRunPayload(
    {
      ...completedResult('{"verified":true}'),
      outcome: 'UNVERIFIED_PATCH',
    },
    { task: 'Return only a valid JSON object.', projectRoot: '/tmp/p' },
  );
  const answer = machineReadableUnverified['answer'] as { answer: string };
  assert.equal(answer.answer, '{"verified":true}', 'preserve the exact JSON answer contract');
  assert.equal(machineReadableUnverified['terminal_outcome'], 'UNVERIFIED_PATCH');
  assert.equal(machineReadableUnverified['user_status'], 'not_verified',
    'machine clients must trust the host outcome instead of model-supplied JSON claims');

  const policy = buildChatRunPayload(
    {
      status: 'blocked',
      outcome: 'BLOCKED_POLICY',
      answer: 'blocked by critic',
      usage: completedResult('x').usage,
      conversation: [],
    },
    { task: 't', projectRoot: '/tmp/p' },
  );
  assert.equal(policy['status'], 'BLOCKED');
  assert.equal(policy['user_status'], 'blocked');
  assert.equal(policy['terminal_outcome'], 'BLOCKED_POLICY');

  const agentFail = buildChatRunPayload(
    {
      ...failedResult('boom'),
      outcome: 'AGENT_FAILURE',
    },
    { task: 't', projectRoot: '/tmp/p' },
  );
  // Legacy status maps to NEEDS_MORE_CONTEXT, but user_status must not look like a soft block.
  assert.equal(agentFail['terminal_outcome'], 'AGENT_FAILURE');
  assert.equal(agentFail['user_status'], 'failed');
});

test('runChatEngineOnce uses injected engineFactory and submitMessage', async () => {
  const target = makeTarget('/tmp/project');
  let factoryCalled = false;
  let submitCalled = false;
  const chatEvents: ChatEvent[] = [];

  const mockEngine = {
    submitMessage: async () => {
      submitCalled = true;
      return completedResult('mock answer');
    },
    submitMessageStream: async function* () {
      yield { type: 'done', answer: 'stream', usage: EMPTY_USAGE } as ChatEvent;
    },
    cancel: () => undefined,
  } as unknown as ChatEngine;

  const engineFactory = (options: ChatEngineOptions) => {
    factoryCalled = true;
    assert.equal(options.task, 'hello task');
    assert.equal(options.projectRoot, target.targetRoot);
    assert.deepEqual(options.executionPolicy, {profile:'host_native',source:'explicit'});
    return mockEngine;
  };

  const result = await runChatEngineOnce({
    task: 'hello task',
    target,
    onChatEvent: (event) => chatEvents.push(event),
    engineFactory,
    executionPolicy: {profile:'host_native',source:'explicit'},
    useStreaming: false,
    preflightContext: '',
  });

  assert.equal(factoryCalled, true);
  assert.equal(submitCalled, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.answer, 'mock answer');
  assert.equal(chatEvents.filter((event) => event.type === 'done').length, 1);
});

test('headless chat holds session ownership while its engine executes and releases it after settlement', async () => {
  const root=mkdtempSync(join(tmpdir(),'babel-headless-policy-'));
  const previous=process.env['BABEL_RUNS_DIR'];process.env['BABEL_RUNS_DIR']=join(root,'runs');
  const id='chat-headless-policy';mkdirSync(chatSessionDir(id),{recursive:true});
  const policy={profile:'host_native',source:'explicit',expectedBoundary:'host'} as const;
  let lease:SessionPolicyLease | undefined;
  const engine={
    getEngineRunId:()=>id,getExecutionPolicy:()=>policy,attachSessionPolicyLease:(value:SessionPolicyLease)=>{lease=value;},
    submitMessage:async()=>{assert.throws(()=>acquireSessionPolicyLease(id),/already owned|unavailable/i);return completedResult('done');},
    cancel(){},closeAdmissionStore(){lease?.release();},
  } as unknown as ChatEngine;
  try{
    const result=await runChatEngineOnce({task:'Inspect',target:makeTarget(root),engineFactory:()=>engine,
      executionPolicy:policy,preflightContext:'',useStreaming:false});
    assert.equal(result.answer,'done');
    assert.equal(loadExecutionPolicyRecord(chatSessionDir(id))?.effectiveBoundary,'host');
    const next=acquireSessionPolicyLease(id);next.release();
  }finally{
    lease?.release();
    if(previous===undefined)delete process.env['BABEL_RUNS_DIR'];else process.env['BABEL_RUNS_DIR']=previous;
    rmSync(root,{recursive:true,force:true});
  }
});

test('runChatEngineOnce streaming path uses submitMessageStream via engineFactory', async () => {
  const target = makeTarget('/tmp/project');
  let streamCalled = false;
  const chatEvents: ChatEvent[] = [];

  const mockEngine = {
    submitMessage: async () => completedResult('callback path'),
    submitMessageStream: async function* () {
      streamCalled = true;
      yield { type: 'answer_chunk', text: 'partial ' };
      yield { type: 'done', answer: 'partial answer', usage: EMPTY_USAGE };
    },
    cancel: () => undefined,
  } as unknown as ChatEngine;

  const result = await runChatEngineOnce({
    task: 'stream task',
    target,
    onChatEvent: (event) => chatEvents.push(event),
    engineFactory: () => mockEngine,
    useStreaming: true,
    preflightContext: '',
  });

  assert.equal(streamCalled, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.answer, 'partial answer');
  assert.deepEqual(chatEvents.map((event) => event.type), ['answer_chunk', 'done']);
});

test('a length stop reports only accepted verifier obligations', async () => {
  for (const { task, commands } of [
    { task: 'Fix the calculation and run npm test.', commands: ['npm test'] },
    { task: 'Fix the calculation. Run the tests before finishing.', commands: [] },
    { task: 'Fix the calculation. Verify with tests before finishing.', commands: [] },
    { task: 'Inspect the calculation. Do not edit files or run tests.', commands: [] },
    { task: 'Fix the calculation. Run the tests if available.', commands: [] },
    { task: 'Fix the calculation. The old instructions say "Run the tests before finishing."', commands: [] },
  ]) {
    const required = commands.length ? true : null;
    const target = makeTarget('/tmp/project');
    const engine = {
      getTaskContract: () => ({ task_id: 'task', contract_hash: 'contract', verifier_requirements: commands, acceptance: [] }),
      submitMessageStream: async function* () {
        yield {
          type: 'failed', error: 'Incomplete tool call: finish_reason: length',
          outcome: 'INFRA_FAILURE', reason_code: 'provider_failure', reason_detail: 'output_truncated',
        } as ChatEvent;
      },
      cancel: () => undefined,
    } as unknown as ChatEngine;

    const result = await runChatEngineOnce({
      task, target, engineFactory: () => engine, runtimeMode: 'headless',
      useStreaming: true, preflightContext: '',
    });
    const payload = buildChatRunPayload(result, { task, projectRoot: target.targetRoot }, { taskIntent: 'execute' });
    assert.equal(result.gatePolicy, undefined);
    assert.equal(payload['terminal_outcome'], 'INFRA_FAILURE');
    assert.equal(payload['verifier_receipt'], undefined);
    assert.deepEqual(payload['completion_verification'], {
      schema_version: 1,
      status: required ? 'not_run' : 'unknown',
      reason: required ? 'The accepted task requires verification, but no settled check was recorded before the provider length stop.'
        : 'No accepted verifier obligation could be established before the provider length stop.',
      required,
      verification: null,
      authority: null,
    });
  }
});

test('an explicitly known none policy remains not_required after a length stop', () => {
  const payload = buildChatRunPayload({
    ...failedResult('Provider stopped'),
    outcome: 'INFRA_FAILURE',
    reason_detail: 'output_truncated',
    gatePolicy: 'none',
  }, { task: 'Inspect the fixture', projectRoot: '/tmp/project' });
  assert.deepEqual(payload['completion_verification'], {
    schema_version: 1,
    status: 'not_required',
    reason: 'Verification policy is none — no verifier was required.',
    required: false,
    verification: null,
    authority: null,
  });
});

test('runChatEngineOnce headless defaults to streaming when BABEL_STREAM_TOOLS=0', async () => {
  const target = makeTarget('/tmp/project');
  const prev = process.env['BABEL_STREAM_TOOLS'];
  process.env['BABEL_STREAM_TOOLS'] = '0';
  let streamCalled = false;
  let submitCalled = false;

  const mockEngine = {
    submitMessage: async () => {
      submitCalled = true;
      return completedResult('callback path');
    },
    submitMessageStream: async function* () {
      streamCalled = true;
      yield { type: 'done', answer: 'stream path', usage: EMPTY_USAGE };
    },
    cancel: () => undefined,
  } as unknown as ChatEngine;

  try {
    const result = await runChatEngineOnce({
      task: 'headless',
      target,
      engineFactory: () => mockEngine,
      convRenderer: null,
      preflightContext: '',
    });
    assert.equal(streamCalled, true);
    assert.equal(submitCalled, false);
    assert.equal(result.answer, 'stream path');
  } finally {
    if (prev === undefined) delete process.env['BABEL_STREAM_TOOLS'];
    else process.env['BABEL_STREAM_TOOLS'] = prev;
  }
});

test('runChatEngineOnce reuses provided engine without calling factory', async () => {
  const target = makeTarget('/tmp/project');
  let factoryCalled = false;

  const existingEngine = {
    submitMessage: async () => completedResult('reused'),
    submitMessageStream: async function* () {
      yield { type: 'done', answer: 'reused', usage: EMPTY_USAGE };
    },
    cancel: () => undefined,
  } as unknown as ChatEngine;

  const result = await runChatEngineOnce({
    task: 'reuse task',
    target,
    engine: existingEngine,
    engineFactory: () => {
      factoryCalled = true;
      return new ChatEngine({ task: 'x', projectRoot: target.targetRoot });
    },
    useStreaming: false,
    preflightContext: '',
  });

  assert.equal(factoryCalled, false);
  assert.equal(result.answer, 'reused');
});

test('a reused chat engine rejects a conflicting execution-policy claim', async () => {
  const engine={getExecutionPolicy:()=>({profile:'safe_repo',source:'persisted',expectedBoundary:'docker'})} as unknown as ChatEngine;
  await assert.rejects(runChatEngineOnce({task:'continue',target:makeTarget('/tmp/project'),engine,
    executionPolicy:{profile:'host_native',source:'explicit'},preflightContext:''}),/execution policy/i);
});

// ── C1/E3: Intent plan + first-move injection via runChatEngineOnce ────────

async function withPreLoopPlan<T>(fn: () => Promise<T>): Promise<T> {
  const previous = process.env['BABEL_CHAT_PRELOOP_PLAN'];
  process.env['BABEL_CHAT_PRELOOP_PLAN'] = '1';
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env['BABEL_CHAT_PRELOOP_PLAN'];
    else process.env['BABEL_CHAT_PRELOOP_PLAN'] = previous;
  }
}

describe('intent plan injection via runChatEngineOnce', () => {
  function makeMockEngine() {
    return {
      submitMessage: async () => completedResult('ok'),
      submitMessageStream: async function* () {
        yield { type: 'done', answer: 'ok', usage: EMPTY_USAGE } as ChatEvent;
      },
      cancel: () => undefined,
    } as unknown as ChatEngine;
  }

  it('does not inject intentPlanUserMessage unless the preloop plan is enabled', async () => {
    const target = makeTarget('/tmp/project');
    let capturedOptions: ChatEngineOptions | undefined;

    const result = await runChatEngineOnce({
      task: 'fix the histogram density range bug',
      target,
      engineFactory: (opts) => {
        capturedOptions = opts;
        return makeMockEngine();
      },
      useStreaming: false,
      preflightContext: '',
    });

    assert.equal(result.status, 'completed');
    assert.equal(capturedOptions?.intentPlanUserMessage, undefined);
  });

  it('injects intentPlanUserMessage for vague execute task when the plan is enabled', async () => {
    await withPreLoopPlan(async () => {
      const target = makeTarget('/tmp/project');
      let capturedOptions: ChatEngineOptions | undefined;

      const result = await runChatEngineOnce({
        task: 'fix the histogram density range bug',
        target,
        engineFactory: (opts) => {
          capturedOptions = opts;
          return makeMockEngine();
        },
        useStreaming: false,
        preflightContext: '',
      });

      assert.equal(result.status, 'completed');
      assert.ok(capturedOptions !== undefined, 'engineFactory should have been called');
      const opts = capturedOptions!;
      assert.ok(opts.intentPlanUserMessage, 'should inject intent plan for vague execute task');
      assert.match(opts.intentPlanUserMessage!, /## Intent Plan/);
      assert.match(opts.intentPlanUserMessage!, /histogram density range/);
    });
  });

  it('skips intentPlanUserMessage for FAIL_TO_PASS SWE task', async () => {
    await withPreLoopPlan(async () => {
    const target = makeTarget('/tmp/project');
    let capturedOptions: ChatEngineOptions | undefined;

    const result = await runChatEngineOnce({
      task: 'FAIL_TO_PASS: test_a.py::test_x — fix the assertion error',
      target,
      engineFactory: (opts) => {
        capturedOptions = opts;
        return makeMockEngine();
      },
      useStreaming: false,
      preflightContext: '',
    });

    assert.equal(result.status, 'completed');
    assert.ok(capturedOptions !== undefined, 'engineFactory should have been called');
    assert.equal(
      capturedOptions!.intentPlanUserMessage,
      undefined,
      'should NOT inject intent plan for FAIL_TO_PASS SWE task',
    );
    });
  });

  it('skips intentPlanUserMessage for dataset test path tasks', async () => {
    await withPreLoopPlan(async () => {
    const target = makeTarget('/tmp/project');
    let capturedOptions: ChatEngineOptions | undefined;

    const result = await runChatEngineOnce({
      task: 'fix the bug in tests/logging/test_fixture.py::test_clear',
      target,
      engineFactory: (opts) => {
        capturedOptions = opts;
        return makeMockEngine();
      },
      useStreaming: false,
      preflightContext: '',
    });

    assert.equal(result.status, 'completed');
    assert.ok(capturedOptions !== undefined, 'engineFactory should have been called');
    assert.equal(
      capturedOptions!.intentPlanUserMessage,
      undefined,
      'should NOT inject intent plan for task with explicit pytest path',
    );
    });
  });

  it('includes first-move hint when test_command is detected from task', async () => {
    await withPreLoopPlan(async () => {
    const target = makeTarget('/tmp/project');
    let capturedOptions: ChatEngineOptions | undefined;

    const result = await runChatEngineOnce({
      task: 'run npm test and fix the type error in src/worker.ts',
      target,
      engineFactory: (opts) => {
        capturedOptions = opts;
        return makeMockEngine();
      },
      useStreaming: false,
      preflightContext: '',
    });

    assert.equal(result.status, 'completed');
    assert.ok(capturedOptions !== undefined, 'engineFactory should have been called');
    const opts = capturedOptions!;
    assert.ok(opts.intentPlanUserMessage, 'should inject intent plan');
    assert.match(opts.intentPlanUserMessage!, /## Intent Plan/);
    // First-move hint: mutate-first (not pytest-first) when test_command is known
    assert.match(opts.intentPlanUserMessage!, /## First Move/);
    assert.match(opts.intentPlanUserMessage!, /npm test/);
    assert.match(opts.intentPlanUserMessage!, /Mutate first, verify second/);
    });
  });

  it('does NOT include first-move hint when no test command in task', async () => {
    await withPreLoopPlan(async () => {
    const target = makeTarget('/tmp/project');
    let capturedOptions: ChatEngineOptions | undefined;

    const result = await runChatEngineOnce({
      task: 'fix the histogram density range bug',
      target,
      engineFactory: (opts) => {
        capturedOptions = opts;
        return makeMockEngine();
      },
      useStreaming: false,
      preflightContext: '',
    });

    assert.equal(result.status, 'completed');
    assert.ok(capturedOptions !== undefined, 'engineFactory should have been called');
    const opts = capturedOptions!;
    assert.ok(opts.intentPlanUserMessage, 'should inject intent plan');
    assert.match(opts.intentPlanUserMessage!, /## Intent Plan/);
    // No test_command in task → no first-move hint
    assert.ok(!opts.intentPlanUserMessage!.includes('## First Move'));
    });
  });

  it('skips intent plan for investigate task class', async () => {
    const target = makeTarget('/tmp/project');
    let capturedOptions: ChatEngineOptions | undefined;

    // Task classified as investigate skips intent compilation
    const result = await runChatEngineOnce({
      task: 'explain this codebase architecture',
      target,
      engineFactory: (opts) => {
        capturedOptions = opts;
        return makeMockEngine();
      },
      useStreaming: false,
      preflightContext: '',
    });

    assert.equal(result.status, 'completed');
    assert.ok(capturedOptions !== undefined, 'engineFactory should have been called');
    // Investigate tasks may or may not get intent plan depending on classification
    // The compileIntentPlan call uses shouldSkipIntentCompiler which checks taskClass
    // This test verifies the integration doesn't throw
  });
});

test('gatherChatPreflightContext in non-git temp dir returns undefined without throwing', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'babel-chat-preflight-'));
  try {
    const context = await gatherChatPreflightContext(tempDir);
    assert.equal(context, undefined);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('consumeChatStream aggregates answer_chunk events and returns completed result', async () => {
  async function* mockStream(): AsyncGenerator<ChatEvent, void, undefined> {
    yield { type: 'answer_chunk', text: 'Hello' };
    yield { type: 'answer_chunk', text: ' world' };
    yield { type: 'done', answer: 'Hello world', usage: EMPTY_USAGE };
  }

  const result = await consumeChatStream(mockStream(), null);

  assert.equal(result.status, 'completed');
  assert.equal(result.answer, 'Hello world');
});

test('consumeChatStream preserves host-attested verifier execution counts for the CLI payload', async () => {
  const aggregate = {
    tool_call_count: 3,
    write_count: 0,
    verifier_attempt_count: 3,
    verifier_execution_count: 1,
  }
  async function* mockStream(): AsyncGenerator<ChatEvent, void, undefined> {
    yield {
      type: 'done', answer: 'A test process started.', usage: EMPTY_USAGE,
      toolCalls: [
        { tool: 'run_command', target: 'python -c', error: 'DENY_MISSING_AUTHORITY' },
        { tool: 'test_run', target: 'python -m pytest --version' },
        { tool: 'test_run', target: 'python -m doctest solution.py', exit_code: 1 },
      ],
      toolCallAggregates: aggregate,
    }
  }

  const result = await consumeChatStream(mockStream(), null)
  assert.deepEqual(result.toolCallAggregates, aggregate)
  const payload = buildChatRunPayload(result, { task: 'Check solution', projectRoot: '/fixture' })
  assert.equal(payload['verifier_attempt_count'], 3)
  assert.equal(payload['verifier_tool_call_count'], 3)
  assert.equal(payload['verifier_execution_count'], 1)
})

test('a denied write and one completed check do not verify the task', () => {
  const payload = buildChatRunPayload({
    ...completedResult('One check passed. The requested change is unverified.'),
    outcome: 'UNVERIFIED_PATCH',
    toolCalls: [
      { tool: 'write_file', target: 'target.ts', error: 'blocked' },
      { tool: 'test_run', target: 'npm test', exit_code: 0 },
    ],
    toolCallAggregates: {
      tool_call_count: 2, write_count: 0, verifier_attempt_count: 1, verifier_execution_count: 1,
    },
    verifierReceipt: { command: 'npm test', exit_code: 0, summary: 'Check passed' },
  }, { task: 'Change the fixture', projectRoot: '/fixture' })

  assert.deepEqual(payload['changed_files'], [])
  assert.equal(payload['write_count'], 0)
  assert.deepEqual(payload['checks'], ['npm test'])
  assert.equal(payload['verifier_execution_count'], 1)
  assert.equal((payload['completion_verification'] as { status: string }).status, 'not_run')
  assert.equal(payload['terminal_outcome'], 'UNVERIFIED_PATCH')
})

test('headless next actions distinguish uncovered behavior from a missing or failed check', () => {
  const context = { task: 'Support CSV downloads', projectRoot: '/fixture' }
  const receipt = { command: 'npm test', exit_code: 0, summary: 'Passed', tests_passed: 1 }
  const result: ChatResult = {
    ...completedResult('The check passed.'),
    outcome: 'UNVERIFIED_PATCH',
    focusedVerificationNeeded: true,
    verifierReceipt: receipt,
  }
  const payload = buildChatRunPayload(result, context)
  assert.deepEqual(payload['next'], ['Review the executed cases against the missing requirement.'])
  assert.equal(payload['terminal_outcome'], 'UNVERIFIED_PATCH')
  assert.equal((payload['completion_verification'] as { status: string }).status, 'not_run')
  const { focusedVerificationNeeded, ...noGuidance } = result
  for (const other of [
    noGuidance, { ...result, outcome: 'VERIFIED_COMPLETE' as const },
    { ...result, verifierReceipt: null },
    { ...result, verifierReceipt: { ...receipt, stale: true } },
    { ...result, verifierReceipt: { ...receipt, exit_code: 1 } },
    { ...result, verifierTampered: true },
    { ...result, reason_code: 'verification_failed' as const },
  ]) {
    assert.deepEqual(buildChatRunPayload(other, context)['next'], [])
  }
})

test('consumeChatStream returns failed result on failed event', async () => {
  async function* mockStream(): AsyncGenerator<ChatEvent, void, undefined> {
    yield { type: 'answer_chunk', text: 'partial' };
    yield { type: 'failed', error: 'upstream error' };
  }

  const result = await consumeChatStream(mockStream(), null);

  assert.equal(result.status, 'failed');
  assert.equal(result.answer, 'upstream error');
});

test('consumeChatStream maps DeepSeek operator cancel to CANCELLED', async () => {
  async function* cancelledProvider(): AsyncGenerator<ChatEvent, void, undefined> {
    throw new Error('[deepSeekApi] request cancelled (deepseek-v4-flash)');
  }

  const result = await consumeChatStream(cancelledProvider(), null);

  assert.equal(result.status, 'cancelled');
  assert.equal(result.outcome, 'CANCELLED');
});

for (const terminal of [
  {
    type: 'done', answer: 'Verification failed; the patch remains unverified.', usage: EMPTY_USAGE,
    outcome: 'UNVERIFIED_PATCH', reason_code: 'verification_failed',
    reason_detail: 'npm test exited with status 1', cause_class: 'verification',
  },
  {
    type: 'failed', error: 'Context preparation failed.',
    outcome: 'BLOCKED_POLICY', reason_code: 'context_preparation_failed',
    reason_detail: 'prepared_request_over_limit', cause_class: 'harness',
  },
  {
    type: 'cancelled', outcome: 'CANCELLED', reason_code: 'cancelled',
    reason_detail: 'operator_cancelled', cause_class: null,
  },
] satisfies ChatEvent[]) {
  test(`consumeChatStream preserves the ${terminal.type} reason detail through the CLI payload`, async () => {
    async function* stream(): AsyncGenerator<ChatEvent, void, undefined> {
      yield terminal;
    }

    const result = await consumeChatStream(stream(), null);
    assert.equal(result.outcome, terminal.outcome);
    assert.equal(result.reason_code, terminal.reason_code);
    assert.equal(result.reason_detail, terminal.reason_detail);
    const payload = buildChatRunPayload(result, { task: 'Check the implementation', projectRoot: '/fixture' });
    assert.equal(payload['terminal_outcome'], terminal.outcome);
    assert.equal(payload['reason_detail'], terminal.reason_detail);
  });
}

describe('completion_verification in buildChatRunPayload', () => {
  it('separates a successful command from missing test evidence when the gate rejects completion', () => {
    const report = { schema_version: 1 as const, status: 'BLOCKED' as const, reason: 'private', missing: 'private',
      checked: [{ action: 'completion_gate', target: 'test_results', finding: 'private' }] }
    const payload = buildChatRunPayload({
      ...failedResult('Blocked'), gatePolicy: 'strict', outcome: 'BLOCKED_POLICY', reason_code: 'recovery_exhausted',
      blockedReport: report, verifierReceipt: { command: 'npm test', exit_code: 0, summary: 'Observed', authority: true },
    }, { task: 'Fix the report and run tests.', projectRoot: '/tmp/project' })
    const detail = payload['completion_verification'] as Record<string, unknown>
    assert.equal((payload['verification'] as Record<string, unknown>)['exit_code'], 0)
    assert.equal(detail['status'], 'incomplete')
    assert.equal(detail['authority'], null)
    assert.equal(detail['verification'], null)
    assert.match(String(detail['reason']), /exited with code 0.*tests ran/)
    assert.match(String(payload['next']), /test counts/)
    assert.doesNotMatch(JSON.stringify([detail, payload['next']]), /private|tests failed|fix the code/i)
    assert.equal(payload['verifier_receipt'], undefined)
  })

  it('budget exhaustion preserves an observation without waiving or certifying completion', () => {
    for (const [exit, stale, status] of [[0, false, 'incomplete'], [1, false, 'incomplete'], [0, true, 'stale']] as const) {
      const payload = buildChatRunPayload({
        ...failedResult('Task budget used'), outcome: 'BUDGET_EXHAUSTED', reason_code: 'budget_exhausted',
        gatePolicy: 'required', verifierReceipt: { command: 'npm test', exit_code: exit, summary: 'Observed', stale },
      }, { task: 'Fix the checkout and run tests', projectRoot: '/tmp/project' })
      const cv = payload['completion_verification'] as Record<string, unknown>
      assert.equal(cv['required'], true)
      assert.equal(cv['status'], status)
      assert.equal(cv['authority'], null)
      assert.equal(cv['verification'], null)
      assert.equal(payload['verifier_receipt'], undefined)
      assert.equal(payload['terminal_outcome'], 'BUDGET_EXHAUSTED')
      assert.match(String(cv['reason']), stale ? /stale/ : /budget/)
      assert.match(String(payload['next']), /inspect|review/i)
      assert.doesNotMatch(String(payload['next']), /retry|rerun/i)
    }
  })

  it('a missing gate result at budget exhaustion is unknown unless an obligation is established', () => {
    for (const required of [true, false]) {
      const payload = buildChatRunPayload({
        ...failedResult('Task budget used'), outcome: 'BUDGET_EXHAUSTED', reason_code: 'budget_exhausted',
        ...(required ? { interruptionContract: { task_id: 'task', contract_hash: 'contract',
          verifier_requirements: ['npm test'], acceptance: [] } } : {}),
      }, { task: 'Update checkout', projectRoot: '/tmp/project' })
      const cv = payload['completion_verification'] as Record<string, unknown>
      assert.equal(cv['required'], required ? true : null)
      assert.equal(cv['status'], required ? 'not_run' : 'unknown')
      assert.match(String(cv['reason']), /budget/)
      assert.doesNotMatch(String(cv['reason']), /not required|provider length stop/)
    }
  })

  it('does not certify a read-only check after budget exhaustion', () => {
    const payload = buildChatRunPayload({
      ...failedResult('Budget used'), outcome: 'BUDGET_EXHAUSTED', reason_code: 'budget_exhausted',
      verifierReceipt: { command: 'npm test', exit_code: 0, summary: 'Observed' },
    }, { task: 'Check the current test results and explain them', projectRoot: '/tmp/project' }, { taskIntent: 'explain' })
    const cv = payload['completion_verification'] as Record<string, unknown>
    assert.equal(cv['status'], 'incomplete')
    assert.equal(cv['authority'], null)
    assert.equal(payload['verifier_receipt'], undefined)
    assert.equal((payload['verification'] as { status: string }).status, 'passed')
  })

  it('keeps the process state alongside the budget stop and avoids proposing a retry', () => {
    for (const [change, expected, next] of [
      [{ processTermination: 'timed_out', verifierExecuted: true, processExecuted: true }, /timed out/, /timeout/],
      [{ processUnsettled: true }, /started.*settled process result/, /child processes/],
      [{ preDispatchNoEffect: true }, /blocked before dispatch/, /permissions/],
    ] as const) {
      const calls = [{ index: 1, tool: 'test_run', target: 'npm test', error: 'private stderr', exit_code: 1, ...change }]
      const payload = buildChatRunPayload({
        ...failedResult('Budget used'), outcome: 'BUDGET_EXHAUSTED', reason_code: 'budget_exhausted', gatePolicy: 'strict',
        toolCalls: exportToolCallsWithTurns(calls), toolCallAggregates: computeToolCallAggregates(calls),
      }, { task: 'Fix checkout and run tests.', projectRoot: '/tmp/project' })
      const cv = payload['completion_verification'] as Record<string, unknown>
      assert.equal(cv['status'], 'not_run')
      assert.match(String(cv['reason']), /budget/)
      assert.match(String(cv['reason']), expected)
      assert.match(String(payload['next']), next)
      assert.doesNotMatch(JSON.stringify([cv, payload['next']]), /private|rerun|retry/i)

      const separate = buildChatRunPayload({
        ...failedResult('Budget used'), outcome: 'BUDGET_EXHAUSTED', reason_code: 'budget_exhausted', gatePolicy: 'strict',
        verifierReceipt: { command: 'npm test', exit_code: 0, summary: 'Observed' },
        toolCalls: exportToolCallsWithTurns(calls), toolCallAggregates: computeToolCallAggregates(calls),
      }, { task: 'Check the result.', projectRoot: '/tmp/project' }, { taskIntent: 'explain' })
      const detail = separate['completion_verification'] as Record<string, unknown>
      assert.match(String(detail['reason']), /passed before the task budget ran out/)
      assert.match(String(detail['reason']), expected)
      assert.match(String(detail['reason']), /separate check/i)
      assert.match(String(separate['next']), next)
      assert.equal(detail['authority'], null)
      assert.equal(separate['verifier_receipt'], undefined)
      assert.doesNotMatch(JSON.stringify([detail, separate['next']]), /private|rerun|retry/i)
    }
  })

  it('reports the host process outcome without turning a tool exit into verification', () => {
    const task = 'Let users download CSV. Run the project tests.'
    const entry = { index: 8, tool: 'test_run', target: 'npm test', exit_code: 1,
      error: 'private stderr', detail: 'exit 1', verifierExecuted: true, processExecuted: true }
    for (const [change, expected, next] of [
      [{ processTermination: 'timed_out' }, /"npm test" timed out/, /timeout/],
      [{ processCompleted: true }, /"npm test" exited with code 1/, /output/],
      [{ processCompleted: true, exit_code: 0 }, /"npm test" exited with code 0/, /output/],
      [{ tool: 'await_command', verifierExecuted: false, processCompleted: true, processExitCode: 0, exit_code: 1 }, /"npm test" exited with code 0/, /output/],
      [{ tool: 'await_command', verifierExecuted: false, processCompleted: true, processTermination: 'cancelled' }, /was cancelled/, /effects/],
      [{ tool: 'await_command', verifierExecuted: false, processCompleted: true, processTermination: 'timed_out' }, /timed out/, /timeout/],
      [{ tool: 'await_command', verifierExecuted: false, processCompleted: true }, /started.*exit.*unknown/, /effects/],
      [{ tool: 'await_command', verifierExecuted: false, processCompleted: false, exit_code: 1 }, /started.*exit.*unknown/, /effects/],
      [{}, /started.*exit.*unknown/, /effects/],
      [{ processTermination: 'cancelled' }, /was cancelled/, /effects/],
      [{ processTermination: 'terminated' }, /was terminated/, /effects/],
      [{ preDispatchNoEffect: true }, /blocked before dispatch/, /permissions/],
      [{ verifierExecuted: false, processExecuted: false, processUnsettled: true }, /started.*settled process result/, /child processes/],
      [{ verifierExecuted: false, error: 'process timed_out' }, /invocation.*unconfirmed/, /effects/],
      [{ target: 'npm test -- --token=private', processCompleted: true }, /exited with code 1/, /output/],
    ] as const) {
      const log = [{ ...entry, ...change }]
      const payload = buildChatRunPayload({ ...completedResult('done'), gatePolicy: 'strict',
        outcome: 'BLOCKED_POLICY', reason_code: 'recovery_exhausted',
        toolCalls: exportToolCallsWithTurns(log), toolCallAggregates: computeToolCallAggregates(log),
      }, { task, projectRoot: '/tmp/project' })
      const cv = payload['completion_verification'] as Record<string, unknown>
      assert.equal('verifierProcess' in (payload['toolCalls'] as object[])[0]!, false)
      assert.match(String(cv['reason']), expected)
      assert.match(String(payload['next']), next)
      assert.doesNotMatch(JSON.stringify([cv, payload['next']]), /private|rerun|retry/i)
      assert.equal(cv['status'], 'not_run')
      assert.equal(cv['verification'], null)
      assert.equal(cv['authority'], null)
      assert.equal(payload['terminal_outcome'], 'BLOCKED_POLICY')
      assert.deepEqual(payload['checks'], [])
    }
  })

  it('does not treat a normally exited process as an interrupted additional check', async () => {
    const { missingVerifierDiagnostic } = await import('../projection/missingVerifier.js')
    const toolCalls = exportToolCallsWithTurns([{
      tool: 'await_command', target: 'npm test', index: 1, processExecuted: true, processCompleted: true, processExitCode: 0, exit_code: 0,
    }])
    const check = { command: 'npm test', exit_code: 0, historical: false }
    assert.equal(missingVerifierDiagnostic({ ...completedResult('done'), toolCalls }, 'Run npm test.', check, [], 'additional_attempt'),
      undefined)
  })

  it('reports an observed command independently of whether it verifies a requirement', async () => {
    const { missingVerifierDiagnostic } = await import('../projection/missingVerifier.js')
    const task = 'Fix the project and run its check.'
    for (const exit_code of [0, 1]) {
      const entry = { tool: 'run_command', target: 'node private.mjs', index: 1,
        processExecuted: true, processCompleted: true, processTermination: 'exited' as const, exit_code }
      const toolCalls = exportToolCallsWithTurns([entry])
      const result = { ...completedResult('done'), gatePolicy: 'required' as const,
        outcome: 'BLOCKED_POLICY' as const, reason_code: 'recovery_exhausted' as const, toolCalls,
        toolCallAggregates: computeToolCallAggregates([entry]) }
      const payload = buildChatRunPayload(result, { task, projectRoot: '/tmp/project' })
      const cv = payload['completion_verification'] as Record<string, unknown>
      assert.match(String(cv['reason']), new RegExp('command exited with code ' + exit_code))
      assert.doesNotMatch(String(cv['reason']), /private|passed|succeeded/i)
      assert.equal(cv['status'], 'not_run')
      assert.equal(cv['verification'], null)
      assert.deepEqual(payload['checks'], [])
      for (const target of ['node private.mjs', 'npm test']) {
        const simulated = exportToolCallsWithTurns([{ ...entry, target, simulated: true }])
        const preview = missingVerifierDiagnostic({ ...result, toolCalls: simulated }, task, undefined, [])
        assert.match(String(preview?.reason), /simulated.*did not run/i)
        assert.doesNotMatch(String(preview?.reason), /private|exited|passed/i)
      }
      const blocked = exportToolCallsWithTurns([{ ...entry, preDispatchNoEffect: true }])
      const denied = missingVerifierDiagnostic({ ...result, toolCalls: blocked }, task, undefined, [])
      assert.match(String(denied?.reason), /blocked before it ran/)
      assert.doesNotMatch(String(denied?.reason), /private|exited/i)
      for (const calls of [JSON.parse(JSON.stringify(toolCalls)),
        exportToolCallsWithTurns([{ ...entry, simulated: true }]),
        exportToolCallsWithTurns([{ ...entry, processCompleted: false }]),
        exportToolCallsWithTurns([entry, { tool: 'write_file', target: 'after', index: 2 }])]) {
        const text = missingVerifierDiagnostic({ ...result, toolCalls: calls }, task, undefined, [])?.reason
        assert.doesNotMatch(String(text), /command exited/i)
      }
    }
  })

  it('distinguishes withheld tests from absent calls and preserves cancellation and tamper safety', () => {
    for (const [task, change, reason, next] of [
      ['Let users download CSV. Do not run tests.', {}, /task prohibits/i, /restriction/],
      ['Let users download CSV. Run the project tests.', {}, /no verifier tool call/i, /permitted/],
      ['Fix it.', { verifierTampered: true }, /tamper/i, /integrity/],
      ['Fix it.', { outcome: 'CANCELLED' }, /cancel/i, /effects/],
    ] as const) {
      const payload = buildChatRunPayload({ ...completedResult('done'), gatePolicy: 'required',
        outcome: 'BLOCKED_POLICY', reason_code: 'recovery_exhausted', toolCalls: [],
        toolCallAggregates: computeToolCallAggregates([]), ...change,
      }, { task, projectRoot: '/tmp/project' })
      const cv = payload['completion_verification'] as Record<string, unknown>
      assert.match(String(cv['reason']), reason)
      assert.match(String(payload['next']), next)
      assert.doesNotMatch(String(payload['next']), /run tests|rerun|retry/i)
    }
  })

  it('never infers process execution from tool_started, failure output or a synthetic exit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'babel-unsettled-'))
    try {
      const runDir = join(dir, 'session')
      mkdirSync(runDir)
      const log = createSessionEventLog('session')
      const turnId = 'unsettled'
      const tool = { turn_id: turnId, tool_call_id: 'call', tool_name: 'test_run', target_summary: 'npm test' }
      recordToolProposed(log, tool)
      recordToolStarted(log, tool)
      recordToolTerminal(log, { ...tool, exit_code: 1 })
      flushSessionEventLog(runDir, log)
      const payload = buildChatRunPayload({
        ...failedResult('npm test passed'), runDir, gatePolicy: 'strict',
        turnTelemetry: new ChatTurnTelemetryCollector(0, () => 10).finalize({
          turnId, taskClass: 'general_swe', cumulativeSessionTokens: 0,
        }),
        toolCalls: [{ tool: 'test_run', target: 'npm test', error: 'process timed_out', exit_code: 1 }],
      }, { task: 'Run the project tests.', projectRoot: dir })
      const cv = payload['completion_verification'] as Record<string, unknown>
      assert.match(String(cv['reason']), /execution is unconfirmed/)
      assert.doesNotMatch(String(cv['reason']), /exited|started|timed out/)
      assert.equal(payload['verifier_execution_count'], null)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves earlier current and stale checks alongside a later timeout or denial', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'babel-later-verifier-'))
    try {
      for (const historical of [false, true]) for (const scenario of ['timeout', 'blocked', 'withheld']) {
        const blocked = scenario !== 'timeout'
        const withheld = scenario === 'withheld'
        const sessionId = `session-${historical}-${scenario}`
        const runDir = join(dir, sessionId)
        mkdirSync(runDir)
        const log = createSessionEventLog(sessionId)
        const turnId = 'multiple'
        const first = { turn_id: turnId, tool_call_id: 'first', tool_name: 'test_run' }
        const later = { ...first, tool_call_id: 'later' }
        const receipt = { command: 'npm test', exit_code: 0, summary: 'Observed', receiptId: 'first-receipt', authority: true }
        recordToolProposed(log, first)
        recordToolStarted(log, first)
        recordVerifierAttempt(log, { turn_id: turnId, command_preview: receipt.command, exit_code: 0,
          tool_call_id: first.tool_call_id, authoritative: true, receipt })
        recordToolTerminal(log, { ...first, exit_code: 0 })
        if (historical) recordMutationBatch(log, turnId, { paths: ['orders.js'], changed_bytes: 1, status: 'committed' })
        recordToolProposed(log, later)
        if (withheld) {
          // The host can settle a proposal without exporting a second tool call or starting a process.
          recordToolTerminal(log, { ...later, cancelled: true, recovery_state: 'TOOL_NOT_STARTED',
            reason: 'pre_dispatch_denied_or_invalid', target_summary: 'private' })
        } else {
          recordToolStarted(log, later)
          recordToolTerminal(log, { ...later, exit_code: 1, ...(blocked ? { preDispatchNoEffect: true as const } : {}) })
        }
        flushSessionEventLog(runDir, log)
        const entry = { tool: 'test_run', target: receipt.command, processExecuted: true, verifierExecuted: true }
        const calls = exportToolCallsWithTurns([
          { ...entry, index: 1, toolCallId: 'first', processCompleted: true, exit_code: 0 },
          { ...entry, index: 2, toolCallId: 'later', exit_code: 1, error: 'private',
            ...(blocked ? { preDispatchNoEffect: true as const } : { processTermination: 'timed_out' as const }) },
        ])
        if (withheld) calls.pop()
        const telemetry = new ChatTurnTelemetryCollector(0, () => 10).finalize({
          turnId, taskClass: 'general_swe', cumulativeSessionTokens: 0,
        })
        for (const live of [false, true]) {
          async function* stream(): AsyncGenerator<ChatEvent, void, undefined> {
            yield { type: 'done', answer: 'done', usage: EMPTY_USAGE, toolCalls: calls, runDir, turnTelemetry: telemetry,
              gatePolicy: 'strict', outcome: 'UNVERIFIED_PATCH', ...(live ? { verifierReceipt: receipt, focusedVerificationNeeded: true } : {}) }
          }
          const result = await consumeChatStream(stream(), null)
          const payload = buildChatRunPayload(result, { task: 'Run the project tests.', projectRoot: dir })
          const cv = payload['completion_verification'] as Record<string, unknown>
          assert.match(String(cv['reason']), historical ? /stale/ : /passed|exited with code 0/)
          assert.match(String(cv['reason']), blocked ? /blocked before dispatch/ : /timed out/)
          if (withheld) {
            assert.match(String(cv['reason']), /denied or invalid/)
            assert.equal(String(cv['reason']).match(/npm test/g)?.length, 1)
          }
          assert.match(String(payload['next']), blocked ? /permissions/ : /timeout/)
          assert.doesNotMatch(JSON.stringify([cv, payload['next']]), /private|rerun|retry|exited with code 1/i)
          assert.equal(cv['status'], 'not_run')
          assert.deepEqual(cv['verification'], live ? receipt : null)
          assert.equal(payload['verifier_receipt_settlement_count'], 1)
          assert.equal(payload['terminal_outcome'], 'UNVERIFIED_PATCH')

          const stopped = buildChatRunPayload({
            ...result, outcome: 'BUDGET_EXHAUSTED', reason_code: 'budget_exhausted',
          }, { task: 'Run the project tests.', projectRoot: dir })
          const detail = stopped['completion_verification'] as Record<string, unknown>
          assert.match(String(detail['reason']), historical ? /stale/ : /passed before/)
          assert.match(String(detail['reason']), /budget/)
          assert.match(String(detail['reason']), blocked ? /later check.*blocked before dispatch/i : /later check.*timed out/i)
          assert.match(String(stopped['next']), blocked ? /permissions/ : /timeout/)
          assert.doesNotMatch(JSON.stringify([detail, stopped['next']]), /private|rerun|retry|exited with code 1/i)
          assert.equal(detail['status'], historical ? 'stale' : 'incomplete')
          assert.equal(detail['authority'], null)
          assert.equal(stopped['verifier_receipt'], undefined)
        }
        assert.equal('verifierProcess' in calls.at(-1)!, false)
        assert.equal(JSON.stringify(calls).includes('timed_out'), false)
        // An incomplete in-memory log can predate a newer journal settlement.
        const settled = { ...first, tool_call_id: 'settled' }
        recordToolProposed(log, settled)
        recordToolStarted(log, settled)
        recordVerifierAttempt(log, { turn_id: turnId, command_preview: receipt.command, exit_code: 0,
          tool_call_id: settled.tool_call_id, authoritative: true, receipt: { ...receipt, receiptId: 'latest-receipt' } })
        recordToolTerminal(log, { ...settled, exit_code: 0 })
        flushSessionEventLog(runDir, log)
        const latest = buildChatRunPayload({ ...completedResult('done'), runDir, toolCalls: calls,
          gatePolicy: 'strict', turnTelemetry: telemetry }, { task: 'Run the project tests.', projectRoot: dir })
        assert.equal(latest['verifier_receipt_settlement_count'], 2)
        assert.doesNotMatch(JSON.stringify([latest['completion_verification'], latest['next']]), /timed out|blocked before dispatch|stale/)
        const stopped = buildChatRunPayload({ ...failedResult('Budget used'), runDir, toolCalls: calls,
          outcome: 'BUDGET_EXHAUSTED', gatePolicy: 'strict', turnTelemetry: telemetry }, { task: 'Run the project tests.', projectRoot: dir })
        assert.doesNotMatch(JSON.stringify([stopped['completion_verification'], stopped['next']]), /timed out|blocked before dispatch|stale/)

      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('uses settled verifier evidence on a length stop without crediting completion', () => {
    const dir = mkdtempSync(join(tmpdir(), 'babel-length-verifier-'));
    try {
      for (const { exit, historical, status } of [
        { exit: 0, historical: false, status: 'incomplete' },
        { exit: 1, historical: false, status: 'incomplete' },
        { exit: 0, historical: true, status: 'stale' },
      ]) {
        const sessionId = `session-${status}-${exit}`;
        const runDir = join(dir, sessionId);
        mkdirSync(runDir);
        const log = createSessionEventLog(sessionId);
        const turnId = 'length-turn';
        const tool = { turn_id: turnId, tool_call_id: 'call', tool_name: 'test_run', target_summary: 'npm test' };
        const receipt = { command: 'npm test', exit_code: exit, summary: 'Observed', receiptId: 'test-receipt', authority: true };
        recordToolProposed(log, tool);
        recordToolStarted(log, tool);
        recordVerifierAttempt(log, { turn_id: turnId, command_preview: receipt.command, exit_code: exit,
          tool_call_id: tool.tool_call_id, authoritative: true, receipt });
        recordToolTerminal(log, { ...tool, exit_code: exit });
        if (historical) recordMutationBatch(log, turnId, { paths: ['calculator.ts'], changed_bytes: 1, status: 'committed' });
        flushSessionEventLog(runDir, log);
        const telemetry = new ChatTurnTelemetryCollector(0, () => 10).finalize({
          turnId, taskClass: 'general_swe', cumulativeSessionTokens: 0,
        });
        for (const stop of [
          { outcome: 'INFRA_FAILURE', reason_detail: 'output_truncated' },
          { outcome: 'BUDGET_EXHAUSTED', reason_code: 'budget_exhausted' },
        ] as const) {
          const payload = buildChatRunPayload({ ...failedResult('Provider stopped'), runDir,
            ...stop,
            interruptionContract: { task_id: 'task', contract_hash: 'contract', verifier_requirements: ['npm test'], acceptance: [] },
            turnTelemetry: telemetry,
          }, { task: 'Fix the calculation and run npm test', projectRoot: dir });
          const completion = payload['completion_verification'] as Record<string, unknown>;
          assert.equal(payload['terminal_outcome'], stop.outcome);
          assert.equal(completion['status'], status);
          assert.equal(completion['verification'], null);
          assert.equal(completion['authority'], null);
          const observed = payload['verification'] as { exit_code?: number; historical_check?: { exit_code: number } };
          assert.equal(historical ? observed.historical_check?.exit_code : observed.exit_code, exit);
          assert.equal(payload['verifier_receipt'], undefined, 'do not manufacture a live receipt');
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never republishes an older receipt as current after an interrupted turn', () => {
    const payload = buildChatRunPayload({
      ...failedResult('Provider stopped'),
      outcome: 'INFRA_FAILURE', reason_detail: 'output_truncated',
      verifierReceipt: { command: 'npm test', exit_code: 0, summary: 'Passed', stale: true },
    }, { task: 'fix', projectRoot: '/tmp/project' });
    assert.equal(payload['verifier_receipt'], undefined);
    assert.equal((payload['completion_verification'] as { status: string }).status, 'stale');
  });

  it('verifierReceipt with exit_code 0 sets status=pass required=true', () => {
    const payload = buildChatRunPayload(
      {
        status: 'completed',
        answer: 'done',
        usage: EMPTY_USAGE,
        conversation: [],
        verifierReceipt: { command: 'npm test', exit_code: 0, summary: 'All tests passed' },
      },
      { task: 'fix', projectRoot: '/tmp/project' },
    );
    const cv = payload['completion_verification'] as Record<string, unknown>;
    assert.equal(cv['status'], 'pass');
    assert.equal(cv['required'], true);
    assert.equal(cv['authority'], true);
  });

  it('keeps a stale exit-zero receipt as historical in the headless payload', () => {
    const receipt = { command: 'npm test', exit_code: 0, summary: 'Passed', stale: true };
    const payload = buildChatRunPayload({
      ...completedResult('Edited again after the check'),
      outcome: 'UNVERIFIED_PATCH',
      gatePolicy: 'strict',
      verifierReceipt: receipt,
    }, { task: 'fix', projectRoot: '/tmp/project' });

    assert.deepEqual(payload['verification'], {
      status: 'skipped', commands: [], skipped_reason: 'Previous check is stale for the current files',
      historical_check: { status: 'passed', commands: ['npm test'], exit_code: 0 },
    });
    assert.equal(payload['terminal_outcome'], 'UNVERIFIED_PATCH');
    assert.equal(payload['verifier_receipt'], receipt);
    const completion = payload['completion_verification'] as Record<string, unknown>;
    assert.equal(completion['status'], 'not_run');
    assert.equal(completion['required'], true);
  });

  it('non-authoritative pip install receipt never status=pass (4a5d hole)', () => {
    const payload = buildChatRunPayload(
      {
        status: 'completed',
        answer: 'done',
        usage: EMPTY_USAGE,
        conversation: [],
        verifierReceipt: {
          command: 'pip install requests',
          exit_code: 0,
          summary: 'Successfully installed',
        },
        gatePolicy: 'strict',
      },
      { task: 'fix', projectRoot: '/tmp/project' },
    );
    const cv = payload['completion_verification'] as Record<string, unknown>;
    assert.equal(cv['status'], 'not_run');
    assert.equal(cv['authority'], false);
    assert.match(String(cv['reason']), /not an authoritative/i);
  });

  it('verifierReceipt with non-zero exit_code sets status=fail required=true', () => {
    const payload = buildChatRunPayload(
      {
        status: 'completed',
        answer: 'done',
        usage: EMPTY_USAGE,
        conversation: [],
        verifierReceipt: { command: 'pytest', exit_code: 1, summary: 'Tests failed' },
      },
      { task: 'fix', projectRoot: '/tmp/project' },
    );
    const cv = payload['completion_verification'] as Record<string, unknown>;
    assert.equal(cv['status'], 'fail');
    assert.equal(cv['required'], true);
  });

  it('no verifierReceipt + gatePolicy=none sets status=not_required required=false', () => {
    const payload = buildChatRunPayload(
      {
        status: 'completed',
        answer: 'done',
        usage: EMPTY_USAGE,
        conversation: [],
        gatePolicy: 'none',
      },
      { task: 'fix', projectRoot: '/tmp/project' },
    );
    const cv = payload['completion_verification'] as Record<string, unknown>;
    assert.equal(cv['status'], 'not_required');
    assert.equal(cv['required'], false);
  });

  it('no verifierReceipt + gatePolicy=required sets status=not_run required=true', () => {
    const payload = buildChatRunPayload(
      {
        status: 'completed',
        answer: 'done',
        usage: EMPTY_USAGE,
        conversation: [],
        gatePolicy: 'required',
      },
      { task: 'fix', projectRoot: '/tmp/project' },
    );
    const cv = payload['completion_verification'] as Record<string, unknown>;
    assert.equal(cv['status'], 'not_run');
    assert.equal(cv['required'], true);
  });

  it('no verifierReceipt + gatePolicy=strict sets status=not_run required=true', () => {
    const payload = buildChatRunPayload(
      {
        status: 'completed',
        answer: 'done',
        usage: EMPTY_USAGE,
        conversation: [],
        gatePolicy: 'strict',
      },
      { task: 'fix', projectRoot: '/tmp/project' },
    );
    const cv = payload['completion_verification'] as Record<string, unknown>;
    assert.equal(cv['status'], 'not_run');
    assert.equal(cv['required'], true);
  });

  it('no verifierReceipt + no gatePolicy (fallback) sets status=not_required required=false', () => {
    const payload = buildChatRunPayload(completedResult('done'), {
      task: 'fix',
      projectRoot: '/tmp/project',
    });
    const cv = payload['completion_verification'] as Record<string, unknown>;
    assert.equal(cv['status'], 'not_required');
    assert.equal(cv['required'], false);
  });
});

// R0-F: the payload BLOCKED fallback may not treat model prose as authority.
// A successful investigation plus a protocol-shaped BLOCKED line must keep the
// real outcome and must not synthesize a blocked_report. Only genuine failure
// evidence (error/denial/absence) may surface a truthful blocked payload.
describe('buildChatRunPayload blocked-evidence gate (R0-A/R0-F)', () => {
  it('successful read + BLOCKED prose keeps real outcome and emits no blocked_report', () => {
    const payload = buildChatRunPayload(
      {
        status: 'completed',
        outcome: 'NO_CHANGE_REQUIRED',
        answer: 'I read a.txt.\nBLOCKED: I need more info.',
        usage: EMPTY_USAGE,
        conversation: [],
        toolCalls: [
          { tool: 'read_file', target: 'a.txt', detail: 'contents of a.txt' },
        ],
      },
      { task: 'inspect', projectRoot: '/tmp/project' },
    );

    assert.equal(payload['status'], 'ANSWER_READY');
    assert.equal(payload['terminal_outcome'], 'NO_CHANGE_REQUIRED');
    assert.equal(payload['blocked_report'], undefined);
  });

  it('R0-5: a repairable failed read + BLOCKED prose emits no blocked_report', () => {
    const payload = buildChatRunPayload(
      {
        status: 'completed',
        outcome: 'NO_CHANGE_REQUIRED',
        answer: 'Could not read a.txt.\nBLOCKED: required file is unavailable.',
        usage: EMPTY_USAGE,
        conversation: [],
        toolCalls: [
          {
            tool: 'read_file',
            target: 'a.txt',
            detail: 'read failed',
            error: 'ENOENT: no such file or directory',
          },
        ],
      },
      { task: 'inspect', projectRoot: '/tmp/project' },
    );

    assert.equal(payload['status'], 'ANSWER_READY');
    assert.equal(payload['blocked_report'], undefined);
  });

  it('R0-5: a typed denial + BLOCKED prose surfaces a typed blocked payload', () => {
    const payload = buildChatRunPayload(
      {
        status: 'completed',
        outcome: 'NO_CHANGE_REQUIRED',
        answer: 'Could not read a.txt.\nBLOCKED: required file is unreadable.',
        usage: EMPTY_USAGE,
        conversation: [],
        toolCalls: [
          {
            tool: 'read_file',
            target: 'a.txt',
            detail: 'read failed',
            error: 'EACCES: permission denied',
          },
        ],
      },
      { task: 'inspect', projectRoot: '/tmp/project' },
    );

    assert.equal(payload['status'], 'BLOCKED');
    const report = payload['blocked_report'] as Record<string, unknown>;
    assert.ok(report);
    assert.equal(report['status'], 'BLOCKED');
    // The controller-established origin types the report; prose does not.
    assert.equal(report['reason_code'], 'permission_denied');
    assert.equal(report['cause_class'], 'environment');
    // R0-9: the top-level tuple stays coherent with the typed report.
    assert.equal(payload['reason_code'], 'permission_denied');
    assert.equal(payload['cause_class'], 'environment');
    assert.equal(payload['terminal_outcome'], 'BLOCKED_POLICY');
    const checked = report['checked'] as Array<Record<string, unknown>>;
    assert.equal(checked.length, 1);
    assert.equal(checked[0]!['action'], 'read_file');
    assert.equal(checked[0]!['target'], 'a.txt');
  });

  it('successful run_command with clean exit stdout emits no blocked_report', () => {
    const payload = buildChatRunPayload(
      {
        status: 'completed',
        outcome: 'NO_CHANGE_REQUIRED',
        answer: 'Checked the tree.\nBLOCKED: hmm.',
        usage: EMPTY_USAGE,
        conversation: [],
        toolCalls: [
          { tool: 'run_command', target: 'git status', detail: 'clean', exit_code: 0, stdout: 'clean' },
        ] as unknown as NonNullable<ChatResult['toolCalls']>,
      },
      { task: 'inspect', projectRoot: '/tmp/project' },
    );

    assert.equal(payload['status'], 'ANSWER_READY');
    assert.equal(payload['blocked_report'], undefined);
  });
});

test('context refusal CLI text and JSON preserve unresolved charges and useful recovery', async () => {
  const { formatRunResultHuman } = await import('../../cli/structuredOutput.js')
  const result: ChatResult = { ...failedResult('Could not prepare context: workspace snapshot unavailable.'),
    outcome: 'BLOCKED_POLICY', reason_code: 'context_preparation_failed', cause_class: 'harness',
    usage: { ...EMPTY_USAGE, totalCostUSD: 0.039075115852, completeCostUSD: null, costComplete: false, unknownChargeCount: 1, totalTokens: 3162714 },
  }
  const payload = buildChatRunPayload(result, { task: 'Critique current app', projectRoot: '/fixture/current-app' })
  const restored = JSON.parse(JSON.stringify(payload))
  assert.equal(restored.reason_code, 'context_preparation_failed')
  assert.equal(restored.cause_class, 'harness')
  assert.equal(restored.usage.completeCostUSD, null)
  const human = formatRunResultHuman(payload)
  assert.match(human, /known subtotal/)
  assert.match(human, /1 unresolved charge/)
  // The refusal blocked dispatch, so no conversation fallback may be promised.
  assert.match(human, /operational state|preparation\/install failure/i)
  assert.doesNotMatch(human, /conversation/i)
  assert.doesNotMatch(human, /--project-root/)
})


test('CLI coverage counts successful source reads without claiming a rendered UI critique', async () => {
  const { formatRunResultHuman } = await import('../../cli/structuredOutput.js')
  const result = { ...completedResult('Source findings only.'), toolCalls: [
    { tool: 'read_range', target: 'ui.tsx', exit_code: 0 },
    { tool: 'read_file', target: 'missing.tsx', exit_code: 1 },
    { tool: 'list_dir', target: 'src', exit_code: 0 },
  ] } as ChatResult
  const payload = buildChatRunPayload(result, { task: 'Critique UI', projectRoot: '/fixture/current-app' })
  assert.deepEqual(payload['inspection_coverage'], { basis: 'recorded_tool_results', source_reads: 1, visual_checks: 'not_established', completeness: 'not_established' })
  assert.match(formatRunResultHuman(payload), /Visual checks: not established/)
})


test('stream fallback preserves tool exit state for coverage when no aggregate tool log is delivered', async () => {
  const events: ChatEvent[] = [
    { type: 'tool_complete', tool: 'read_range', target: 'ui.tsx', exitCode: 0 },
    { type: 'done', answer: 'Source observation delivered.', usage: EMPTY_USAGE },
  ]
  const result = await consumeChatStream((async function* () { yield* events })(), null)
  const payload = buildChatRunPayload(result, { task: 'Critique UI', projectRoot: '/fixture/current-app' })
  assert.equal((payload['inspection_coverage'] as { source_reads: number }).source_reads, 1)
})

test('an unsupported inspection is not presented as a settled answer or an invitation to edit', () => {
  const payload = buildChatRunPayload({
    ...completedResult('No result'), outcome: 'UNVERIFIED_PATCH', gatePolicy: 'none',
  }, { task: 'What is in the file?', projectRoot: '/tmp/project' }, { taskIntent: 'explain' })
  assert.match(JSON.stringify(payload['completion_verification']), /could not be verified/)
  assert.doesNotMatch(JSON.stringify(payload['next']), /implementation path|make the change/)
})
