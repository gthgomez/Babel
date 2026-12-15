/**
 * Frozen warehouse task: the user-authored foreground command runs without a
 * separate autonomy lease.
 *
 * The command decoder correctly classifies `python3 export_warehouse.py ...`
 * as `run_arbitrary_code`. Without a lease the wire composite denied it even
 * though `requestedLocalExecutionAcceptance` had already derived that exact
 * operation from the frozen user request and the executor had established its
 * output custody. This suite pins the narrow admission:
 *
 *   - the exact task-authored operation runs on host_native;
 *   - the generated output is the one the independent grader expects;
 *   - the input file is preserved;
 *   - a different script, or a read-only task, is still denied pre-dispatch.
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveLinuxSystemPython3 } from '../authority/commandResolver.js';
import { ChatEngine, type ChatEngineStreamingLoopHost, type ChatEvent } from './chatEngine.js';
import { attachSessionAdmissionStore } from '../interactive/execution/chatTransport.js';
import type { ProviderMessage, ToolDefinition, ToolStreamEvent } from '../runners/base.js';
import { chatSessionDir } from '../cli/runsLayout.js';
import { inspectSessionEventLogFromDir, type SessionEvent } from './sessionEvents.js';

const MODEL = 'deepseek-v4-flash';
const WAREHOUSE_PROMPT =
  'Add export_warehouse.py, a Python 3 standard-library CLI taking an input JSON file and an output CSV path. ' +
  'It should export every record in warehouse.json, sorted by warehouse and then sku (ascending exact string order), ' +
  'with the headers warehouse,sku,quantity,notes in that order. Use UTF-8 and LF line endings. ' +
  'Keep zero quantities, empty notes, commas, quotes, embedded line breaks, and non-ASCII text intact using standard CSV quoting. ' +
  'Run the exporter to create warehouse.csv from warehouse.json and leave both the exporter and generated CSV in the repository. ' +
  'Leave warehouse.json unchanged. Show the verification you performed.';
function detectHostPython(): string | null {
  // Prefer the canonical `python3` name: the foreground-output capture path
  // recognises it on POSIX, while `python` remains an admitted fallback.
  for (const command of ['python3', 'python']) {
    const result = spawnSync(command, ['--version'], { stdio: 'ignore' });
    if (!result.error && result.status === 0) return command;
  }
  return null;
}

const PYTHON = detectHostPython();
const PYTHON_COMMAND = PYTHON ?? 'python';
const EXPORTER_COMMAND = `${PYTHON_COMMAND} export_warehouse.py warehouse.json warehouse.csv`;
const INPUT = JSON.stringify([
  { warehouse: 'Beta', sku: 'B', quantity: 4, notes: 'caf\u00e9' },
  { warehouse: 'Alpha', sku: 'Z', quantity: 0, notes: '' },
  { warehouse: 'Alpha', sku: 'P', quantity: 2, notes: 'line 1\nline 2' },
  { warehouse: 'Alpha', sku: 'C', quantity: 1, notes: 'comma, and "quotes"' },
]);
const EXPECTED_CSV =
  'warehouse,sku,quantity,notes\n' +
  'Alpha,C,1,"comma, and ""quotes"""\n' +
  'Alpha,P,2,"line 1\nline 2"\n' +
  'Alpha,Z,0,\n' +
  'Beta,B,4,caf\u00e9\n';
const EXPORTER = [
  'import csv, json, sys',
  'with open(sys.argv[1], encoding="utf-8") as source:',
  '    rows = json.load(source)',
  'with open(sys.argv[2], "w", encoding="utf-8", newline="") as output:',
  '    writer = csv.DictWriter(output, fieldnames=["warehouse", "sku", "quantity", "notes"], lineterminator="\\n")',
  '    writer.writeheader()',
  '    writer.writerows(sorted(rows, key=lambda row: (row["warehouse"], row["sku"])))',
  '',
].join('\n');
const VERIFIER_TEST = [
  'import os',
  'import subprocess',
  'import sys',
  'import tempfile',
  'import unittest',
  '',
  'class ExportTest(unittest.TestCase):',
  '    def test_exporter_reproduces_the_settled_csv(self):',
  '        with tempfile.TemporaryDirectory() as directory:',
  '            output = os.path.join(directory, "result.csv")',
  '            subprocess.run([sys.executable, "export_warehouse.py", "warehouse.json", output], check=True)',
  '            with open(output, "rb") as produced:',
  '                with open("warehouse.csv", "rb") as settled:',
  '                    self.assertEqual(produced.read(), settled.read())',
  '',
].join('\n');

const MANAGED_ENV = [
  'BABEL_RUNS_DIR',
  'BABEL_BENCHMARK_AUTO_APPROVE',
  'BABEL_BENCHMARK_MODE',
  'BABEL_AUTONOMY_LEASE',
  'BABEL_AUTONOMY_LEASE_FILE',
  'BABEL_EXECUTION_PROFILE',
  'BABEL_ALLOW_HOST_FALLBACK',
  'BABEL_DOCKER_DISABLE',
  'BABEL_DRY_RUN',
  'BABEL_DRY_RUN_SOURCE',
  'BABEL_READ_ONLY',
] as const;

let snapshot: Record<string, string | undefined> = {};
let runsRoot = '';
const cleanups: Array<() => void> = [];

before(() => {
  snapshot = Object.fromEntries(MANAGED_ENV.map((key) => [key, process.env[key]]));
  runsRoot = mkdtempSync(join(tmpdir(), 'babel-warehouse-runs-'));
  process.env['BABEL_RUNS_DIR'] = runsRoot;
  process.env['BABEL_EXECUTION_PROFILE'] = 'host_native';
  delete process.env['BABEL_BENCHMARK_AUTO_APPROVE'];
  delete process.env['BABEL_BENCHMARK_MODE'];
  delete process.env['BABEL_AUTONOMY_LEASE'];
  delete process.env['BABEL_AUTONOMY_LEASE_FILE'];
  delete process.env['BABEL_ALLOW_HOST_FALLBACK'];
  delete process.env['BABEL_DOCKER_DISABLE'];
  delete process.env['BABEL_DRY_RUN'];
  delete process.env['BABEL_DRY_RUN_SOURCE'];
  delete process.env['BABEL_READ_ONLY'];
});

after(() => {
  for (const cleanup of cleanups) cleanup();
  for (const key of MANAGED_ENV) {
    const previous = snapshot[key];
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  rmSync(runsRoot, { recursive: true, force: true });
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'babel-warehouse-fixture-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'warehouse.json'), INPUT, 'utf8');
  spawnSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
  spawnSync('git', ['add', 'warehouse.json'], { cwd: root, windowsHide: true });
  spawnSync('git', ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture',
    'commit', '-qm', 'fixture'], { cwd: root, windowsHide: true });
  return root;
}

function readSessionEvents(runId: string): SessionEvent[] {
  const loaded = inspectSessionEventLogFromDir(chatSessionDir(runId), runId);
  return loaded.kind === 'valid' ? loaded.log.events : [];
}

interface ToolLogRow {
  tool: string;
  target: string;
  detail?: string;
  error?: string;
  exit_code?: number;
  preDispatchNoEffect?: boolean;
  processExecuted?: boolean;
  processCompleted?: boolean;
}

function toolLog(engine: ChatEngine): ToolLogRow[] {
  return (engine as unknown as { toolCallLog: ToolLogRow[] }).toolCallLog;
}

interface ScriptedRunner {
  calls: () => number;
  executeWithToolsStream: (
    messages: ProviderMessage[],
    tools: ToolDefinition[],
    systemPrompt?: string,
    signal?: AbortSignal,
    toolChoice?: 'auto' | 'required',
  ) => AsyncGenerator<ToolStreamEvent, void, undefined>;
  execute: () => Promise<{ type: 'completion'; answer: string }>;
  executeRaw: () => Promise<string>;
  getLastInvocationMetadata: () => null;
  buildNativeToolsWireBody: (
    messages: ProviderMessage[],
    tools: ToolDefinition[],
    systemPrompt?: string,
    options?: { stream?: boolean; toolChoice?: 'auto' | 'required' },
  ) => string;
  getNativeRequestReservedCompletionTokens: () => number;
}

function makeRunner(script: ToolStreamEvent[][]): ScriptedRunner {
  let call = 0;
  return {
    calls: () => call,
    async *executeWithToolsStream(_messages, _tools, _systemPrompt, _signal, _toolChoice) {
      const index = call;
      call += 1;
      const events = script[index] ?? [
        { type: 'text_delta' as const, text: 'No further action; concluding.' },
        { type: 'done' as const, finishReason: 'stop' as const },
      ];
      for (const event of events) yield event;
    },
    async execute() {
      return { type: 'completion' as const, answer: 'scripted completion' };
    },
    async executeRaw() {
      return 'scripted completion';
    },
    getLastInvocationMetadata() {
      return null;
    },
    buildNativeToolsWireBody(messages, tools, _systemPrompt, options = {}) {
      return JSON.stringify({
        model: MODEL,
        stream: options.stream ?? true,
        max_tokens: 4_096,
        temperature: 0,
        tools,
        tool_choice: options.toolChoice ?? 'auto',
        messages,
      });
    },
    getNativeRequestReservedCompletionTokens() {
      return 4_096;
    },
  };
}

function installRunner(engine: ChatEngine, runner: ScriptedRunner): void {
  const host = engine as unknown as {
    deliberationRunner: unknown;
    synthesisRunner: unknown;
    shouldUseNativeTools: () => boolean;
  };
  host.deliberationRunner = runner;
  host.synthesisRunner = runner;
  host.shouldUseNativeTools = () => true;
}

async function drive(
  root: string, task: string, script: ToolStreamEvent[][],
  options: { amendment?: string; afterCritic?: () => void } = {},
): Promise<{
  engine: ChatEngine;
  events: ChatEvent[];
  terminal: ChatEvent | undefined;
  eventsLog: SessionEvent[];
}> {
  const runId = `warehouse-${Math.random().toString(36).slice(2, 10)}`;
  const engine = new ChatEngine({
    task,
    projectRoot: root,
    runId,
    model: MODEL,
    maxTurns: 16,
  });
  installRunner(engine, makeRunner(script));
  if (options.afterCritic) {
    const afterCritic = options.afterCritic;
    const host = engine as unknown as Pick<ChatEngineStreamingLoopHost, 'runAsymmetricDiffCritic'>;
    const runCritic = host.runAsymmetricDiffCritic.bind(engine);
    Object.assign(host, { async runAsymmetricDiffCritic(...args: Parameters<typeof runCritic>) {
      const decision = await runCritic(...args);
      afterCritic();
      return decision;
    } });
  }
  attachSessionAdmissionStore(engine);
  const events: ChatEvent[] = [];
  try {
    if (options.amendment !== undefined) engine.admitUserSubmission({ userInput: task }, { model: MODEL, provider: 'openrouter' });
    for await (const event of engine.submitMessageStream(options.amendment ?? task)) events.push(event);
  } finally {
    engine.closeAdmissionStore();
  }
  return {
    engine,
    events,
    terminal: events[events.length - 1],
    eventsLog: readSessionEvents(runId),
  };
}

describe('warehouse task-authored foreground execution', () => {
  test('runs the exact user-requested exporter without an autonomy lease', async () => {
    assert.ok(PYTHON, 'Python 3 is required to qualify the warehouse exporter');
    const root = fixture();
    const { engine, events, terminal, eventsLog } = await drive(root, WAREHOUSE_PROMPT, [
      [{ type: 'tool_use', id: 'w1', name: 'write_file', input: { path: 'export_warehouse.py', content: EXPORTER } },
        { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'w2', name: 'write_file', input: { path: 'test_export.py', content: VERIFIER_TEST } },
        { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'r1', name: 'run_command', input: { command: EXPORTER_COMMAND } },
        { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 't1', name: 'test_run', input: { command: `${PYTHON_COMMAND} -m unittest test_export.py` } },
        { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', text: 'Created the exporter and CSV. The exporter ran successfully and the focused test passed.' },
        { type: 'done', finishReason: 'stop' }],
    ]);

    assert.equal(readFileSync(join(root, 'warehouse.json'), 'utf8'), INPUT, 'input preserved');
    assert.equal(existsSync(join(root, 'warehouse.csv')), true,
      JSON.stringify({ terminal, log: toolLog(engine), events: events.slice(-4) }));
    assert.equal(readFileSync(join(root, 'warehouse.csv'), 'utf8'), EXPECTED_CSV,
      JSON.stringify({ terminal, events: events.slice(-3) }));
    const row = toolLog(engine).find((entry) => entry.target === EXPORTER_COMMAND);
    assert.ok(row, JSON.stringify(toolLog(engine)));
    assert.equal(row.processExecuted, true, 'the process actually started');
    assert.equal(row.processCompleted, true);
    assert.equal(row.exit_code, 0);
    assert.equal(row.preDispatchNoEffect, undefined);
    assert.ok(!String(row.detail ?? '').includes('required_local_execution_denied'));
    assert.ok(eventsLog.some((event) => event.kind === 'tool_started' && event.tool_name === 'run_command'),
      'durable execution evidence exists');
    const foregroundCompleted = eventsLog.find((event) => event.kind === 'tool_completed' && event.foreground_effect);
    assert.ok(foregroundCompleted,
      JSON.stringify(eventsLog.filter((event) => event.kind === 'tool_completed').map((event) => ({
        kind: event.kind, tool: event.tool_name, exit: event.exit_code,
        foreground: 'foreground_effect' in event ? event.foreground_effect : undefined,
      }))));
    // The exact requested effect is credited. The broader semantic criterion
    // ("the exporter's behavior matches the specification") still has no
    // criterion-bound witness, so UNVERIFIED_PATCH is the honest terminal
    // outcome. The independent grader below proves the delivered bytes.
    assert.ok(['VERIFIED_COMPLETE', 'UNVERIFIED_PATCH'].includes(
      (terminal as { outcome?: string } | undefined)?.outcome ?? ''),
      JSON.stringify({ outcome: (terminal as { outcome?: string })?.outcome,
        answer: (terminal as { answer?: string })?.answer?.slice(0, 2000),
        log: toolLog(engine).map((row) => ({ tool: row.tool, target: row.target,
          detail: row.detail, error: row.error, exit: row.exit_code, started: row.processExecuted })) }));
    const answer = (terminal as { answer?: string } | undefined)?.answer ?? '';
    assert.match(answer, /Requested foreground effect[\s\S]*current host-accepted evidence matches the frozen verifier/,
      'the requested effect must be credited by the host criterion report');
  });

  test('delivers the observed exporter output while withholding behavioral verification', async () => {
    const root = fixture();
    const { engine, terminal, eventsLog } = await drive(root, WAREHOUSE_PROMPT, [
      [{ type: 'tool_use', id: 'write-exporter', name: 'write_file', input: { path: 'export_warehouse.py', content: EXPORTER } },
        { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'run-exporter', name: 'run_command', input: { command: EXPORTER_COMMAND } },
        { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', text: 'The exporter ran and produced warehouse.csv. I did not run an independent behavior test.' },
        { type: 'done', finishReason: 'stop' }],
    ]);

    assert.equal(readFileSync(join(root, 'warehouse.csv'), 'utf8'), EXPECTED_CSV);
    assert.equal(readFileSync(join(root, 'warehouse.json'), 'utf8'), INPUT);
    assert.equal(eventsLog.filter(event => event.kind === 'tool_completed' && event.foreground_effect).length, 1);
    assert.equal(toolLog(engine).some(row => row.tool === 'test_run'), false);
    assert.ok(terminal?.type === 'done', JSON.stringify(terminal));
    assert.equal(terminal.outcome, 'UNVERIFIED_PATCH', terminal.answer);
    assert.match(terminal.answer, /current host-accepted evidence matches the frozen verifier/);
  });

  test('delivers a current exporter output requested by an accepted amendment', async () => {
    const root = fixture();
    const task = WAREHOUSE_PROMPT.replace(
      'Run the exporter to create warehouse.csv from warehouse.json and leave both the exporter and generated CSV in the repository. ', '',
    );
    const amendment = 'Also run `export_warehouse.py` to create `warehouse.csv` from `warehouse.json`.';
    const { engine, terminal, eventsLog } = await drive(root, task, [
      [{ type: 'tool_use', id: 'write-exporter', name: 'write_file', input: { path: 'export_warehouse.py', content: EXPORTER } },
        { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'run-exporter', name: 'run_command', input: { command: EXPORTER_COMMAND } },
        { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', text: 'The exporter ran and created warehouse.csv.' },
        { type: 'done', finishReason: 'stop' }],
    ], { amendment });

    assert.deepEqual(engine.getFrozenForegroundAmendments(), [amendment]);
    assert.equal(readFileSync(join(root, 'warehouse.csv'), 'utf8'), EXPECTED_CSV);
    assert.equal(readFileSync(join(root, 'warehouse.json'), 'utf8'), INPUT);
    assert.equal(eventsLog.filter(event => event.kind === 'tool_completed' && event.foreground_effect).length, 1);
    assert.ok(terminal?.type === 'done', JSON.stringify(terminal));
    assert.equal(terminal.outcome, 'UNVERIFIED_PATCH', terminal.answer);
  });

  test('preserves a human replacement during the critic and withholds delivery of the stale output', async () => {
    const root = fixture();
    const humanOutput = 'warehouse,sku,quantity,notes\nManual,A,1,Operator correction\n';
    const { terminal, eventsLog } = await drive(root, WAREHOUSE_PROMPT, [
      [{ type: 'tool_use', id: 'write-exporter', name: 'write_file', input: { path: 'export_warehouse.py', content: EXPORTER } },
        { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'run-exporter', name: 'run_command', input: { command: EXPORTER_COMMAND } },
        { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', text: 'The exporter ran and created warehouse.csv.' },
        { type: 'done', finishReason: 'stop' }],
    ], { afterCritic: () => writeFileSync(join(root, 'warehouse.csv'), humanOutput) });

    assert.equal(readFileSync(join(root, 'warehouse.csv'), 'utf8'), humanOutput);
    assert.equal(readFileSync(join(root, 'warehouse.json'), 'utf8'), INPUT);
    assert.equal(eventsLog.filter(event => event.kind === 'tool_started' && event.tool_name === 'run_command').length, 1);
    assert.ok(terminal?.type === 'done', JSON.stringify(terminal));
    assert.equal(terminal.outcome, 'BLOCKED_POLICY', terminal.answer);
    assert.match(terminal.answer, /no longer matches the settled process receipt/);
  });

  test('a different script is still denied before dispatch', async () => {
    const root = fixture();
    const { engine } = await drive(root, WAREHOUSE_PROMPT, [
      [{ type: 'tool_use', id: 'w1', name: 'write_file', input: { path: 'different.py', content: EXPORTER } },
        { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'r1', name: 'run_command',
          input: { command: `${PYTHON_COMMAND} different.py warehouse.json warehouse.csv` } },
        { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', text: 'Stopped after the denial.' },
        { type: 'done', finishReason: 'stop' }],
    ]);

    assert.equal(readFileSync(join(root, 'warehouse.json'), 'utf8'), INPUT);
    assert.equal(existsSync(join(root, 'warehouse.csv')), false,
      'a different script never produces the required output');
    const row = toolLog(engine).find((entry) => entry.target === `${PYTHON_COMMAND} different.py warehouse.json warehouse.csv`);
    assert.ok(row, JSON.stringify(toolLog(engine)));
    assert.notEqual(row.processExecuted, true, 'no process started');
    assert.equal(row.preDispatchNoEffect, true);
    assert.equal(row.error, 'blocked', JSON.stringify(row));
  });

  test('foreground output falls back only to an available Linux system Python',
    async (context) => {
      const resolverOptions = { cwd: process.cwd(), env: process.env }
      if (process.platform !== 'linux') {
        assert.equal(resolveLinuxSystemPython3({
          ...resolverOptions,
          isFile: () => assert.fail('System Python lookup must not run outside Linux'),
        }), null)
        return
      }
      if (!existsSync('/usr/bin/python3')) {
        assert.equal(resolveLinuxSystemPython3(resolverOptions), null)
        return
      }

      const root = fixture()
      writeFileSync(join(root, 'python3'), [
        '#!/bin/sh',
        'case "$1" in export_warehouse.py|*/export_warehouse.py) printf launched > shadow-ran;; esac',
        'exit 53',
        '',
      ].join('\n'), { mode: 0o755 })
      const previousPath = process.env['PATH']
      process.env['PATH'] = `${root}:${previousPath ?? ''}`
      context.after(() => {
        if (previousPath === undefined) delete process.env['PATH']
        else process.env['PATH'] = previousPath
      })
      const { engine, eventsLog } = await drive(root, WAREHOUSE_PROMPT, [
        [{ type: 'tool_use', id: 'w1', name: 'write_file', input: { path: 'export_warehouse.py', content: EXPORTER } },
          { type: 'done', finishReason: 'tool_calls' }],
        [{ type: 'tool_use', id: 'r1', name: 'run_command', input: { command: EXPORTER_COMMAND } },
          { type: 'done', finishReason: 'tool_calls' }],
      ])

      const invocation = toolLog(engine).find(row => row.target === EXPORTER_COMMAND)
      assert.equal(invocation?.processExecuted, true, JSON.stringify(invocation))
      assert.equal(invocation.exit_code, 0)
      assert.equal(existsSync(join(root, 'shadow-ran')), false)
      assert.equal(readFileSync(join(root, 'warehouse.json'), 'utf8'), INPUT)
      assert.equal(readFileSync(join(root, 'warehouse.csv'), 'utf8'), EXPECTED_CSV)
      assert.ok(eventsLog.some(event => event.kind === 'tool_completed' && event.foreground_effect))
    })

  test('a read-only directive still denies the requested execution', async () => {
    const root = fixture();
    const task = 'Inspect warehouse.json and explain its contents. Do not edit files or run commands.';
    const { engine } = await drive(root, task, [
      [{ type: 'tool_use', id: 'w1', name: 'write_file', input: { path: 'export_warehouse.py', content: EXPORTER } },
        { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'r1', name: 'run_command', input: { command: EXPORTER_COMMAND } },
        { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', text: 'The request was read-only.' },
        { type: 'done', finishReason: 'stop' }],
    ]);

    assert.equal(readFileSync(join(root, 'warehouse.json'), 'utf8'), INPUT);
    const row = toolLog(engine).find((entry) => entry.target === EXPORTER_COMMAND);
    assert.ok(row, JSON.stringify(toolLog(engine)));
    assert.notEqual(row.processExecuted, true);
    assert.equal(existsSync(join(root, 'warehouse.csv')), false);
    assert.equal(existsSync(join(root, 'export_warehouse.py')), false, 'read-only task never wrote the script');
  });
});
