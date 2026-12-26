import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { OBSERVATION_OUTPUT_CAP_CHARS } from './backgroundShell.js';
import { ChatEngineActionExecutor } from './chatEngineActionExecutor.js';
import { startBackgroundShell } from './backgroundShell.js';
import { MAX_RUN_OUTPUT_BYTES } from './codingLoop/runOutputArtifacts.js';
import { registerRunOutput, readRunOutput } from './codingLoop/runOutputArtifacts.js';
import { normalizeReadCacheKey } from './readThrashPolicy.js';
import { shellArg, writeNodeFixture, artifactEnrollmentCount, parseCompiledObservation, allowance, makeHost, dispatch, setupContracts, type HostControls } from './testinfra/codingOutputContracts.js';

describe('Chat coding output contracts (artifacts)', { concurrency: false }, () => {
  const { cleanup } = setupContracts()

  test('await_command via Chat executor drops stale logs, callbacks, and spill enrollment', async () => {
    const storage = mkdtempSync(join(tmpdir(), 'babel-await-stale-chat-'));
    cleanup.push(storage);
    const projectRoot = join(storage, 'project');
    const runDir = join(storage, 'run');
    mkdirSync(projectRoot);
    mkdirSync(runDir);
    const script = writeNodeFixture(
      storage,
      'stale-spill-await.mjs',
      `console.log(Array.from({ length: 3000 }, (_, i) => 'spill-row ' + i).join('\\n'));\n` +
        `await new Promise(resolve => setTimeout(resolve, 400));`,
    );
    const job = startBackgroundShell({
      command: `node ${shellArg(script)}`,
      cwd: projectRoot,
      timeoutMs: 10_000,
      ownerId: 'stale-chat-fixture',
    });
    const controls: HostControls = { ownerGeneration: 1, taskAllowance: allowance('owner-1', 'task-1') };
    const enrollmentBefore = artifactEnrollmentCount(runDir);
    const { host, close } = makeHost(storage, projectRoot, runDir, controls);
    try {
    const originalPersist = host.persistToolStartedAtExecutorDispatch.bind(host);
    host.persistToolStartedAtExecutorDispatch = (...args) => {
      originalPersist(...args);
      controls.ownerGeneration = 2;
    };
    const executor = new ChatEngineActionExecutor(host);
    const { observation, callbacks } = await dispatch(
      executor,
      projectRoot,
      runDir,
      { type: 'await_command', task_id: job.id, timeout_seconds: 30 },
      1,
      'await-stale',
    );
    assert.match(observation, /stale await_command/);
    assert.equal(host.toolCallLog.length, 0, 'toolCallLog: superseded await must not append rows');
    assert.equal(callbacks.completes.length, 0, 'onToolComplete: superseded await must not fire');
    assert.equal(
      artifactEnrollmentCount(runDir),
      enrollmentBefore,
      'tool-output-artifacts: stale await must not enroll spill output',
    );
    await job.done;
    } finally { close(); }
  });

  test('spill-sized await_command enrolls artifact when submission stays current', async () => {
    const storage = mkdtempSync(join(tmpdir(), 'babel-await-spill-control-'));
    cleanup.push(storage);
    const projectRoot = join(storage, 'project');
    const runDir = join(storage, 'run');
    mkdirSync(projectRoot);
    mkdirSync(runDir);
    const script = writeNodeFixture(
      storage,
      'spill-complete.mjs',
      `console.log(Array.from({ length: 3000 }, (_, i) => 'spill-row ' + i).join('\\n'));`,
    );
    const controls: HostControls = { ownerGeneration: 1, taskAllowance: allowance('owner-1', 'task-1') };
    const { host, close } = makeHost(storage, projectRoot, runDir, controls);
    try {
    const executor = new ChatEngineActionExecutor(host);
    const bg = await dispatch(
      executor,
      projectRoot,
      runDir,
      { type: 'run_command', command: `node ${shellArg(script)}`, background: true },
      1,
      'spill-bg',
    );
    const taskId = bg.observation.match(/task_id="(bg-\d+)"/)?.[1];
    assert.ok(taskId);
    const before = artifactEnrollmentCount(runDir);
    const settled = await dispatch(
      executor,
      projectRoot,
      runDir,
      { type: 'await_command', task_id: taskId, timeout_seconds: process.platform === 'win32' ? 75 : 30 },
      1,
      'spill-await',
    );
    assert.ok(settled.observation.includes('artifact_id:'));
    assert.ok(artifactEnrollmentCount(runDir) > before);
    } finally { close(); }
  });

  test('repeated await_command: timed_out preserves null exit status, completion settles truthfully', async () => {
    const storage = mkdtempSync(join(tmpdir(), 'babel-await-repeat-'));
    cleanup.push(storage);
    const projectRoot = join(storage, 'project');
    const runDir = join(storage, 'run');
    mkdirSync(projectRoot);
    mkdirSync(runDir);
    const script = writeNodeFixture(
      storage,
      'slow-complete.mjs',
      `await new Promise(resolve => setTimeout(resolve, 2500)); console.log('finished');`,
    );
    const controls: HostControls = { ownerGeneration: 1, taskAllowance: allowance('owner-1', 'task-1') };
    const { host, close } = makeHost(storage, projectRoot, runDir, controls);
    try {
    host.engineRunId = 'repeat-await-owner';
    const executor = new ChatEngineActionExecutor(host);
    const bg = await dispatch(
      executor,
      projectRoot,
      runDir,
      {
        type: 'run_command',
        command: `node ${shellArg(script)}`,
        background: true,
      },
      1,
      'bg-start',
    );
    const taskId = bg.observation.match(/task_id="(bg-\d+)"/)?.[1];
    assert.ok(taskId, bg.observation);
    const first = await dispatch(
      executor,
      projectRoot,
      runDir,
      { type: 'await_command', task_id: taskId, timeout_seconds: 1 },
      1,
      'await-running',
    );
    const firstParsed = parseCompiledObservation(first.observation);
    assert.equal(firstParsed.topExit, 'null', 'authoritative top-level exit must be null while running');
    assert.match(firstParsed.summary ?? '', /timed_out \(still running/);
    assert.doesNotMatch(first.observation, /^### await_command[^\n]*\nexit_code: -1/m);
    assert.match(first.observation, /timed_out: true/);
    assert.match(first.observation, /\nexit_code: null\n/);
    assert.equal(first.callbacks.completes.length, 1);
    assert.equal(
      first.callbacks.completes[0]?.exitCode,
      1,
      'onToolComplete uses exit code 1 when timed_out (UI/log operational semantics)',
    );
    const logAfterFirst = host.toolCallLog.find((entry) => entry.tool === 'await_command');
    assert.equal(logAfterFirst?.exit_code, 1, 'toolCallLog exit_code uses 1 when process exit is unknown');
    assert.match(logAfterFirst?.detail ?? '', /timed_out \(still running\)/);
    const second = await dispatch(
      executor,
      projectRoot,
      runDir,
      { type: 'await_command', task_id: taskId, timeout_seconds: process.platform === 'win32' ? 75 : 30 },
      1,
      'await-complete',
    );
    const secondParsed = parseCompiledObservation(second.observation);
    assert.equal(secondParsed.topExit, '0');
    assert.match(secondParsed.summary ?? '', /^ok /);
    assert.match(second.observation, /timed_out: false/);
    assert.match(second.observation, /finished/);
    assert.equal(second.callbacks.completes[0]?.exitCode, 0);
    } finally { close(); }
  });

  test('failed command with >32k stderr enrolls artifact; read_artifact recovers without rerunning', async () => {
    const storage = mkdtempSync(join(tmpdir(), 'babel-huge-error-'));
    cleanup.push(storage);
    const projectRoot = join(storage, 'project');
    const runDir = join(storage, 'run');
    mkdirSync(projectRoot);
    mkdirSync(runDir);
    const sentinel = 'HUGE_ERROR_SENTINEL_4c2a';
    const script = writeNodeFixture(
      storage,
      'huge-stderr.mjs',
      `const pad = ${JSON.stringify('x'.repeat(OBSERVATION_OUTPUT_CAP_CHARS))};\n` +
        `console.error(pad + ${JSON.stringify(sentinel)} + ${JSON.stringify('y'.repeat(4000))});\nprocess.exit(9);`,
    );
    const controls: HostControls = { ownerGeneration: 1, taskAllowance: allowance('owner-1', 'task-1') };
    const { host, close } = makeHost(storage, projectRoot, runDir, controls);
    try {
    const executor = new ChatEngineActionExecutor(host);
    const ran = await dispatch(
      executor,
      projectRoot,
      runDir,
      { type: 'run_command', command: `node ${shellArg(script)}` },
      1,
      'huge-error-cmd',
    );
    assert.equal(
      ran.observation.includes(sentinel),
      false,
      'bounded preview must not expose the middle diagnostic',
    );
    const artifactId = ran.observation.match(/artifact_id:\s*([a-f0-9-]{36})/)?.[1];
    assert.ok(artifactId, ran.observation);
    const read = await dispatch(
      executor,
      projectRoot,
      runDir,
      { type: 'read_artifact', artifact_id: artifactId, query: sentinel },
      1,
      'huge-error-read',
    );
    assert.match(read.observation, new RegExp(sentinel));
    assert.match(read.observation, /sha256:/);
    } finally { close(); }
  });

  test('cross-owner read_artifact is denied after accepted-task replacement', async () => {
    const storage = mkdtempSync(join(tmpdir(), 'babel-artifact-owner-'));
    cleanup.push(storage);
    const projectRoot = join(storage, 'project');
    const runDir = join(storage, 'run');
    mkdirSync(projectRoot);
    mkdirSync(runDir);
    const controls: HostControls = { ownerGeneration: 1, taskAllowance: allowance('owner-a', 'task-a') };
    const { host, close } = makeHost(storage, projectRoot, runDir, controls);
    try {
    const executor = new ChatEngineActionExecutor(host);
    const rowScript = writeNodeFixture(
      storage,
      'secret-row.mjs',
      `console.log(Array.from({ length: 3000 }, (_, i) => i === 1500 ? 'secret-row' : 'row ' + i).join('\\n'));`,
    );
    const enroll = await dispatch(
      executor,
      projectRoot,
      runDir,
      { type: 'run_command', command: `node ${shellArg(rowScript)}` },
      1,
      'owner-a-cmd',
    );
    const artifactId = enroll.observation.match(/artifact_id:\s*([a-f0-9-]{36})/)?.[1];
    assert.ok(artifactId);
    controls.taskAllowance = allowance('owner-b', 'task-b');
    const denied = await dispatch(
      executor,
      projectRoot,
      runDir,
      { type: 'read_artifact', artifact_id: artifactId!, query: 'secret-row' },
      1,
      'owner-b-read',
    );
    assert.match(denied.observation, /ARTIFACT_DENIED|denied/i);
    } finally { close(); }
  });

  test('workspace file read observations respect platform path identity', async () => {
    const storage = mkdtempSync(join(tmpdir(), 'babel-case-read-'));
    cleanup.push(storage);
    const projectRoot = join(storage, 'workspace', 'project');
    const runDir = join(storage, 'run');
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(runDir);
    writeFileSync(join(projectRoot, 'Foo.ts'), 'export const value = 1;');
    writeFileSync(join(projectRoot, 'foo.ts'), 'export const value = 1;');
    const controls: HostControls = { ownerGeneration: 1, taskAllowance: allowance('owner', 'task') };
    const { host, close } = makeHost(storage, projectRoot, runDir, controls);
    host.readCacheKey = (path: string) => normalizeReadCacheKey(path, projectRoot);
    try {
      const executor = new ChatEngineActionExecutor(host);
      const caseAliases = process.platform === 'win32';
      assert.equal(host.readCacheKey('Foo.ts') === host.readCacheKey('foo.ts'), caseAliases);
      for (const path of ['Foo.ts', 'foo.ts']) {
        const result = await dispatch(executor, projectRoot, runDir, { type: 'read_file', path }, 1, path);
        if (caseAliases && path === 'foo.ts') {
          assert.match(result.observation, /Skipping re-injection/, 'Windows case aliases reuse unchanged content');
        } else {
          assert.match(result.observation, /export const value = 1/);
          assert.doesNotMatch(result.observation, /Skipping re-injection|READ_LIMIT/);
        }
      }
      const repeated = await dispatch(executor, projectRoot, runDir, { type: 'read_file', path: 'foo.ts' }, 1, 'repeat');
      assert.match(repeated.observation, /Skipping re-injection/, 'same-path unchanged bytes still deduplicate');
    } finally { close(); }
  });

  test('file reads expose a bounded, current end of file without claiming coverage of the gap', async () => {
    const storage = mkdtempSync(join(tmpdir(), 'babel-read-ends-'))
    cleanup.push(storage)
    const projectRoot = join(storage, 'project')
    const runDir = join(storage, 'run')
    mkdirSync(projectRoot)
    mkdirSync(runDir)
    const controls: HostControls = { ownerGeneration: 1, taskAllowance: allowance('owner', 'task') }
    const { host, close } = makeHost(storage, projectRoot, runDir, controls)
    try {
      const executor = new ChatEngineActionExecutor(host)
      const path = 'run.log'
      for (const marker of ['problem-alpha', 'problem-beta']) {
        const text = 'warning-first\n' + 'ordinary progress\n'.repeat(4000) +
          'hidden-middle\n' + 'ordinary progress\n'.repeat(4000) + marker + '\n'
        writeFileSync(join(projectRoot, path), text)
        const read = await dispatch(executor, projectRoot, runDir, { type: 'read_file', path }, 1, marker)
        assert.match(read.observation, /1:warning-first/)
        assert.ok(read.observation.includes(`8003:${marker}`))
        assert.doesNotMatch(read.observation, /hidden-middle|complete file/)
        assert.match(read.observation, /read_range/)
        assert.deepEqual(host.toolCallLog.at(-1)?.readCoverage, {
          startLine: 1, endLine: 200, totalLines: 8003,
          byteTruncated: true, completeFile: false, reachesEnd: true, tailStartLine: 7980,
        })
      }
      const range = await dispatch(executor, projectRoot, runDir, {
        type: 'read_range', file_path: path, start_line: 4002, end_line: 4002,
      }, 1, 'middle')
      assert.match(range.observation, /4002:hidden-middle/)
      assert.doesNotMatch(range.observation, /problem-(alpha|beta)/)
      assert.equal(host.toolCallLog.at(-1)?.readCoverage?.reachesEnd, false)
    } finally { close() }
  })

  test('the cache tracks the read snapshot and a skipped read cannot replace inspection evidence', async () => {
    const storage = mkdtempSync(join(tmpdir(), 'babel-read-snapshot-'))
    cleanup.push(storage)
    const projectRoot = join(storage, 'project')
    const runDir = join(storage, 'run')
    mkdirSync(projectRoot)
    mkdirSync(runDir)
    const { host, close } = makeHost(storage, projectRoot, runDir,
      { ownerGeneration: 1, taskAllowance: allowance('owner', 'task') })
    try {
      const executor = new ChatEngineActionExecutor(host)
      const path = 'summary.txt'
      const read = (id: string) => dispatch(executor, projectRoot, runDir, { type: 'read_file', path }, 1, id)
      writeFileSync(join(projectRoot, path), 'initial')
      const hash = host.hashFilePath
      host.hashFilePath = async target => {
        const before = await hash(target)
        writeFileSync(join(projectRoot, path), 'replacement')
        return before
      }
      assert.match((await read('first')).observation, /replacement/)
      host.hashFilePath = hash
      assert.equal(host.toolCallLog.at(-1)?.read_revision_hash, await hash(path))
      assert.match((await read('second')).observation, /Skipping re-injection/)
      assert.equal(host.toolCallLog.at(-1)?.read_revision_hash, undefined)
      assert.equal(host.toolCallLog.at(-1)?.readCoverage, undefined)
      writeFileSync(join(projectRoot, path), 'initial')
      assert.match((await read('third')).observation, /initial/)
      assert.equal(host.toolCallLog.at(-1)?.read_revision_hash, await hash(path))
    } finally { close() }
  })

  test('read_file uses production Chat wrapper: byte cap and full-read accounting on repeat (no readCache claim)', async () => {
    const storage = mkdtempSync(join(tmpdir(), 'babel-read-wrapper-'));
    cleanup.push(storage);
    const projectRoot = join(storage, 'project');
    const runDir = join(storage, 'run');
    mkdirSync(projectRoot);
    mkdirSync(runDir);
    writeFileSync(
      join(projectRoot, 'long-lines.txt'),
      `${'A'.repeat(60_000)}\n${'B'.repeat(60_000)}\n`,
      'utf8',
    );
    const controls: HostControls = { ownerGeneration: 1, taskAllowance: allowance('owner-1', 'task-1') };
    const { host, close } = makeHost(storage, projectRoot, runDir, controls);
    try {
    const executor = new ChatEngineActionExecutor(host);
    const first = await dispatch(
      executor,
      projectRoot,
      runDir,
      { type: 'read_file', path: 'long-lines.txt' },
      1,
      'read-1',
    );
    assert.match(first.observation, /source byte-capped/);
    assert.equal(first.observation.includes('complete file'), false);
    assert.equal(host.fullReadCounts.size, 0);
    const second = await dispatch(
      executor,
      projectRoot,
      runDir,
      { type: 'read_file', path: 'long-lines.txt' },
      1,
      'read-2',
    );
    assert.match(second.observation, /source byte-capped/);
    assert.equal(host.fullReadCounts.size, 0, 'incomplete reads never consume full-read allowance');
    assert.equal(
      second.observation.includes('complete file'),
      false,
      'repeated reads stay explicitly incomplete',
    );
    } finally { close(); }
  });

  test('missing task allowance surfaces explicit artifact loss instead of silent spill', async () => {
    const storage = mkdtempSync(join(tmpdir(), 'babel-no-artifact-access-'));
    cleanup.push(storage);
    const projectRoot = join(storage, 'project');
    const runDir = join(storage, 'run');
    mkdirSync(projectRoot);
    mkdirSync(runDir);
    const script = writeNodeFixture(
      storage,
      'spill.mjs',
      `console.log(${JSON.stringify('y'.repeat(5000))});`,
    );
    const { host, close } = makeHost(storage, projectRoot, runDir, { ownerGeneration: 1, taskAllowance: null });
    try {
    const executor = new ChatEngineActionExecutor(host);
    const result = await dispatch(
      executor,
      projectRoot,
      runDir,
      { type: 'run_command', command: `node ${shellArg(script)}` },
      1,
      'no-access',
    );
    assert.match(result.observation, /raw_output_unavailable: artifact registration failed/);
    assert.equal(result.observation.match(/artifact_id:\s*[a-f0-9-]{36}/g)?.length ?? 0, 0);
    } finally { close(); }
  });

  test('retention cap reports explicit resource-bound loss (registerRunOutput contract)', () => {
    const storage = mkdtempSync(join(tmpdir(), 'babel-retention-cap-'));
    cleanup.push(storage);
    const runDir = join(storage, 'run');
    mkdirSync(runDir);
    const owner = { sessionId: 's', taskOwnerId: 'o', acceptedTaskId: 't' };
    assert.throws(
      () =>
        registerRunOutput({
          runDir,
          owner,
          content: 'x'.repeat(MAX_RUN_OUTPUT_BYTES + 1),
          tool: 'run_command',
          callId: 'oversize',
        }),
      /ARTIFACT_RESOURCE_BOUND_EXCEEDED/,
    );
    const artifact = registerRunOutput({
      runDir,
      owner,
      content: 'immutable-body',
      tool: 'run_command',
      callId: 'immutable',
    });
    writeFileSync(join(runDir, 'tool-output-artifacts', `${artifact.id}.log`), 'mutated', 'utf8');
    assert.throws(
      () => readRunOutput({ runDir, owner, artifactId: artifact.id }),
      /ARTIFACT_CONTENT_IDENTITY_CHANGED/,
    );
  });

  test('second engine session cannot read the first engine enrolled artifact (cross-session)', async () => {
    const storage = mkdtempSync(join(tmpdir(), 'babel-cross-session-'));
    cleanup.push(storage);
    const projectRoot = join(storage, 'project');
    const runDir = join(storage, 'run');
    mkdirSync(projectRoot);
    mkdirSync(runDir);
    const controls: HostControls = { ownerGeneration: 1, taskAllowance: allowance('shared-owner', 'task-1') };
    const { host, close } = makeHost(storage, projectRoot, runDir, controls);
    try {
    const executor = new ChatEngineActionExecutor(host);
    const rowsScript = writeNodeFixture(
      storage,
      'many-rows.mjs',
      `console.log(Array.from({ length: 3000 }, (_, i) => 'row ' + i).join('\\n'));`,
    );
    const spill = await dispatch(
      executor,
      projectRoot,
      runDir,
      { type: 'run_command', command: `node ${shellArg(rowsScript)}` },
      1,
      'session-a',
    );
    const artifactId = spill.observation.match(/artifact_id:\s*([a-f0-9-]{36})/)?.[1];
    assert.ok(artifactId);
    host.engineRunId = 'other-session-id';
    const denied = await dispatch(
      executor,
      projectRoot,
      runDir,
      { type: 'read_artifact', artifact_id: artifactId!, query: 'row' },
      1,
      'session-b',
    );
    assert.match(denied.observation, /ARTIFACT_DENIED|denied/i);
    } finally { close(); }
  });
});
