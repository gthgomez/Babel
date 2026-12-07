/**
 * C1: pre-completion critic early paths must always leave a skip receipt
 * so harness rollups never report criticVerdict=null after a complete.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';

import {
  buildCriticSkipReceipt,
  buildGateRejectionMessage,
  buildPostWriteRepairMessage,
  checkCostWallBudgets,
  computeCriticRepairCostCap,
  computePostWriteRepairWallMs,
  currentTurnHasMutation,
  executeCriticWithTimeout,
  hasAnyWrites,
  hasSubAgentWrites,
  mutationTargetsFromLog,
  POST_WRITE_REPAIR_WALL_MAX_MS,
  POST_WRITE_REPAIR_WALL_MIN_MS,
  resolveOrCreateCriticProRunner,
  resolveOrCreateCriticRunner,
  runAsymmetricDiffCritic,
  shouldEnterRepairBudget,
  type AsymmetricCriticState,
  type CriticRunner,
} from './chatEngineCriticBudget.js';
import { OpenRouterApiRunner } from '../runners/openRouterApi.js';
import {DeepSeekApiRunner} from '../runners/deepSeekApi.js';
import {DeepInfraApiRunner} from '../runners/deepInfraApi.js';
import {OllamaApiRunner} from '../runners/ollamaApi.js';
import type { RunnerCallbacks } from '../runners/base.js';
import { initMinimalGitProject } from '../testUtils/chatAdmissionFixture.js'

const EXACT_GLM_MODEL = 'z-ai/glm-5.3-flash';
const GLM_BACKEND_KEY = 'glm-5.3-flash';

test('both critic transports honor explicit providers despite ambient remote credentials', () => {
  const names=['OPENROUTER_API_KEY','DEEPSEEK_API_KEY','DEEPINFRA_API_KEY'];
  const prior=Object.fromEntries(names.map(name=>[name,process.env[name]]));
  process.env['OPENROUTER_API_KEY']='synthetic';process.env['DEEPSEEK_API_KEY']='sk-synthetic';process.env['DEEPINFRA_API_KEY']='synthetic';
  const noFallback=():CriticRunner=>{throw new Error('Cross-provider fallback is forbidden');};
  try {
    for(const factory of [resolveOrCreateCriticRunner,resolveOrCreateCriticProRunner]){
      const direct=factory('deepseek-v4-flash',null,noFallback,'deepseek').runner;
      assert.ok(direct instanceof DeepSeekApiRunner);
      const local=factory('qwen3:latest',null,noFallback,'ollama').runner;
      assert.ok(local instanceof OllamaApiRunner);
      const cloud=factory('Qwen/Qwen3-32B',null,noFallback,'deepinfra').runner;
      assert.ok(cloud instanceof DeepInfraApiRunner);
      assert.ok(!(cloud instanceof OpenRouterApiRunner));
    }
  } finally {for(const name of names)restoreEnv(name,prior[name]);}
});

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function baseState(
  overrides: Partial<AsymmetricCriticState> = {},
): AsymmetricCriticState {
  const stubRunner = {} as CriticRunner;
  return {
    toolCallLog: [],
    conversation: [],
    projectRoot: process.cwd(),
    task: 'fix a bug',
    lastVerifierReceipt: null,
    lastCriticReceipt: null,
    criticStrikes: 0,
    criticRunner: null,
    criticProRunner: null,
    cancelled: false,
    abortController: new AbortController(),
    turnTimeoutMs: 5_000,
    resolveDeliberationRunner: () => stubRunner,
    trackRunnerUsage: () => {},
    ...overrides,
  };
}

describe('mixed-branch localization', () => {
  const task = 'Fix logging.py so caplog.clear() keeps caplog.get_records() linked and hard clear still calls reset().'
  const starter = [
    'class Handler:',
    '    def reset(self):',
    '        self.records = []',
    '',
    '',
    'class Capture:',
    '    def clear(self, hard=False):',
    '        if hard is True:',
    '            self.handler.reset()',
    '            return None',
    '        return self.handler.reset()',
    '',
    '    def get_records(self):',
    '        return self.handler.records',
    '',
  ].join('\n')

  for (const [form, softClear] of [
    ['return', 'return self.handler.clear()'],
    ['alias', 'clear_records = self.handler.clear\n        return clear_records()'],
  ] as const) {
    test(`${form} routing reaches the default and strict reviewers`, async (t) => {
      const root = mkdtempSync(join(tmpdir(), 'babel-mixed-clear-'))
      const flags = ['BABEL_DIFF_CRITIC', 'BABEL_DIFF_CRITIC_SWE_TIER']
      const previous = flags.map(flag => process.env[flag])
      t.after(() => {
        flags.forEach((flag, index) => restoreEnv(flag, previous[index]))
        rmSync(root, { recursive: true, force: true })
      })
      process.env['BABEL_DIFF_CRITIC'] = '1'
      initMinimalGitProject(root)
      const path = 'logging.py'
      writeFileSync(join(root, path), starter)
      execFileSync('git', ['add', path], { cwd: root })
      execFileSync('git', ['commit', '-qm', 'mixed clear starter'], { cwd: root })
      writeFileSync(join(root, path), starter.replace(
        '        self.records = []\n',
        '        self.records = []\n\n    def clear(self):\n        self.records.clear()\n',
      ).replace('if hard is True:', 'if hard:').replace('return self.handler.reset()', softClear))

      const initialState = () => baseState({
        projectRoot: root,
        task,
        toolCallLog: [{ tool: 'write_file', target: path, effect_status: 'confirmed_change', mutation_paths: [path] }],
      })

      for (const strict of [false, true]) {
        await t.test(`reaches the ${strict ? 'strict' : 'default'} terminal reviewer`, async () => {
          process.env['BABEL_DIFF_CRITIC_SWE_TIER'] = strict ? '1' : '0'
          const prompts: string[] = []
          const runner = { executeRaw: async (prompt: string) => {
            prompts.push(prompt)
            return JSON.stringify({ verdict: 'pass', confidence: 0.99, reasons: ['Soft clear keeps the list and the hard branch resets it.'] })
          } } as unknown as CriticRunner
          const state = {
            ...initialState(),
            primaryModel: 'fixture/model',
            pinSelectedModel: true,
            lastVerifierReceipt: { command: 'fixture', exit_code: 0, summary: 'soft and hard branches passed' },
            resolveDeliberationRunner: () => runner,
          }
          assert.equal(await runAsymmetricDiffCritic(state, 'Both clear modes work.', 'execute', { terminal: true }), 'allow')
          assert.equal(prompts.length, strict ? 2 : 1)
          assert.ok(prompts.every(prompt => prompt.includes('Changed files: logging.py') &&
            prompt.includes('self.handler.reset()') && prompt.includes('self.handler.clear')))
          assert.equal(state.criticStrikes, 0)
          assert.equal(state.lastCriticReceipt?.tier, strict ? 'pro' : 'flash')
        })
      }
    })
  }
})

describe('test-looking path review', () => {
  for (const [path, method] of [
    ['tests/support/cache.py', 'get'],
    ['tests/support/cache.py', 'lookup'],
    ['support/test_cache.py', 'get'],
    ['src/cache_test.py', 'lookup'],
  ] as const) {
    test(`${path} Cache.${method}() reaches independent review`, async (t) => {
      const root = mkdtempSync(join(tmpdir(), 'babel-critic-test-looking-path-'))
      const flags = ['BABEL_DIFF_CRITIC', 'BABEL_DIFF_CRITIC_SWE_TIER']
      const previous = flags.map(flag => process.env[flag])
      t.after(() => {
        flags.forEach((flag, index) => restoreEnv(flag, previous[index]))
        rmSync(root, { recursive: true, force: true })
      })
      process.env['BABEL_DIFF_CRITIC'] = '1'
      process.env['BABEL_DIFF_CRITIC_SWE_TIER'] = '0'
      initMinimalGitProject(root)
      const file = join(root, path)
      mkdirSync(dirname(file), { recursive: true })
      const broken = `class Cache:\n    def ${method}(self, key):\n        return None\n`
      writeFileSync(file, broken)
      execFileSync('git', ['add', path], { cwd: root })
      execFileSync('git', ['commit', '-qm', 'implementation starter'], { cwd: root })
      writeFileSync(file, broken.replace('return None', 'return self.values.get(key)'))
      const initialState = () => baseState({
        projectRoot: root,
        task: `Fix Cache.${method}() in ${path} to return stored values.`,
        toolCallLog: [{ tool: 'write_file', target: path, effect_status: 'confirmed_change', mutation_paths: [path] }],
      })
      await t.test('lets independent review assess the implementation', async () => {
        const prompts: string[] = []
        const runner = { executeRaw: async (prompt: string) => {
          prompts.push(prompt)
          return JSON.stringify({ verdict: 'pass', confidence: 0.99, reasons: ['The changed file implements cache lookup.'] })
        } } as unknown as CriticRunner
        const state = {
          ...initialState(),
          primaryModel: 'fixture/model', pinSelectedModel: true,
          resolveDeliberationRunner: () => runner,
        }
        assert.equal(await runAsymmetricDiffCritic(state, 'Fixed cache lookup.', 'execute', { terminal: true }), 'allow')
        assert.equal(prompts.length, 1)
        assert.ok(prompts[0]?.includes(`Changed files: ${path}`))
        assert.ok(prompts[0]?.includes(`Test-like names (review hint only): ${path}`))
        assert.ok(prompts[0]?.includes('return self.values.get(key)'))
        assert.equal(state.criticStrikes, 0)
      })
    })
  }
})

test('critic forwards provider lifecycle callbacks to its isolated runner', async () => {
  let observed = false;
  const runner = {
    executeRaw: async (
      _prompt: string,
      callbacks?: RunnerCallbacks,
    ): Promise<string> => {
      callbacks?.onInvocationPhase?.({
        inference_id: 'critic-inference',
        provider: 'openrouter',
        model: 'z-ai/glm-5.3-flash',
        phase: 'response_normalized',
      });
      return '{"verdict":"pass","confidence":0.9,"reasons":["ok"]}';
    },
  } as unknown as CriticRunner;

  await executeCriticWithTimeout(
    runner,
    'review this patch',
    undefined,
    {
      cancelled: false,
      abortController: new AbortController(),
      timeoutMs: 5_000,
    },
    {
      onInvocationPhase: () => {
        observed = true;
      },
    },
  );
  assert.equal(observed, true);
});

test('exact GLM critic phases ignore mixed-model overrides and stay on OpenRouter', () => {
  const previousFlash = process.env['BABEL_DIFF_CRITIC_MODEL'];
  const previousPro = process.env['BABEL_DIFF_CRITIC_PRO_MODEL'];
  const previousRouterKey = process.env['OPENROUTER_API_KEY'];
  process.env['BABEL_DIFF_CRITIC_MODEL'] = 'deepseek-v4-flash';
  process.env['BABEL_DIFF_CRITIC_PRO_MODEL'] = 'deepseek-v4-pro';
  process.env['OPENROUTER_API_KEY'] = 'test-openrouter-key';
  try {
    const noFallback = (): CriticRunner => {
      throw new Error('fallback must not be reached for exact GLM');
    };
    const flash = resolveOrCreateCriticRunner(EXACT_GLM_MODEL, null, noFallback, 'openrouter');
    const pro = resolveOrCreateCriticProRunner(EXACT_GLM_MODEL, null, noFallback, 'openrouter');
    assert.ok(flash.runner instanceof OpenRouterApiRunner);
    assert.ok(pro.runner instanceof OpenRouterApiRunner);
  } finally {
    if (previousFlash === undefined) delete process.env['BABEL_DIFF_CRITIC_MODEL'];
    else process.env['BABEL_DIFF_CRITIC_MODEL'] = previousFlash;
    if (previousPro === undefined) delete process.env['BABEL_DIFF_CRITIC_PRO_MODEL'];
    else process.env['BABEL_DIFF_CRITIC_PRO_MODEL'] = previousPro;
    if (previousRouterKey === undefined) delete process.env['OPENROUTER_API_KEY'];
    else process.env['OPENROUTER_API_KEY'] = previousRouterKey;
  }
});

test('GLM backend key is normalized to the exact OpenRouter critic route', () => {
  const previousRouterKey = process.env['OPENROUTER_API_KEY'];
  process.env['OPENROUTER_API_KEY'] = 'test-openrouter-key';
  const noFallback = (): CriticRunner => {
    throw new Error('fallback must not be reached for exact GLM');
  };
  try {
    const flash = resolveOrCreateCriticRunner(GLM_BACKEND_KEY, null, noFallback);
    const pro = resolveOrCreateCriticProRunner(GLM_BACKEND_KEY, null, noFallback);
    assert.ok(flash.runner instanceof OpenRouterApiRunner);
    assert.ok(pro.runner instanceof OpenRouterApiRunner);
  } finally {
    if (previousRouterKey === undefined) delete process.env['OPENROUTER_API_KEY'];
    else process.env['OPENROUTER_API_KEY'] = previousRouterKey;
  }
});

describe('buildCriticSkipReceipt', () => {
  test('emits skip verdict with reason codes', () => {
    const r = buildCriticSkipReceipt('no_writes', 'no mutations');
    assert.equal(r.verdict, 'skip');
    assert.equal(r.skippedReason, 'no_writes');
    assert.equal(r.confidence, 0);
    assert.deepEqual(r.reasons, ['no mutations']);
  });
});

describe('computeCriticRepairCostCap', () => {
  test('caps remaining spend to a repair window under session max', () => {
    // Spent $2.00 of $3.00 → remaining $1.00 → window min(0.75, max(0.25, 0.35)) = 0.35
    const r = computeCriticRepairCostCap({ spentUsd: 2.0, sessionMaxCostUsd: 3.0 });
    assert.ok(r.repairWindowUsd > 0);
    assert.ok(r.repairWindowUsd <= 0.75);
    assert.equal(r.capUsd, 2.0 + r.repairWindowUsd);
    assert.ok(r.capUsd <= 3.0);
  });

  test('never exceeds session max when little remaining', () => {
    const r = computeCriticRepairCostCap({ spentUsd: 2.9, sessionMaxCostUsd: 3.0 });
    assert.ok(r.capUsd <= 3.0 + 1e-9);
    assert.ok(r.repairWindowUsd <= 0.1 + 1e-9);
  });

  test('zero remaining leaves cap at session max', () => {
    const r = computeCriticRepairCostCap({ spentUsd: 3.0, sessionMaxCostUsd: 3.0 });
    assert.equal(r.repairWindowUsd, 0);
    assert.equal(r.capUsd, 3.0);
  });
});

describe('computePostWriteRepairWallMs', () => {
  test('unlimited wall does not acquire the finite 180-second repair cap', () => {
    assert.deepEqual(computePostWriteRepairWallMs({ elapsedMs: 10_000, sessionMaxWallMs: Infinity }),
      { capMs: Infinity, repairWindowMs: Infinity });
    const message = buildPostWriteRepairMessage({ repairWindowSec: Infinity, remainingWallSec: Infinity });
    assert.match(message, /no task wall deadline/i);
    assert.doesNotMatch(message, /Infinity|hard wall/i);
  });

  test('caps remaining wall to repair window under session max', () => {
    // elapsed 300s of 600s → remaining 300s → window clamp to [90s, 180s] of 40% = 120s
    const r = computePostWriteRepairWallMs({
      elapsedMs: 300_000,
      sessionMaxWallMs: 600_000,
    });
    assert.ok(r.repairWindowMs >= POST_WRITE_REPAIR_WALL_MIN_MS);
    assert.ok(r.repairWindowMs <= POST_WRITE_REPAIR_WALL_MAX_MS);
    assert.equal(r.capMs, 300_000 + r.repairWindowMs);
    assert.ok(r.capMs <= 600_000);
  });

  test('uses all remaining when under min window', () => {
    const r = computePostWriteRepairWallMs({
      elapsedMs: 550_000,
      sessionMaxWallMs: 600_000,
    });
    assert.equal(r.repairWindowMs, 50_000);
    assert.equal(r.capMs, 600_000);
  });

  test('zero remaining leaves cap at session max', () => {
    const r = computePostWriteRepairWallMs({
      elapsedMs: 600_000,
      sessionMaxWallMs: 600_000,
    });
    assert.equal(r.repairWindowMs, 0);
    assert.equal(r.capMs, 600_000);
  });

  test('buildPostWriteRepairMessage mentions mutate + verify without lockout', () => {
    const msg = buildPostWriteRepairMessage({
      repairWindowSec: 120,
      remainingWallSec: 300,
    });
    assert.match(msg, /post-write repair window/i);
    assert.match(msg, /mutate \+ verify/i);
    assert.match(msg, /Investigation tools/);
  });
});

describe('runAsymmetricDiffCritic early paths (C1)', () => {
  test('preauthorizes both the initial critic and its escalation before invoking a runner', async t => {
    const root = mkdtempSync(join(tmpdir(), 'babel-critic-budget-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const flags = ['BABEL_DIFF_CRITIC', 'BABEL_DIFF_CRITIC_SWE_TIER'];
    const previous = flags.map(flag => process.env[flag]);
    t.after(() => flags.forEach((flag, index) => restoreEnv(flag, previous[index])));
    flags.forEach(flag => { process.env[flag] = '1'; });

    for (const admittedCalls of [0, 1]) {
      let dispatches = 0;
      let admissions = 0;
      const runner = { executeRaw: async () => {
        dispatches++;
        return JSON.stringify({ verdict: 'pass', confidence: 0.95, reasons: ['fixture'] });
      } } as unknown as CriticRunner;
      const state = baseState({
        projectRoot: root,
        task: 'Update the text.',
        toolCallLog: [{ tool: 'str_replace', target: 'text.txt', effect_status: 'confirmed_change' }],
        primaryModel: 'fixture/model',
        pinSelectedModel: true,
        lastVerifierReceipt: { command: 'fixture', exit_code: 0, summary: 'passed' },
        resolveDeliberationRunner: () => runner,
        assertDispatchAllowed: candidate => {
          assert.equal(candidate, runner);
          if (++admissions > admittedCalls) throw new Error('Registered task cap denied the critic dispatch');
        },
      });
      await runAsymmetricDiffCritic(state, 'Done.', 'execute');
      assert.equal(dispatches, admittedCalls);
      assert.ok(admissions > admittedCalls);
    }
  });
  test('confirmed mutation paths count as writes', () => {
    assert.equal(
      hasAnyWrites([
        {
          tool: 'run_command',
          target: 'generator',
          mutation_paths: ['src/generated.ts'],
          effect_status: 'confirmed_change',
        },
      ]),
      true,
    );
    assert.equal(
      hasAnyWrites([
        {
          tool: 'run_command',
          target: 'generator',
          mutation_paths: [],
          effect_status: 'confirmed_change',
        },
      ]),
      true,
    );
    assert.equal(
      hasAnyWrites([
        { tool: 'run_command', target: 'generator', mutation_paths: ['src/generated.ts'] },
      ]),
      false,
    );
  });

  test('mutation target projection retains every confirmed executor path', () => {
    assert.deepEqual(
      mutationTargetsFromLog([
        {
          tool: 'run_command',
          target: 'generator',
          mutation_paths: ['src/a.ts', 'src/b.ts'],
          effect_status: 'confirmed_change',
        },
      ]),
      ['src/a.ts', 'src/b.ts'],
    );
  });

  test('non-execute intent sets skip receipt non_execute', async () => {
    const state = baseState();
    const decision = await runAsymmetricDiffCritic(state, 'done', 'explain');
    assert.equal(decision, 'allow');
    assert.ok(state.lastCriticReceipt);
    assert.equal(state.lastCriticReceipt!.verdict, 'skip');
    assert.equal(state.lastCriticReceipt!.skippedReason, 'non_execute');
  });

  test('disabled critic sets skip receipt disabled', async () => {
    const prev = process.env['BABEL_DIFF_CRITIC'];
    const headless = process.env['BABEL_HEADLESS'];
    const ci = process.env['CI'];
    try {
      process.env['BABEL_DIFF_CRITIC'] = '0';
      process.env['BABEL_HEADLESS'] = '1';
      const state = baseState({
        toolCallLog: [{ tool: 'str_replace', target: 'a.py' }],
      });
      const decision = await runAsymmetricDiffCritic(state, 'done', 'execute');
      assert.equal(decision, 'allow');
      assert.equal(state.lastCriticReceipt?.verdict, 'skip');
      assert.equal(state.lastCriticReceipt?.skippedReason, 'disabled');
    } finally {
      restoreEnv('BABEL_DIFF_CRITIC', prev);
      restoreEnv('BABEL_HEADLESS', headless);
      restoreEnv('CI', ci);
    }
  });

  test('no writes sets skip receipt no_writes', async () => {
    const prev = process.env['BABEL_DIFF_CRITIC'];
    try {
      process.env['BABEL_DIFF_CRITIC'] = '1';
      const state = baseState({
        toolCallLog: [
          { tool: 'read_file', target: 'a.py' },
          { tool: 'run_command', target: 'del junk.py' },
        ],
      });
      const decision = await runAsymmetricDiffCritic(state, 'done', 'execute');
      assert.equal(decision, 'allow');
      assert.equal(state.lastCriticReceipt?.verdict, 'skip');
      assert.equal(state.lastCriticReceipt?.skippedReason, 'no_writes');
    } finally {
      restoreEnv('BABEL_DIFF_CRITIC', prev);
    }
  });
});

describe('sub-agent mutation truthfulness (Astra Probe P11)', () => {
  test('isolated and legacy unknown child effects never become parent mutation evidence', () => {
    for (const effect_scope of [undefined, 'isolated_child', 'unknown'] as const) {
      const log = [{ tool: 'sub_agent', target: 'child', detail: '4 steps, 2 changed',
        effect_status: 'confirmed_change' as const, ...(effect_scope ? { effect_scope } : {}) }];
      assert.equal(hasSubAgentWrites(log), false);
      assert.equal(hasAnyWrites(log), false);
      assert.equal(currentTurnHasMutation(log, 0), false);
      assert.match(buildGateRejectionMessage(log), /0 file writes, 0 sub-agent mutations/);
    }
  });
  test('0 changed is never counted as a successful mutation or progress', () => {
    const noOpLog = [
      { tool: 'sub_agent', target: 'sub1', detail: '3 steps, 0 changed' },
    ];
    assert.equal(hasSubAgentWrites(noOpLog), false);
    assert.equal(currentTurnHasMutation(noOpLog, 0), false);

    const msg = buildGateRejectionMessage(noOpLog);
    assert.match(msg, /0 file writes, 0 sub-agent mutations/);
    assert.match(msg, /Inspect the relevant code/);
  });

  test('positive changed counts are recognized as mutations', () => {
    const mutLog = [
      {
        tool: 'sub_agent',
        target: 'sub1',
        detail: '5 steps, 2 changed, attribution=child_success',
        effect_scope: 'parent_candidate' as const,
        effect_status: 'confirmed_change' as const,
        mutation_paths: ['src/fix.ts'],
      },
    ];
    assert.equal(hasSubAgentWrites(mutLog), true);
    assert.equal(currentTurnHasMutation(mutLog, 0), true);

    const msg = buildGateRejectionMessage(mutLog);
    assert.match(msg, /0 file writes, 1 sub-agent mutations/);
    assert.match(msg, /Run the verifier/);
  });
});

describe('long-running autonomy cost cap truth (Astra Probe P08)', () => {
  test('does not shrink cost cap under explicitCostCeiling flag', () => {
    const r = computeCriticRepairCostCap({
      spentUsd: 1.0,
      sessionMaxCostUsd: 10.0,
      explicitCostCeiling: true,
    });
    assert.equal(r.capUsd, 10.0);
    assert.equal(r.repairWindowUsd, 9.0);
  });

  test('does not shrink cost cap under longTaskProfile flag', () => {
    const r = computeCriticRepairCostCap({
      spentUsd: 1.0,
      sessionMaxCostUsd: 2.0,
      longTaskProfile: true,
    });
    assert.equal(r.capUsd, 2.0);
    assert.equal(r.repairWindowUsd, 1.0);
  });

  test('$10 without flags still applies the finite 75c repair window', () => {
    const r = computeCriticRepairCostCap({
      spentUsd: 1.0,
      sessionMaxCostUsd: 10.0,
    });
    assert.equal(r.capUsd, 1.75);
    assert.equal(r.repairWindowUsd, 0.75);
  });

  test('shrinks cost cap when repeated critic rejects / thrashing occurs', () => {
    const r = computeCriticRepairCostCap({
      spentUsd: 1.0,
      sessionMaxCostUsd: 10.0,
      criticStrikes: 2,
      explicitCostCeiling: true,
    });
    assert.ok(r.repairWindowUsd <= 0.75);
    assert.equal(r.capUsd, 1.0 + r.repairWindowUsd);
  });

  test('checkCostWallBudgets attributes limiter to repair window vs declared budget', () => {
    const normalCost = checkCostWallBudgets({
      totalCostUsd: 2.5,
      maxCostUsd: 2.0,
      sessionStartTime: Date.now(),
      maxWallMs: 600_000,
      declaredCostUsd: 2.0,
    });
    assert.equal(normalCost.ok, false);
    assert.equal(normalCost.limiter, 'cost');

    const repairCost = checkCostWallBudgets({
      totalCostUsd: 1.8,
      maxCostUsd: 1.75,
      sessionStartTime: Date.now(),
      maxWallMs: 600_000,
      declaredCostUsd: 10.0,
      criticRepairCostCapUsd: 1.75,
    });
    assert.equal(repairCost.ok, false);
    assert.equal(repairCost.limiter, 'cost_repair');
    assert.match(repairCost.reason!, /\[cost_repair\]/);

    const repairWall = checkCostWallBudgets({
      totalCostUsd: 0.5,
      maxCostUsd: 10.0,
      sessionStartTime: Date.now() - 200_000,
      maxWallMs: 180_000,
      declaredWallMs: 3_600_000,
      postWriteRepairWallCapMs: 180_000,
    });
    assert.equal(repairWall.ok, false);
    assert.equal(repairWall.limiter, 'wall_repair');
    assert.match(repairWall.reason!, /\[wall_repair\]/);
  });
});

describe('finding 1: entering the post-write repair window requires evidence', () => {
  const base = {
    hasMutation: true,
    currentVerifierFailed: false,
    criticRejected: false,
    intervention: 'none' as const,
  };

  test('a successful write alone does not enter repair', () => {
    assert.equal(shouldEnterRepairBudget({ ...base }), false);
  });

  test('no mutation never enters repair even with a failure signal', () => {
    assert.equal(
      shouldEnterRepairBudget({ ...base, hasMutation: false, currentVerifierFailed: true }),
      false,
    );
    assert.equal(
      shouldEnterRepairBudget({
        ...base,
        hasMutation: false,
        intervention: 'terminal_blocked',
      }),
      false,
    );
  });

  test('a current failed verifier enters repair', () => {
    assert.equal(
      shouldEnterRepairBudget({ ...base, currentVerifierFailed: true }),
      true,
    );
  });

  test('a real critic rejection enters repair', () => {
    assert.equal(shouldEnterRepairBudget({ ...base, criticRejected: true }), true);
  });

  test('only last_chance_repair/terminal_blocked interventions enter repair', () => {
    for (const intervention of ['nudge', 'restricted_tools'] as const) {
      assert.equal(
        shouldEnterRepairBudget({ ...base, intervention }),
        false,
        `${intervention} must not enter the bounded repair window`,
      );
    }
    for (const intervention of ['last_chance_repair', 'terminal_blocked'] as const) {
      assert.equal(shouldEnterRepairBudget({ ...base, intervention }), true);
    }
  });
});
