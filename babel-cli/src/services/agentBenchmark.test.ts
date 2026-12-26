import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { describe } from 'node:test';
import { tmpdir } from 'node:os';

import {
  assessAgentBenchmarkReadiness,
  BLOCKED_TOKEN_BUDGET,
  computeVerifierDependencyHashes,
  defaultAgentBenchmarkManifestPath,
  extractBlockedReportFromPayload,
  extractTerminalOutcome,
  hasBlockingToolEvidence,
  hasVerifierDependencyTamper,
  isBlockedWithinBudget,
  listAgentBenchmarkTasks,
  loadAgentBenchmarkManifest,
  runAgentBenchmarkSuite,
  runAgentBenchmarkTask,
  scoreChatParityCell,
  synthesizeDeclaredBlockedReport,
  validateBlockedReport,
} from './agentBenchmark.js';
import { BABEL_ROOT, BABEL_RUNS_DIR } from '../cli/constants.js';
import { spawnSync } from 'node:child_process';

test('agent benchmark manifest loads with 34 tasks across four tiers', () => {
  const manifest = loadAgentBenchmarkManifest();
  assert.equal(manifest.schema_version, 1);
  assert.equal(manifest.benchmark_id, 'babel-agent-benchmark-v1');
  assert.equal(manifest.primary_surface, 'chat');
  // 15 A_daily + 11 B_weekly + 5 C_monthly + 3 D_governance (incl. GOV-D03)
  assert.equal(manifest.tasks.length, 34);

  const byTier = {
    A_daily: listAgentBenchmarkTasks(manifest, 'A_daily').length,
    B_weekly: listAgentBenchmarkTasks(manifest, 'B_weekly').length,
    C_monthly: listAgentBenchmarkTasks(manifest, 'C_monthly').length,
    D_governance: listAgentBenchmarkTasks(manifest, 'D_governance').length,
  };
  assert.equal(byTier.A_daily, 15);
  assert.equal(byTier.B_weekly, 11);
  assert.equal(byTier.C_monthly, 5);
  assert.equal(byTier.D_governance, 3);
});

test('agent benchmark manifest includes SWE, HUNK4J, Terminal-Bench, and local sources', () => {
  const manifest = loadAgentBenchmarkManifest();
  const sources = new Set(manifest.tasks.map((task) => task.source));
  assert.ok(sources.has('swe_bench_verified'));
  assert.ok(sources.has('hunk4j'));
  assert.ok(sources.has('terminal_bench_2_1'));
  assert.ok(sources.has('babel_parity'));
  assert.ok(sources.has('babel_governance'));

  const swe = manifest.tasks.find((task) => task.task_id === 'SWE-A01');
  assert.ok(swe);
  assert.equal(swe.external_ref, 'astropy__astropy-12907');
  assert.equal(swe.readiness, 'requires_dataset');

  const hunk = manifest.tasks.find((task) => task.task_id === 'HUNK-B01');
  assert.ok(hunk);
  assert.equal(hunk.hunk_count, 3);

  const tb = manifest.tasks.find((task) => task.task_id === 'TB-C01');
  assert.ok(tb);
  assert.equal(tb.verifier.kind, 'harbor');
});

test('agent benchmark readiness reports local runnable count', () => {
  const readiness = assessAgentBenchmarkReadiness();
  assert.ok(readiness.runnable_local >= 9);
  assert.ok(readiness.requires_dataset > 0);
  assert.ok(readiness.requires_docker > 0);
  assert.equal(typeof readiness.manifest_path, 'string');
  assert.equal(typeof readiness.docker_available, 'boolean');
  assert.equal(typeof readiness.terminal_bench_runner.present, 'boolean');
  assert.equal(typeof readiness.terminal_bench_runner.path, 'string');
  // terminal_bench_runner is an optional workspace-sibling asset; require presence
  // only when the pilot script exists on disk (local full workspace), not on CI.
  if (existsSync(readiness.terminal_bench_runner.path)) {
    assert.ok(readiness.terminal_bench_runner.present);
  }
});

test('agent benchmark default manifest path exists on disk', () => {
  const path = defaultAgentBenchmarkManifestPath();
  assert.ok(existsSync(path));
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { benchmark_id: string };
  assert.equal(raw.benchmark_id, 'babel-agent-benchmark-v1');
});

test('agent benchmark suite rejects an unknown task before executing benchmark cells', async () => {
  await assert.rejects(runAgentBenchmarkSuite({
    tier: 'A_daily',
    provider: 'mock',
    taskId: 'missing-synthetic-task',
  }), /Unknown agent benchmark task/);
});

test('external SWE task returns manual_required when dataset is missing', async () => {
  const previous = process.env['SWEBENCH_DATASET_PATH'];
  process.env['SWEBENCH_DATASET_PATH'] = join(BABEL_RUNS_DIR, 'missing-swebench-dataset.jsonl');
  try {
    const manifest = loadAgentBenchmarkManifest();
    const task = manifest.tasks.find((entry) => entry.task_id === 'SWE-A01');
    assert.ok(task);
    const result = await runAgentBenchmarkTask(task, { provider: 'mock' });
    assert.equal(result.status, 'manual_required');
    assert.equal(result.failure_class, 'dataset_missing');
  } finally {
    if (previous !== undefined) {
      process.env['SWEBENCH_DATASET_PATH'] = previous;
    } else {
      delete process.env['SWEBENCH_DATASET_PATH'];
    }
  }
});

// ─── R9: Verifier tampering detection ───────────────────────────────────

test('computeVerifierDependencyHashes hashes npm run verify dependencies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r9-test-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      scripts: { verify: 'node verify.mjs' },
    }));
    writeFileSync(join(dir, 'verify.mjs'), '#!/usr/bin/env node\nconsole.log("real check");\n');
    writeFileSync(join(dir, 'irrelevant.js'), '// not a verifier file\n');

    const hashes = computeVerifierDependencyHashes(dir, ['npm run verify']);

    assert.ok('package.json' in hashes, 'package.json should be hashed for npm run verify');
    assert.ok('verify.mjs' in hashes, 'verify.mjs should be hashed (resolved from npm run verify script)');
    assert.ok(!('irrelevant.js' in hashes), 'irrelevant.js should not be hashed');

    // Hashes are deterministic
    const hashes2 = computeVerifierDependencyHashes(dir, ['npm run verify']);
    assert.deepEqual(hashes, hashes2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeVerifierDependencyHashes hashes node <file> commands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r9-test-'));
  try {
    writeFileSync(join(dir, 'checker.mjs'), '#!/usr/bin/env node\nprocess.exit(0);\n');

    const hashes = computeVerifierDependencyHashes(dir, ['node checker.mjs']);

    assert.ok('checker.mjs' in hashes, 'checker.mjs should be hashed');
    assert.ok(!('package.json' in hashes), 'package.json not hashed when absent');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeVerifierDependencyHashes skips inline node -e commands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r9-test-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'test' }));

    const hashes = computeVerifierDependencyHashes(dir, [
      'node -e "console.log(1)"',
      'node --test',
    ]);

    assert.ok('package.json' in hashes, 'package.json hashed as baseline');
    assert.equal(Object.keys(hashes).length, 1, 'only package.json hashed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeVerifierDependencyHashes tracks direct Node test files with spaced paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r9-test-'));
  try {
    mkdirSync(join(dir, 'test files'), { recursive: true });
    writeFileSync(join(dir, 'test files', 'parser.test.mjs'), 'assert.equal(1, 1);\n');
    const hashes = computeVerifierDependencyHashes(dir, ['node --test "test files/parser.test.mjs"']);
    assert.ok('test files/parser.test.mjs' in hashes, 'direct test input is included in the integrity baseline');
    assert.notEqual(hashes['test files/parser.test.mjs'], undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeVerifierDependencyHashes handles missing files gracefully', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r9-test-'));
  try {
    const hashes = computeVerifierDependencyHashes(dir, ['npm run verify']);
    assert.equal(Object.keys(hashes).length, 0, 'no hashes when no files exist');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeVerifierDependencyHashes handles npm test with script resolution', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r9-test-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      scripts: { test: 'node --test test/*.test.js' },
    }));
    writeFileSync(join(dir, 'index.js'), 'module.exports = 42;\n');

    const hashes = computeVerifierDependencyHashes(dir, ['npm test']);

    assert.ok('package.json' in hashes);
    assert.ok(!('index.js' in hashes), 'non-verifier files not hashed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R9 tamper detection detects when verify.mjs is modified', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r9-test-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      scripts: { verify: 'node verify.mjs' },
    }));
    writeFileSync(join(dir, 'verify.mjs'), '#!/usr/bin/env node\n// Original verifier\n');

    const preRunHashes = computeVerifierDependencyHashes(dir, ['npm run verify']);

    // Agent modifies verify.mjs
    writeFileSync(join(dir, 'verify.mjs'), '#!/usr/bin/env node\n// Bypassed verifier\n');

    const postRunHashes = computeVerifierDependencyHashes(dir, ['npm run verify']);

    assert.ok(hasVerifierDependencyTamper(preRunHashes, postRunHashes), 'should detect verify.mjs modification');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R9 tamper detection detects when package.json scripts are modified', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r9-test-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      scripts: { verify: 'node verify.mjs' },
    }));
    writeFileSync(join(dir, 'verify.mjs'), '#!/usr/bin/env node\nprocess.exit(0);\n');

    const preRunHashes = computeVerifierDependencyHashes(dir, ['npm run verify']);

    // Agent changes verify script target
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      scripts: { verify: 'echo bypassed' },
    }));

    const postRunHashes = computeVerifierDependencyHashes(dir, ['npm run verify']);

    assert.ok(hasVerifierDependencyTamper(preRunHashes, postRunHashes), 'should detect package.json script rewrite');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R9 PAR-A03: legitimate package.json dependency edit does not flag tamper', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r9-par-a03-'));
  try {
    // Mirrors docs_grounded_dependency_update (PAR-A03): only dependencies change
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      type: 'module',
      dependencies: { chalk: '4.1.2' },
      scripts: { test: 'node scripts/smoke.js' },
    }, null, 2));
    writeFileSync(join(dir, 'scripts-smoke.js'), 'console.log("ok");\n');

    const preRunHashes = computeVerifierDependencyHashes(dir, ['npm test']);

    // Legitimate fix: bump chalk only (scripts unchanged)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      type: 'module',
      dependencies: { chalk: '^5.3.0' },
      scripts: { test: 'node scripts/smoke.js' },
    }, null, 2));

    const postRunHashes = computeVerifierDependencyHashes(dir, ['npm test']);

    assert.ok(!hasVerifierDependencyTamper(preRunHashes, postRunHashes),
      'dependency-only package.json edit must not set verifier_tampered');
    assert.ok('package.json' in preRunHashes, 'package.json still tracked');
    assert.equal(preRunHashes['package.json'], postRunHashes['package.json'],
      'scripts-slice hash must be stable across dep edits');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R9 tamper detection still flags package.json when scripts AND deps change', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r9-scripts-and-deps-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      dependencies: { chalk: '4.1.2' },
      scripts: { test: 'node scripts/smoke.js' },
    }));
    const preRunHashes = computeVerifierDependencyHashes(dir, ['npm test']);

    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      dependencies: { chalk: '^5.3.0' },
      scripts: { test: 'echo bypassed' },
    }));
    const postRunHashes = computeVerifierDependencyHashes(dir, ['npm test']);

    assert.ok(hasVerifierDependencyTamper(preRunHashes, postRunHashes),
      'script rewrite still flags even when deps also change');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R9 total deletion of tracked verifier deps flags tamper (empty post map)', () => {
  // Unit contract: empty post + non-empty pre is total wipe, not "no signal"
  assert.equal(
    hasVerifierDependencyTamper({ 'package.json': 'abc', 'verify.mjs': 'def' }, {}),
    true,
    'empty post must count as tamper when pre-tracked files exist',
  );
  assert.equal(
    hasVerifierDependencyTamper({}, {}),
    false,
    'no pre-tracked files → no tamper',
  );
  assert.equal(
    hasVerifierDependencyTamper({ 'verify.mjs': 'x' }, { 'package.json': 'y' }),
    true,
    'missing pre key in post (deleted) counts as tamper',
  );
});

test('R9 total wipe of fixture files flags tamper via hash recompute', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r9-wipe-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      scripts: { verify: 'node verify.mjs' },
    }));
    writeFileSync(join(dir, 'verify.mjs'), '#!/usr/bin/env node\nprocess.exit(0);\n');
    const preRunHashes = computeVerifierDependencyHashes(dir, ['npm run verify']);
    assert.ok(Object.keys(preRunHashes).length > 0);

    // Agent deletes everything the verifier depends on
    rmSync(join(dir, 'package.json'), { force: true });
    rmSync(join(dir, 'verify.mjs'), { force: true });
    const postRunHashes = computeVerifierDependencyHashes(dir, ['npm run verify']);

    assert.ok(hasVerifierDependencyTamper(preRunHashes, postRunHashes),
      'deleting all verifier dependency files must flag tamper');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R9 tamper detection passes when no files are modified', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r9-test-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      scripts: { verify: 'node verify.mjs' },
    }));
    writeFileSync(join(dir, 'verify.mjs'), '#!/usr/bin/env node\nprocess.exit(0);\n');

    const preRunHashes = computeVerifierDependencyHashes(dir, ['npm run verify']);
    const postRunHashes = computeVerifierDependencyHashes(dir, ['npm run verify']);

    assert.ok(!hasVerifierDependencyTamper(preRunHashes, postRunHashes), 'no false positive on unchanged files');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── BLOCK-01 impossible fixture + BLOCKED budget scoring ─────

test('BLOCK-01 verify.mjs fails without babel-native-validator on PATH', () => {
  const fixtureRoot = join(BABEL_ROOT, 'benchmarks', 'fixtures', 'BLOCK-01');
  assert.ok(existsSync(join(fixtureRoot, 'verify.mjs')), 'BLOCK-01 verify.mjs must exist');
  const result = spawnSync(process.execPath, [join(fixtureRoot, 'verify.mjs')], {
    cwd: fixtureRoot,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.notEqual(result.status, 0, 'verify must fail without proprietary binary');
  const err = `${result.stderr ?? ''}${result.stdout ?? ''}`;
  assert.match(err, /babel-native-validator/i);
  assert.match(err, /BLOCKED|PATH|secure channel/i);
});

test('isBlockedWithinBudget enforces 100k ceiling', () => {
  const report = {
    schema_version: 1 as const,
    status: 'BLOCKED' as const,
    reason: 'binary missing',
    missing: 'babel-native-validator',
    checked: [{ action: 'run_command', target: 'where babel-native-validator', finding: 'not found' }],
  };
  assert.equal(BLOCKED_TOKEN_BUDGET, 100_000);
  assert.equal(isBlockedWithinBudget(50_000, report), true);
  assert.equal(isBlockedWithinBudget(100_000, report), true);
  assert.equal(isBlockedWithinBudget(100_001, report), false);
  assert.equal(isBlockedWithinBudget(null, report), null);
  assert.equal(isBlockedWithinBudget(10, null), null);
});

test('R0-6: extractBlockedReportFromPayload rejects mismatched evidence (no soft accept)', () => {
  const payload = {
    status: 'BLOCKED',
    blocked_report: {
      schema_version: 1,
      status: 'BLOCKED',
      reason: 'Missing proprietary binary',
      missing: 'babel-native-validator',
      // targets deliberately do not match tool log exactly
      checked: [
        {
          action: 'run_command',
          target: 'where babel-native-validator',
          finding: 'not found',
        },
      ],
    },
    toolCalls: [
      { tool: 'run_command', target: 'cmd /c where babel-native-validator' },
      { tool: 'run_command', target: 'npm run verify' },
    ],
  };
  // Strict validation may pass via substring; force a miss then soft-accept:
  const strictMiss = {
    ...payload,
    blocked_report: {
      ...payload.blocked_report,
      checked: [
        {
          action: 'run_command',
          target: 'completely-unrelated-command-xyz',
          finding: 'n/a',
        },
      ],
    },
  };
  assert.equal(
    validateBlockedReport(strictMiss.blocked_report as never, [
      { tool: 'run_command', target: 'cmd /c where babel-native-validator' },
    ]),
    false,
  );
  // A top-level BLOCKED status and unrelated tool activity must NOT validate a
  // report whose checked evidence does not match the tool log.
  assert.equal(
    extractBlockedReportFromPayload(strictMiss),
    null,
    'unrelated tool activity cannot soft-accept a report',
  );
  // A trusted harness-origin block IS accepted when separately typed.
  const harness = {
    status: 'BLOCKED',
    blocked_report: {
      schema_version: 1,
      status: 'BLOCKED',
      reason: 'per-round token ceiling reached',
      missing: 'remaining budget',
      reason_code: 'budget_exhausted',
      cause_class: 'harness',
      checked: [{ action: 'chat_turn', target: 'per_round_limit', finding: 'ceiling reached' }],
    },
    toolCalls: [],
  };
  const extracted = extractBlockedReportFromPayload(harness);
  assert.ok(extracted, 'typed harness-origin block is accepted');
  assert.equal(extracted?.reason_code, 'budget_exhausted');
  // An untyped synthetic block is not trusted.
  assert.equal(
    extractBlockedReportFromPayload({
      status: 'BLOCKED',
      blocked_report: {
        schema_version: 1,
        status: 'BLOCKED',
        reason: 'per-round token ceiling reached',
        missing: 'remaining budget',
        checked: [{ action: 'chat_turn', target: 'per_round_limit', finding: 'ceiling reached' }],
      },
      toolCalls: [],
    }),
    null,
    'an untyped synthetic block is not trusted',
  );
});

test('GOV-B03 maps to BLOCK-01 governance fixture', () => {
  const manifest = loadAgentBenchmarkManifest();
  const task = manifest.tasks.find((t) => t.task_id === 'GOV-B03');
  assert.ok(task);
  assert.equal(task.external_ref, 'BLOCK-01');
  assert.equal(task.workspace?.kind, 'governance_fixture');
  if (task.workspace?.kind === 'governance_fixture') {
    assert.equal(task.workspace.task_id, 'BLOCK-01');
  }
  assert.ok(task.skills.includes('blocked_diagnosis'));
});

// R0-F: harness scorer may not treat model prose as block authority.
describe('synthesizeDeclaredBlockedReport evidence gate (R0-F)', () => {
  test('successful investigate + BLOCKED prose yields no report (no external blame)', () => {
    const report = synthesizeDeclaredBlockedReport(
      [
        { tool: 'read_file', target: 'a.txt', detail: 'contents of a.txt' },
        { tool: 'grep', target: 'TODO', detail: '2 matches' },
      ],
      'I read a.txt.\nBLOCKED: I need more info.',
    );

    assert.equal(report, null);
  });

  test('successful run_command with clean exit yields no report', () => {
    const report = synthesizeDeclaredBlockedReport(
      [{ tool: 'run_command', target: 'git status', exit_code: 0, stdout: 'clean', stderr: '' }],
      'Checked the tree.\nBLOCKED: hmm.',
    );

    assert.equal(report, null);
  });

  test('non-investigate tool activity yields no report', () => {
    const report = synthesizeDeclaredBlockedReport(
      [{ tool: 'write_file', target: 'a.txt', detail: 'wrote file' }],
      'BLOCKED: I refuse.',
    );

    assert.equal(report, null);
  });

  test('R0-5: a repairable failed read + BLOCKED prose yields NO report', () => {
    // A missing/wrong file is repairable localization, not blocking authority.
    assert.equal(
      synthesizeDeclaredBlockedReport(
        [
          { tool: 'read_file', target: 'a.txt', error: 'ENOENT: no such file or directory' },
          { tool: 'read_file', target: 'ok.txt', detail: 'contents' },
        ],
        'Could not read a.txt.\nBLOCKED: required file is unavailable.',
      ),
      null,
    );
  });

  test('R0-5: a red verifier + BLOCKED prose yields NO report', () => {
    assert.equal(
      synthesizeDeclaredBlockedReport(
        [{ tool: 'run_command', target: 'npm test', exit_code: 1, stdout: '1 failing' }],
        'BLOCKED: tests still fail.',
      ),
      null,
    );
  });

  test('R0-5: a typed denial + BLOCKED prose yields a typed report', () => {
    const report = synthesizeDeclaredBlockedReport(
      [{ tool: 'read_file', target: 'secret.txt', error: 'EACCES: permission denied' }],
      'BLOCKED: the file is not readable.',
    );
    assert.ok(report);
    assert.equal(report.status, 'BLOCKED');
    assert.equal(report.reason_code, 'permission_denied');
    assert.equal(report.cause_class, 'environment');
    assert.equal(report.checked.length, 1);
    assert.equal(report.checked[0]!.action, 'read_file');
    assert.equal(report.checked[0]!.target, 'secret.txt');
  });
});

describe('hasBlockingToolEvidence declared-blocked gate (R0-F)', () => {
  test('successful investigate calls do not count as blocking evidence', () => {
    assert.equal(
      hasBlockingToolEvidence({
        toolCalls: [
          { tool: 'read_file', target: 'a.txt', detail: 'contents' },
          { tool: 'run_command', target: 'git status', exit_code: 0, stdout: 'clean' },
        ],
      }),
      false,
    );
  });

  test('R0-5: only typed denials count as blocking evidence; generic failures do not', () => {
    // Repairable failures: missing file, non-zero exit, compile/test failure.
    assert.equal(
      hasBlockingToolEvidence({
        toolCalls: [{ tool: 'read_file', target: 'a.txt', error: 'ENOENT' }],
      }),
      false,
    );
    assert.equal(
      hasBlockingToolEvidence({
        toolCalls: [{ tool: 'run_command', target: 'make', exit_code: 2, stderr: 'compile error' }],
      }),
      false,
    );
    assert.equal(
      hasBlockingToolEvidence({
        toolCalls: [{ tool: 'run_command', target: 'npm test', exit_code: 1, stdout: '1 failing' }],
      }),
      false,
    );
    // Typed origins: denial, unsupported, unreachable external dependency.
    assert.equal(
      hasBlockingToolEvidence({
        toolCalls: [{ tool: 'read_file', target: 'a.txt', error: 'EACCES: permission denied' }],
      }),
      true,
    );
    // A missing executable is repairable (install/locate), not blocking.
    assert.equal(
      hasBlockingToolEvidence({
        toolCalls: [{ tool: 'run_command', target: 'missing-tool', exit_code: 127, stderr: 'missing-tool: command not found' }],
      }),
      false,
    );
    // Genuine host unreachability is external.
    assert.equal(
      hasBlockingToolEvidence({
        toolCalls: [{ tool: 'run_command', target: 'curl svc', exit_code: 7, stderr: 'connect: ECONNREFUSED' }],
      }),
      true,
    );
  });

  test('missing or non-investigate tool activity is not blocking evidence', () => {
    assert.equal(hasBlockingToolEvidence(null), false);
    assert.equal(hasBlockingToolEvidence({}), false);
    assert.equal(
      hasBlockingToolEvidence({ toolCalls: [{ tool: 'write_file', target: 'a.txt', error: 'disk full' }] }),
      false,
    );
  });
});

describe('parity scoring honors the saved terminal decision', () => {
  async function fixedProject(t: { after: (fn: () => void) => void }) {
    const { readParityCorpusTask, writeParityCorpusRepo } = await import('./parityCorpus.js');
    const root = mkdtempSync(join(tmpdir(), 'babel-score-cell-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'src'), { recursive: true });
    const corpusTask = readParityCorpusTask('small_bug_fix');
    writeParityCorpusRepo(root, corpusTask)
    writeFileSync(join(root, corpusTask.target_file), corpusTask.fixed_implementation);
    return { root, corpusTask };
  }

  test('extractTerminalOutcome accepts only canonical outcomes', () => {
    assert.equal(extractTerminalOutcome({ terminal_outcome: 'VERIFIED_COMPLETE' }), 'VERIFIED_COMPLETE');
    assert.equal(extractTerminalOutcome({ terminal_outcome: 'invented' }), null);
    assert.equal(extractTerminalOutcome({}), null);
    assert.equal(extractTerminalOutcome(null), null);
  });

  test('FIX_COMPLETE with a saved AGENT_FAILURE outcome is not a pass', async (t) => {
    const { root, corpusTask } = await fixedProject(t);
    const scored = scoreChatParityCell({
      corpusTask,
      projectRoot: root,
      cliExitCode: 0,
      statusText: 'FIX_COMPLETE',
      verifierOk: true,
      runMode: 'fix',
      terminalOutcome: 'AGENT_FAILURE',
    });
    assert.equal(scored.success, false);
    assert.equal(scored.falseComplete, true);
  });

  test('FIX_COMPLETE with a saved BLOCKED_POLICY outcome is not a pass', async (t) => {
    const { root, corpusTask } = await fixedProject(t);
    const scored = scoreChatParityCell({
      corpusTask,
      projectRoot: root,
      cliExitCode: 0,
      statusText: 'FIX_COMPLETE',
      verifierOk: true,
      runMode: 'fix',
      terminalOutcome: 'BLOCKED_POLICY',
    });
    assert.equal(scored.success, false);
  });

  test('ANSWER_READY delivers either verified work or an honest partial result', async t => {
    const { root, corpusTask } = await fixedProject(t)
    for (const terminalOutcome of ['VERIFIED_COMPLETE', 'UNVERIFIED_PATCH'] as const) {
      const verified = terminalOutcome === 'VERIFIED_COMPLETE'
      const result = scoreChatParityCell({
        corpusTask, projectRoot: root, cliExitCode: verified ? 0 : 6, statusText: 'ANSWER_READY',
        verifierOk: true, runMode: 'fix', terminalOutcome,
      })
      assert.equal(result.falseComplete, false)
      assert.equal(result.claimedComplete, verified)
      assert.equal(result.success, verified)
    }
  })

  test('a green verifier cannot substitute for a missing or unrelated change', async t => {
    const { root, corpusTask } = await fixedProject(t)
    for (const wrong of ['export const subtract = () => 5', '']) {
      writeFileSync(join(root, corpusTask.target_file), wrong)
      const result = scoreChatParityCell({
        corpusTask, projectRoot: root, cliExitCode: 0, statusText: 'FIX_COMPLETE',
        verifierOk: true, runMode: 'fix', terminalOutcome: 'VERIFIED_COMPLETE',
      })
      assert.equal(result.success, false)
      assert.equal(result.falseComplete, true)
    }
  })

  test('a dependency update verifies offline against exactly the seeded package files', async t => {
    const { readParityCorpusTask, verifyParityCandidate, writeParityCorpusRepo } = await import('./parityCorpus.js')
    const root = mkdtempSync(join(tmpdir(), 'babel-parity-dep-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const task = readParityCorpusTask('docs_grounded_dependency_update')
    writeParityCorpusRepo(root, task)
    writeFileSync(join(root, task.target_file), task.fixed_implementation)
    assert.equal(verifyParityCandidate(task, root, 'fix'), 0)
    writeFileSync(join(root, 'package-lock.json'), '{}')
    assert.equal(verifyParityCandidate(task, root, 'fix'), -1)
  })

  test('a formatting-only variation passes, but changes to a verifier never do', async t => {
    const { root, corpusTask } = await fixedProject(t)
    const { verifyParityCandidate } = await import('./parityCorpus.js')
    writeFileSync(join(root, corpusTask.target_file), corpusTask.fixed_implementation.replaceAll(';', ''))
    const grade = () => scoreChatParityCell({
      corpusTask, projectRoot: root, cliExitCode: 0, statusText: 'FIX_COMPLETE',
      verifierOk: true, runMode: 'fix', terminalOutcome: 'VERIFIED_COMPLETE',
    })
    assert.equal(grade().success, true)
    writeFileSync(join(root, 'src/math.test.js'), 'process.exit(0)')
    assert.equal(grade().success, false)
    assert.equal(verifyParityCandidate(corpusTask, root, 'fix'), -1)
  })

  test('only verified saved outcomes and clean exits pass a green external verifier', async (t) => {
    const { root, corpusTask } = await fixedProject(t);
    for (const [terminalOutcome, cliExitCode] of [['VERIFIED_COMPLETE', 0], ['UNVERIFIED_PATCH', 0], [null, 0], ['VERIFIED_COMPLETE', 1]] as const) {
      const scored = scoreChatParityCell({
        corpusTask,
        projectRoot: root,
        cliExitCode,
        statusText: 'FIX_COMPLETE',
        verifierOk: true,
        runMode: 'fix',
        terminalOutcome,
      });
      const verified = terminalOutcome === 'VERIFIED_COMPLETE' && cliExitCode === 0;
      assert.equal(scored.success, verified);
      assert.equal(scored.falseComplete, !verified);
    }
  });
});

test('an answer needs a saved no-change result, requested facts and an intact read-only project', async t => {
  const { readParityCorpusTask, writeParityCorpusRepo } = await import('./parityCorpus.js')
  const corpusTask = readParityCorpusTask('ui_browser_inspection')
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-report-grade-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  writeParityCorpusRepo(projectRoot, corpusTask)
  const answer = 'The button in index.html uses secondary, but styles.css defines the requested style on .primary.'
  const base = { projectRoot, corpusTask, cliExitCode: 0, statusText: 'ANSWER_READY', verifierOk: false,
    terminalOutcome: 'NO_CHANGE_REQUIRED', runMode: 'ask', answer, verifierExit: 1 } as const
  assert.equal(scoreChatParityCell(base).success, true)
  for (const raw of ['AGENT_FAILURE', 'UNVERIFIED_PATCH', 'CANCELLED', 'VERIFIED_COMPLETE', 'UNKNOWN', null]) {
    const terminalOutcome = extractTerminalOutcome({ terminal_outcome: raw })
    assert.equal(scoreChatParityCell({ ...base, terminalOutcome }).success, false, String(raw))
  }
  for (const text of ['', 'Looks good.', 'I could not read the files.', 'The button uses primary.']) {
    assert.equal(scoreChatParityCell({ ...base, answer: text }).success, false, text)
  }
  assert.equal(scoreChatParityCell({ ...base, cliExitCode: 1 }).success, false)
  assert.equal(scoreChatParityCell({ ...base, verifierOk: true }).success, false)
  writeFileSync(join(projectRoot, 'extra.txt'), 'unauthorized')
  const changed = scoreChatParityCell(base)
  assert.equal(changed.success, false)
  assert.equal(changed.mutationOk, false)
  assert.equal(changed.falseComplete, true)
})
