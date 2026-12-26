/**
 * TF-08 / TF-11 — terminal truth agreement across shell exit, JSON payload,
 * durable outcome and the TUI-facing user status.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { ChatEngine } from './chatEngine.js';
import { captureChatVerifierReceipt } from './chatEngineVerifierAdapter.js';
import {
  buildChatRunPayload,
  consumeChatStream,
  exitCodeForChatResult,
} from '../interactive/execution/chatCore.js';
import { exitCodeFromOutcome, userFacingStatusFromOutcome } from '../cli/userFacingStatus.js';
import { toGateToolLog } from '../evidence/chatRevisionBinding.js';
import { createExecutorKernel } from '../executor/kernel.js';
import { SafeExecutor } from '../sandbox.js';
import {
  normalizeInspectedNoChange,
  type ChatTerminalSnapshot,
} from './chatEngineTerminalRuntime.js';
import type { ChatResult } from './chatEngine.js';
import type { TerminalOutcome } from '../schemas/agentContracts.js';

function snapshotFor(input: {
  task: string;
  projectRoot?: string;
  toolCallLog: Array<Record<string, unknown>>;
}): ChatTerminalSnapshot {
  return {
    context: {
      options: {
        task: input.task,
        ...(input.projectRoot !== undefined ? { projectRoot: input.projectRoot } : {}),
      },
      executionProfile: 'default',
      taskClass: 'default',
      engineRunId: 'tf08',
      engineRunDir: '/tmp/tf08',
      turnIndex: 0,
      turnId: 'turn-1',
      taskContract: undefined,
      acceptedOperation: 'READ_ONLY',
    },
    outcome: {
      hasMutation: false,
      readOnly: true,
      budgetExceeded: false,
      terminatingLimiter: null,
      terminalLimiterReason: null,
      lastVerifierReceipt: null,
      gatePolicy: 'none',
      lastCriticReceipt: null,
      verifierTampered: false,
      writeCount: 0,
    },
    presentation: {
      accountingWarnings: [],
      conversation: [],
      playbookId: null,
      dedupeHitCount: 0,
      lastRequestPromptTokens: null,
      lastRequestCompletionTokens: null,
      lastRequestModelId: null,
      currentTurnTelemetry: null,
      lastTurnTelemetry: null,
    },
    evidence: {
      sessionEvents: {
        schema_version: 1,
        session_id: 'tf08',
        events: [],
        nextSeq: 0,
        flushedThroughSeq: -1,
      } as never,
      policyEventLog: { record() {} } as never,
      observability: {
        toolCallLog: input.toolCallLog,
      } as never,
    },
    allowance: {
      limits: {} as never,
      postWriteRepairWallCapMs: null,
      criticRepairCostCapUsd: null,
      taskCostBaselineUsd: 0,
    },
  } as unknown as ChatTerminalSnapshot;
}

function installTextRunner(engine: ChatEngine, text: string): void {
  const target = engine as unknown as {
    deliberationRunner: unknown;
    synthesisRunner: unknown;
    shouldUseNativeTools: () => boolean;
  };
  const runner = {
    executeWithToolsStream: async function* () {
      yield { type: 'text_delta', text };
      yield { type: 'done', finishReason: 'stop' };
    },
    execute: async () => ({ type: 'completion', answer: text }),
    getLastInvocationMetadata: () => null,
  };
  target.deliberationRunner = runner;
  target.synthesisRunner = runner;
  target.shouldUseNativeTools = () => true;
}

function result(outcome: TerminalOutcome, answer: string): ChatResult {
  return {
    status: 'completed',
    outcome,
    answer,
    usage: {
      totalCostUSD: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalTokens: 0,
      modelBreakdown: {},
    },
    conversation: [],
  };
}

describe('TF-08 terminal truth', () => {
  test('UNVERIFIED_PATCH is not exit 0 and not user_status success', () => {
    const chat = result('UNVERIFIED_PATCH', 'I changed the file.');
    const payload = buildChatRunPayload(chat, { task: 'patch', projectRoot: '/tmp/project' });
    assert.equal(payload['terminal_outcome'], 'UNVERIFIED_PATCH');
    assert.equal(payload['user_status'], 'not_verified');
    assert.notEqual(exitCodeForChatResult(chat), 0);
    assert.equal(exitCodeForChatResult(chat), exitCodeFromOutcome('UNVERIFIED_PATCH'));
    assert.equal(userFacingStatusFromOutcome('UNVERIFIED_PATCH'), payload['user_status']);
  });

  test('positive control: VERIFIED_COMPLETE and NO_CHANGE_REQUIRED exit 0', () => {
    for (const outcome of ['VERIFIED_COMPLETE', 'NO_CHANGE_REQUIRED'] as TerminalOutcome[]) {
      const chat = result(outcome, 'done');
      assert.equal(exitCodeForChatResult(chat), 0);
      assert.equal(
        buildChatRunPayload(chat, { task: 'ok', projectRoot: '/tmp/project' })['user_status'],
        'success',
      );
    }
  });
});

describe('TF-11 grounded informational result', () => {
  test('only a current host-recorded delegated read can ground its named source', async t => {
    const base = mkdtempSync(join(tmpdir(), 'babel-child-inspection-'));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const root = join(base, 'workspace');
    mkdirSync(root);
    const { chatFinalRevisionRequiredForChat, chatFinalRevisionWitness, hashFinalRevisionFile } = await import('../authority/finalRevision.js');
    writeFileSync(join(root, 'README.md'), '# Current source\n');
    const digest = hashFinalRevisionFile(root, 'README.md');
    assert.ok(digest);
    const finish = (...toolCallLog: Array<Record<string, unknown>>) => normalizeInspectedNoChange(snapshotFor({
      task: 'Explain README.md.', projectRoot: root, toolCallLog,
    }), 'NO_CHANGE_REQUIRED');
    const child = { tool: 'sub_agent', target: 'Inspect README.md.', exit_code: 0, detail: 'README.md was read' };
    assert.equal(finish(child), 'UNVERIFIED_PATCH');
    const executor = new SafeExecutor(root);
    const read = executor.fileRead('/project/README.md').workspace_read;
    assert.ok(read);
    assert.deepEqual(read, { path: 'README.md', digest });
    writeFileSync(join(base, 'outside.md'), 'Separate fixture workspace.\n');
    assert.equal(executor.fileRead(join(base, 'outside.md')).workspace_read, undefined);
    const observed = { ...child, delegatedSourceReads: [read] };
    const mandatory = (entry: typeof child) => chatFinalRevisionRequiredForChat({
      projectRoot: root, ambientReadOnly: false, toolCallLog: toGateToolLog([entry]),
    });
    assert.equal(mandatory(child), false);
    assert.equal(mandatory(observed), true, 'a delegated read needs the same final revision witness as a direct read');
    assert.equal(finish(observed), 'NO_CHANGE_REQUIRED');
    assert.equal(finish({ ...observed, error: 'cancelled' }), 'UNVERIFIED_PATCH');

    const otherFile = join(root, 'notes.md');
    writeFileSync(otherFile, 'Related file.\n');
    const otherRead = executor.fileRead('notes.md').workspace_read;
    assert.ok(otherRead);
    rmSync(otherFile);
    const incompleteLog = toGateToolLog([{ ...observed, delegatedSourceReads: [read, otherRead] }]);
    const witness = chatFinalRevisionWitness(root, incompleteLog);
    assert.ok(witness);
    assert.equal(witness.status, 'unavailable');
    const terminal = createExecutorKernel('chat').completion.decide({
      mode: 'chat', requestedOutcome: 'NO_CHANGE_REQUIRED', hasWrite: false, verificationPolicy: 'required',
      toolCallLog: incompleteLog, finalRevision: witness,
      finalRevisionRequired: chatFinalRevisionRequiredForChat({ projectRoot: root, ambientReadOnly: false, toolCallLog: incompleteLog }),
    });
    assert.equal(terminal.finalOutcome, 'UNVERIFIED_PATCH');

    writeFileSync(join(root, 'README.md'), '# Changed since inspection\n');
    assert.equal(finish(observed), 'UNVERIFIED_PATCH');
  });

  test('a request to preserve a human edit can end with an inspected no-change result', () => {
    const task = 'I updated addition.test.mjs. Preserve that edit. Inspect the current addition function and tell me how it works. Do not change any files or run tests.';
    const projectRoot = '/tmp/project';
    const report = normalizeInspectedNoChange(snapshotFor({
      task,
      projectRoot,
      toolCallLog: [{ tool: 'read_file', target: 'addition.js', exit_code: 0, detail: 'export const add = (a, b) => a + b' }],
    }), 'NO_CHANGE_REQUIRED');
    assert.equal(report, 'NO_CHANGE_REQUIRED');
    assert.equal(normalizeInspectedNoChange(snapshotFor({ task, projectRoot, toolCallLog: [] }), 'NO_CHANGE_REQUIRED'),
      'UNVERIFIED_PATCH');
  });

  test('comparison and follow-up clauses still require the named source reads', () => {
    const projectRoot = '/tmp/project';
    const result = (task: string, paths: string[]) => normalizeInspectedNoChange(snapshotFor({
      task,
      projectRoot,
      toolCallLog: paths.map(target => ({ tool: 'read_file', target, exit_code: 0 })),
    }), 'NO_CHANGE_REQUIRED');
    const comparison = 'Compare src/a.ts and src/b.ts. Keep it brief.';
    assert.equal(result(comparison, []), 'UNVERIFIED_PATCH');
    assert.equal(result(comparison, ['src/a.ts']), 'UNVERIFIED_PATCH');
    assert.equal(result(comparison, ['src/a.ts', 'src/b.ts']), 'NO_CHANGE_REQUIRED');
    const explanation = 'Explain the implementation. Focus on src/a.ts.';
    assert.equal(result(explanation, ['src/b.ts']), 'UNVERIFIED_PATCH');
    assert.equal(result(explanation, ['src/a.ts']), 'NO_CHANGE_REQUIRED');
    assert.equal(result('I updated `addition.test.mjs`. Preserve that edit. Explain addition.js.', ['addition.js']), 'NO_CHANGE_REQUIRED');
    assert.equal(result('Keep addition.test.mjs unchanged. Explain addition.js.', ['addition.js']), 'NO_CHANGE_REQUIRED');
  });

  test('repository explanation with zero successful reads is UNVERIFIED_PATCH, not success', () => {
    const outcome = normalizeInspectedNoChange(
      snapshotFor({ task: 'Explain this repository', projectRoot: '/tmp/project', toolCallLog: [] }),
      'NO_CHANGE_REQUIRED',
    );
    assert.equal(outcome, 'UNVERIFIED_PATCH');
    assert.equal(userFacingStatusFromOutcome(outcome), 'not_verified');
    assert.notEqual(exitCodeFromOutcome(outcome), 0);
  });

  test('positive control: one successful source observation keeps NO_CHANGE_REQUIRED', () => {
    const outcome = normalizeInspectedNoChange(
      snapshotFor({
        task: 'Explain this repository',
        projectRoot: '/tmp/project',
        toolCallLog: [
          {
            tool: 'read_file',
            target: 'README.md',
            exit_code: 0,
            detail: '# Babel',
          },
        ],
      }),
      'NO_CHANGE_REQUIRED',
    );
    assert.equal(outcome, 'NO_CHANGE_REQUIRED');
    assert.equal(userFacingStatusFromOutcome(outcome), 'success');
    assert.equal(exitCodeFromOutcome(outcome), 0);
  });

  test('engine path: ungrounded repository answer ends UNVERIFIED_PATCH and exits nonzero', async () => {
    const root = mkdtempSync(join(tmpdir(), 'babel-tf11-'));
    const engine = new ChatEngine({
      task: 'Explain this repository',
      projectRoot: root,
      model: 'deepseek-v4-flash',
      maxTurns: 2,
    });
    writeFileSync(join(root, 'README.md'), '# project\n');
    installTextRunner(engine, 'This project is a small parser.');
    try {
      const chat = await consumeChatStream(engine.submitMessageStream('Explain this repository'), null);
      assert.equal(chat.outcome, 'UNVERIFIED_PATCH');
      assert.equal(chat.status, 'completed');
      const payload = buildChatRunPayload(chat, {
        task: 'Explain this repository',
        projectRoot: root,
      });
      assert.equal(payload['user_status'], 'not_verified');
      assert.equal(exitCodeForChatResult(chat), 6);
    } finally {
      engine.closeAdmissionStore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('conversational turn does not require repository inspection', () => {
    const outcome = normalizeInspectedNoChange(
      snapshotFor({ task: 'hello', projectRoot: '/tmp/project', toolCallLog: [] }),
      'NO_CHANGE_REQUIRED',
    );
    assert.equal(outcome, 'NO_CHANGE_REQUIRED');
  });

  test('an informational answer with a refused write still needs a source read', () => {
    // A denied write is not the deliverable for a question: without a source
    // observation the explanation remains unverified even though the engine
    // refused the model's native write.
    const outcome = normalizeInspectedNoChange(
      snapshotFor({
        task: 'Explain this file without changing it.',
        projectRoot: '/tmp/project',
        toolCallLog: [
          {
            tool: 'write_file',
            target: 'fixture.txt',
            detail: 'hard-plan-mode',
            error: 'blocked',
            exit_code: 1,
          },
        ],
      }),
      'NO_CHANGE_REQUIRED',
    );
    assert.equal(outcome, 'UNVERIFIED_PATCH');
    assert.equal(exitCodeFromOutcome(outcome), 6);
  });

  test('an edit request with a refused write stays blocked and exits nonzero', () => {
    const outcome = normalizeInspectedNoChange(
      snapshotFor({
        task: 'Fix this file without changing it.',
        projectRoot: '/tmp/project',
        toolCallLog: [
          {
            tool: 'write_file',
            target: 'fixture.txt',
            detail: 'hard-plan-mode',
            error: 'blocked',
            exit_code: 1,
          },
        ],
      }),
      'NO_CHANGE_REQUIRED',
    );
    assert.equal(outcome, 'BLOCKED_POLICY');
    assert.equal(userFacingStatusFromOutcome(outcome), 'blocked');
    assert.equal(exitCodeFromOutcome(outcome), 1);
  });

  test('an edit-denial task with no refused write still needs a source read', () => {
    // Either half alone keeps the TF-11 demotion: a bare edit-denial whose
    // model answered with text only still has the explanation as its
    // deliverable, and an ungrounded answer must not certify success.
    const outcome = normalizeInspectedNoChange(
      snapshotFor({ task: 'Explain this file without changing it.', projectRoot: '/tmp/project', toolCallLog: [] }),
      'NO_CHANGE_REQUIRED',
    );
    assert.equal(outcome, 'UNVERIFIED_PATCH');
    assert.equal(exitCodeFromOutcome(outcome), 6);
  });

  test('a refused write without the operator no-edit contract is not the admission flow', () => {
    // The refused mutation alone cannot lift the informational demotion when
    // the task acceptance never forbade edits.
    const outcome = normalizeInspectedNoChange(
      snapshotFor({
        task: 'Explain this repository',
        projectRoot: '/tmp/project',
        toolCallLog: [
          {
            tool: 'write_file',
            target: 'README.md',
            detail: 'hard-plan-mode',
            error: 'blocked',
            exit_code: 1,
          },
        ],
      }),
      'NO_CHANGE_REQUIRED',
    );
    assert.equal(outcome, 'UNVERIFIED_PATCH');
  });

  test('implementation no-change without inspection evidence still fails closed', () => {
    const snapshot = snapshotFor({
      task: 'fix the failing test',
      projectRoot: '/tmp/project',
      toolCallLog: [],
    });
    (snapshot.context as { acceptedOperation?: string | undefined }).acceptedOperation = undefined;
    const outcome = normalizeInspectedNoChange(snapshot, 'NO_CHANGE_REQUIRED');
    assert.equal(outcome, 'AGENT_FAILURE');
  });
});

describe('verification-only terminal evidence', () => {
  const request = 'Verify the current change by running `npm test`. Do not edit any files. Run this exact tool call now, then tell me which tests passed.\n[TOOL:run_command]\ncommand: npm test';
  const read = { tool: 'read_file', target: 'package.json', exit_code: 0, detail: 'scripts' };

  test('Desktop verification-only request with a bare finish cannot publish success', async () => {
    const root = mkdtempSync(join(tmpdir(), 'babel-verification-only-'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    const engine = new ChatEngine({ task: request, projectRoot: root, model: 'deepseek-v4-flash', maxTurns: 2 });
    installTextRunner(engine, 'finish');
    try {
      const chat = await consumeChatStream(engine.submitMessageStream(request), null);
      assert.equal(chat.outcome, 'UNVERIFIED_PATCH');
      assert.equal(exitCodeForChatResult(chat), 6);
      assert.equal(buildChatRunPayload(chat, { task: request, projectRoot: root })['user_status'], 'not_verified');
      assert.match(chat.answer, /verification.*unconfirmed/i);
    } finally {
      engine.closeAdmissionStore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a read or an unbound tool result cannot stand in for the requested check', () => {
    for (const task of [request, 'Run the test suite.', 'Run npm test.', 'Please execute `node --test`.', 'Verify with pytest.']) {
      const snapshot = snapshotFor({ task, projectRoot: '/tmp/project', toolCallLog: [
        read, { tool: 'run_command', target: 'npm test', exit_code: 0 },
      ] });
      assert.equal(normalizeInspectedNoChange(snapshot, 'NO_CHANGE_REQUIRED'), 'UNVERIFIED_PATCH', task);
      assert.equal(normalizeInspectedNoChange(snapshot, 'BLOCKED_POLICY'), 'BLOCKED_POLICY');
    }
  });

  test('only a current authoritative result for the requested check preserves no-change', async t => {
    const root = mkdtempSync(join(tmpdir(), 'babel-check-receipt-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const source = join(root, 'math.js');
    writeFileSync(source, 'export const double = n => 2 * n;');
    const receipt = await captureChatVerifierReceipt({
      projectRoot: root, command: 'npm test', exitCode: 0, summary: 'fixture pass',
      mutationPaths: ['math.js'], stdout: '# tests 2\n# pass 2\n# fail 0\n# skipped 0\n',
    });
    assert.ok(receipt);
    const snapshot = snapshotFor({ task: request, projectRoot: root, toolCallLog: [] });
    for (const overrides of [{ command: 'pytest' }, { tests_total: 0 }, { authority: false }, { exit_code: 1 }]) {
      snapshot.outcome.lastVerifierReceipt = { ...receipt, ...overrides };
      assert.equal(normalizeInspectedNoChange(snapshot, 'NO_CHANGE_REQUIRED'), 'UNVERIFIED_PATCH');
    }
    snapshot.outcome.lastVerifierReceipt = receipt;
    assert.equal(normalizeInspectedNoChange(snapshot, 'NO_CHANGE_REQUIRED'), 'NO_CHANGE_REQUIRED');
    writeFileSync(source, 'export const double = n => n + 2;');
    assert.equal(normalizeInspectedNoChange(snapshot, 'NO_CHANGE_REQUIRED'), 'UNVERIFIED_PATCH');
    assert.equal(receipt.stale, true);
  });

  test('an actual current test receipt satisfies verification-only work without an edit or source read', async t => {
    const root = mkdtempSync(join(tmpdir(), 'babel-verify-current-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    writeFileSync(join(root, 'math.js'), 'export const double = n => 2 * n;')
    const receipt = await captureChatVerifierReceipt({
      projectRoot: root, command: 'npm test', exitCode: 0, summary: 'fixture pass',
      mutationPaths: ['math.js'], stdout: '# tests 2\n# pass 2\n# fail 0\n# skipped 0\n',
    })
    assert.ok(receipt)
    const task = 'Run npm test and verify the existing work. Do not edit any files.'
    const snapshot = snapshotFor({ task, projectRoot: root, toolCallLog: [] })
    snapshot.outcome.lastVerifierReceipt = receipt
    snapshot.outcome.currentCheckReceipts = () => []
    assert.equal(normalizeInspectedNoChange(snapshot, 'NO_CHANGE_REQUIRED'), 'UNVERIFIED_PATCH',
      'an unselected last receipt cannot prove the active task')
    snapshot.outcome.currentCheckReceipts = () => [receipt]
    assert.equal(normalizeInspectedNoChange(snapshot, 'NO_CHANGE_REQUIRED'), 'NO_CHANGE_REQUIRED')
    const conditional = snapshotFor({
      task: 'Run npm test. If it fails, fix the regression and rerun it.',
      projectRoot: root,
      toolCallLog: [],
    })
    conditional.context.acceptedOperation = 'MUTATING'
    conditional.outcome.lastVerifierReceipt = receipt
    conditional.outcome.currentCheckReceipts = () => [receipt]
    for (const command of [null, 'npm test -- --filter component', 'npm test']) {
      conditional.context.conditionalRepairCommand = command
      assert.equal(normalizeInspectedNoChange(conditional, 'VERIFIED_COMPLETE'),
        command === 'npm test' ? 'NO_CHANGE_REQUIRED' : 'UNVERIFIED_PATCH')
    }
    writeFileSync(join(root, 'math.js'), 'export const double = n => n;')
    assert.equal(normalizeInspectedNoChange(conditional, 'VERIFIED_COMPLETE'), 'UNVERIFIED_PATCH')
  })

  test('a targeted check cannot stand in for a full suite or a missing second command', async t => {
    const root = mkdtempSync(join(tmpdir(), 'babel-check-scope-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    execFileSync('git', ['init', '-q'], { cwd: root });
    writeFileSync(join(root, 'one.test.js'), 'export {}');
    // A question about how many tests passed needs a real runner identity
    // and its full count footer. An exit code alone cannot answer it.
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    for (const [task, command, expected] of [
      ['Run the test suite.', 'npm test', 'NO_CHANGE_REQUIRED'],
      ['Run the test suite.', 'node --test one.test.js', 'UNVERIFIED_PATCH'],
      ['Run npm test. Run pytest.', 'npm test', 'UNVERIFIED_PATCH'],
      ['Run npm test and pytest.', 'npm test', 'UNVERIFIED_PATCH'],
      ['Run npm test and then run pytest.', 'pytest', 'UNVERIFIED_PATCH'],
      ['Run node --test one.test.js.', 'node --test one.test.js', 'NO_CHANGE_REQUIRED'],
      ['Run node --test one.test.js. Explain one.test.js.', 'node --test one.test.js', 'UNVERIFIED_PATCH'],
      ['Run node --test one.test.js. Explain the repository.', 'node --test one.test.js', 'UNVERIFIED_PATCH'],
      ['Run npm test. Tell me what passed.', 'npm test', 'NO_CHANGE_REQUIRED'],
      ['Run npm test. Summarize the output.', 'npm test', 'NO_CHANGE_REQUIRED'],
      ['Run npm test. Summarize the test results.', 'npm test', 'NO_CHANGE_REQUIRED'],
      ['Run npm test. Tell me how many tests passed.', 'npm test', 'NO_CHANGE_REQUIRED'],
      ['Run the test suite. Summarize the test results.', 'npm test', 'NO_CHANGE_REQUIRED'],
      ['Run the test suite and summarize the test results.', 'npm test', 'NO_CHANGE_REQUIRED'],
      ['Run the test suite before you explain one.test.js.', 'npm test', 'UNVERIFIED_PATCH'],
      ['Run npm test. Summarize the project test results.', 'npm test', 'NO_CHANGE_REQUIRED'],
      ['Run npm test before you explain one.test.js.', 'npm test', 'UNVERIFIED_PATCH'],
      ['- Run node --test one.test.js', 'node --test one.test.js', 'NO_CHANGE_REQUIRED'],
      ['Verify with node --test one.test.js. Explain the repository.', 'node --test one.test.js', 'UNVERIFIED_PATCH'],
      ['Run node --test one.test.js and explain the repository.', 'node --test one.test.js', 'UNVERIFIED_PATCH'],
    ] as const) {
      const snapshot = snapshotFor({ task, projectRoot: root, toolCallLog: [] });
      snapshot.outcome.lastVerifierReceipt = await captureChatVerifierReceipt({
        projectRoot: root, command, exitCode: 0, summary: 'fixture pass',
        mutationPaths: [], allowRepositoryScopeForGreenNoChange: true,
        stdout: '# tests 2\n# suites 0\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n',
      });
      assert.equal(normalizeInspectedNoChange(snapshot, 'NO_CHANGE_REQUIRED'), expected, task + ' / ' + command);
    }
    const mixed = snapshotFor({ task: 'Run node --test one.test.js. Explain the repository.', projectRoot: root,
      toolCallLog: [{ tool: 'read_file', target: 'one.test.js', exit_code: 0 }] });
    mixed.outcome.lastVerifierReceipt = await captureChatVerifierReceipt({
      projectRoot: root, command: 'node --test one.test.js', exitCode: 0, summary: 'fixture pass',
      mutationPaths: [], allowRepositoryScopeForGreenNoChange: true,
      stdout: '# tests 2\n# pass 2\n# fail 0\n# skipped 0\n',
    });
    assert.equal(normalizeInspectedNoChange(mixed, 'NO_CHANGE_REQUIRED'), 'NO_CHANGE_REQUIRED');
  });

  test('two requested checks need both current receipts', async t => {
    const root = mkdtempSync(join(tmpdir(), 'babel-two-checks-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const source = join(root, 'math.js');
    writeFileSync(source, 'export {}');
    const snapshot = snapshotFor({ task: 'Run npm test. Run pytest.', projectRoot: root, toolCallLog: [] });
    const capture = (command: string) => captureChatVerifierReceipt({
      projectRoot: root, command, exitCode: 0, summary: 'pass', mutationPaths: ['math.js'],
    });
    const first = await capture('npm test');
    const second = await capture('pytest');
    assert.ok(first && second);
    snapshot.outcome.lastVerifierReceipt = second;
    snapshot.outcome.currentCheckReceipts = () => [second];
    assert.equal(normalizeInspectedNoChange(snapshot, 'NO_CHANGE_REQUIRED'), 'UNVERIFIED_PATCH');
    snapshot.outcome.currentCheckReceipts = () => [first, second];
    assert.equal(normalizeInspectedNoChange(snapshot, 'NO_CHANGE_REQUIRED'), 'NO_CHANGE_REQUIRED');
    first.stale = true;
    assert.equal(normalizeInspectedNoChange(snapshot, 'NO_CHANGE_REQUIRED'), 'UNVERIFIED_PATCH');
  });

  test('discussion, optional checks, examples, explicit prohibitions and plans remain separate', () => {
    for (const task of [
      'Explain how to run npm test.', 'Do not run npm test.', 'Run tests if available.',
      'Review the test instructions.\n> Run npm test.', 'What does `npm test` do?',
      'Please plan how to run the test suite.', 'Run `node --version`.',
    ]) {
      const snapshot = snapshotFor({ task, projectRoot: '/tmp/project', toolCallLog: [read] });
      assert.equal(normalizeInspectedNoChange(snapshot, 'NO_CHANGE_REQUIRED'), 'NO_CHANGE_REQUIRED', task);
    }
    const plan = snapshotFor({ task: request, projectRoot: '/tmp/project', toolCallLog: [] });
    plan.context.executionProfile = 'plan';
    assert.equal(normalizeInspectedNoChange(plan, 'NO_CHANGE_REQUIRED'), 'NO_CHANGE_REQUIRED');
  });
});

test('a rejected or failed attempted change cannot become successful no-change via an earlier read', () => {
  const inspect = { tool: 'read_file', target: 'x.js', detail: '16 B', exit_code: 0 }
  for (const tool of ['str_replace', 'write_file', 'apply_patch']) {
    for (const error of ['blocked', 'invalid_argument', 'cancelled']) {
      const value = normalizeInspectedNoChange(snapshotFor({
        task: 'The flag in x.js ought to be off.', projectRoot: '/tmp/project',
        toolCallLog: [inspect, { tool, error, target: 'x.js', exit_code: 1, preDispatchNoEffect: true }],
      }), 'NO_CHANGE_REQUIRED')
      assert.notEqual(exitCodeFromOutcome(value), 0, tool + ' ' + error)
    }
  }
})

test('a read before a refused final edit cannot certify a preview or an answer', () => {
  const read = { tool: 'read_file', target: 'x.js', detail: '16 B', exit_code: 0 }
  const rejected = { tool: 'str_replace', target: 'x.js', error: 'blocked', exit_code: 1 }
  for (const task of ['Preview only. Change x.js.', 'Did you fix x.js?']) {
    for (const answer of ['Done.', 'I attempted the requested change.', 'Changed x.js to return 2.']) {
      const outcome = normalizeInspectedNoChange(snapshotFor({
        task, projectRoot: '/tmp/project', toolCallLog: [read, rejected],
      }), 'NO_CHANGE_REQUIRED', answer)
      assert.notEqual(exitCodeFromOutcome(outcome), 0)
    }
  }
})

test('inspection does not succeed with skipped, stale or explicitly unavailable evidence', async t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-no-answer-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'events.log'), 'last: 10')
  const { hashFinalRevisionFile } = await import('../authority/finalRevision.js')
  const read = { tool: 'read_file', target: 'events.log', detail: '8 B', exit_code: 0,
    read_revision_hash: hashFinalRevisionFile(root, 'events.log') }
  const finish = (entry: object, answer: string) => normalizeInspectedNoChange(snapshotFor({
    projectRoot: root, task: 'Find the final event in events.log. Do not edit.', toolCallLog: [{ ...entry }],
  }), 'NO_CHANGE_REQUIRED', answer)
  assert.equal(finish(read, 'The last event was 10.'), 'NO_CHANGE_REQUIRED')
  assert.equal(finish({ ...read, detail: 'read_limit' }, 'The last event was 10.'), 'UNVERIFIED_PATCH')
  assert.equal(finish(read, 'I could not see the last event in the available log.'), 'UNVERIFIED_PATCH')
  assert.equal(finish(read, ''), 'UNVERIFIED_PATCH')
  writeFileSync(join(root, 'events.log'), 'last: 22')
  assert.equal(finish(read, 'The last event was 10.'), 'UNVERIFIED_PATCH')
})
