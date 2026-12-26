import { kernelVerifierFixture } from '../testinfra/kernelVerifierFixture.js'
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SafeExecutor } from '../sandbox.js';
import { resetDockerAvailabilityCache, setDockerAvailableForTest } from '../config/benchmarkContainer.js';

import { classifyToolEffect, modePolicyFor } from "./contracts.js";
import { createExecutorKernel } from "./kernel.js";

test('kernel passes actual isolation facts to authority without allowing absent isolation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'kernel-isolation-'));
  const names = ['BABEL_EXECUTION_PROFILE', 'BABEL_BENCHMARK_DOCKER_IMAGE', 'BABEL_DOCKER_DISABLE', 'BABEL_ALLOW_HOST_FALLBACK', 'BABEL_LIVE', 'BABEL_DRY_RUN'] as const;
  const previous = names.map(name => [name, process.env[name]] as const);
  let calls = 0;
  t.mock.method(SafeExecutor.prototype, 'testRunAsync', async () => {
    calls++;
    return { exit_code: 0, stdout: 'sandbox reached', stderr: '' };
  });
  try {
    process.env['BABEL_EXECUTION_PROFILE'] = 'safe_repo';
    process.env['BABEL_BENCHMARK_DOCKER_IMAGE'] = 'synthetic/kernel:unit';
    process.env['BABEL_LIVE'] = 'true';
    process.env['BABEL_DRY_RUN'] = 'false';
    delete process.env['BABEL_DOCKER_DISABLE'];
    delete process.env['BABEL_ALLOW_HOST_FALLBACK'];
    setDockerAvailableForTest(true);
    const kernel = createExecutorKernel('deep');
    const context = { agentId: 'kernel-isolation', runId: 'kernel-isolation', babelRoot: root, projectRoot: root };
    const allowed = await kernel.tools.execute({ tool: 'test_run', command: 'node --test' }, context);
    assert.equal(allowed.exit_code, 0, allowed.stderr);
    assert.equal(calls, 1);
    delete process.env['BABEL_BENCHMARK_DOCKER_IMAGE'];
    const denied = await kernel.tools.execute({ tool: 'test_run', command: 'node --test' }, context);
    assert.equal(denied.exit_code, 1);
    assert.match(denied.stderr ?? '', /DENY_CAPABILITY_CONSTRAINT|isolation_unavailable/);
    assert.equal(calls, 1, 'absent image must not reach executor');
    process.env['BABEL_BENCHMARK_DOCKER_IMAGE'] = 'synthetic/kernel:unit';
    setDockerAvailableForTest(false);
    const noDocker = await kernel.tools.execute({ tool: 'test_run', command: 'node --test' }, context);
    assert.equal(noDocker.exit_code, 1);
    assert.equal(calls, 1, 'absent Docker must not reach executor');
  } finally {
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    resetDockerAvailabilityCache();
    t.mock.restoreAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("mode policy preserves distinct chat, plan, and deep controllers", () => {
  assert.equal(modePolicyFor("chat").mutationPolicy, "normal");
  assert.equal(modePolicyFor("plan").mutationPolicy, "read_only");
  assert.equal(modePolicyFor("deep").mutationPolicy, "governed");
  assert.equal(modePolicyFor("plan").completionPolicy, "plan_artifact");
});

test("classifies mutation and external effects conservatively", () => {
  assert.equal(classifyToolEffect("read_file"), "read_only");
  assert.equal(classifyToolEffect("test_run"), "idempotent");
  assert.equal(classifyToolEffect("apply_patch"), "reconcilable_mutation");
  assert.equal(classifyToolEffect("shell_exec"), "non_idempotent_local_effect");
  assert.equal(classifyToolEffect("mcp_request"), "external_side_effect");
});

test("plan kernel cannot emit executor completion", () => {
  const kernel = createExecutorKernel("plan");
  const decision = kernel.completion.decide({
    mode: "plan",
    requestedOutcome: "VERIFIED_COMPLETE",
    hasWrite: true,
    verificationPolicy: "strict",
    toolCallLog: [],
    proof: { compliant: true },
  });

  assert.equal(decision.finalOutcome, "PLAN_COMPLETE");
  assert.equal(decision.allowed, false);
});

const mockGreenReceipt = {
  receiptId: 'mock-1',
  command: 'npm test',
  exitCode: 0,
  authority: true,
  authoritySource: 'built_in_runner' as const,
  boundRevision: { fileHashes: {} } as any,
  capturedAt: Date.now(),
  stale: false,
};

test('a current required red check fails a no-write run without claiming a patch', () => {
  const kernel = createExecutorKernel('chat')
  const base = {
    mode: 'chat' as const,
    requestedOutcome: 'NO_CHANGE_REQUIRED' as const,
    verificationPolicy: 'required' as const,
    hasWrite: false,
    finalRevisionRequired: false,
    toolCallLog: [],
    requiredVerifierCommands: ['npm test'],
  }
  const red = { ...mockGreenReceipt, exitCode: 1 }
  const current = kernel.completion.decide({ ...base, lastVerifierReceipt: red })
  assert.equal(current.finalOutcome, 'AGENT_FAILURE')
  assert.equal(current.allowed, false)
  assert.deepEqual(current.requiredVerifierFailure, { command: 'npm test', exitCode: 1 })

  const laterOptional = kernel.completion.decide({
    ...base,
    executedVerifierLedger: [red],
    lastVerifierReceipt: { ...mockGreenReceipt, command: 'npm run lint' },
  })
  assert.deepEqual(laterOptional.requiredVerifierFailure, current.requiredVerifierFailure)

  for (const lastVerifierReceipt of [
    mockGreenReceipt,
    { ...red, stale: true },
    { ...red, command: 'npm run lint' },
  ]) {
    const decision = kernel.completion.decide({ ...base, lastVerifierReceipt })
    assert.equal(decision.finalOutcome, 'NO_CHANGE_REQUIRED')
    assert.equal(decision.requiredVerifierFailure, undefined)
  }
  const laterGreen = kernel.completion.decide({
    ...base, executedVerifierLedger: [red], lastVerifierReceipt: mockGreenReceipt,
  })
  assert.equal(laterGreen.finalOutcome, 'NO_CHANGE_REQUIRED')

  const distinct = kernel.completion.decide({
    ...base, requiredVerifierCommands: ['node --test "a  b.test.js"'],
    lastVerifierReceipt: { ...red, command: 'node --test "a b.test.js"' },
  })
  assert.equal(distinct.finalOutcome, 'NO_CHANGE_REQUIRED')

  const untrusted = kernel.completion.decide({ ...base, lastVerifierReceipt: { ...red, authority: false } })
  assert.equal(untrusted.requiredVerifierFailure, undefined)
  assert.equal(untrusted.allowed, false)

  const realPatch = kernel.completion.decide({
    ...base, requestedOutcome: 'UNVERIFIED_PATCH', hasWrite: true, lastVerifierReceipt: red,
  })
  assert.equal(realPatch.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(realPatch.requiredVerifierFailure, undefined)

  const unboundCheck = kernel.completion.decide({
    ...base, requestedOutcome: 'UNVERIFIED_PATCH', hasWrite: false, lastVerifierReceipt: red,
  })
  assert.equal(unboundCheck.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(unboundCheck.requiredVerifierFailure, undefined, 'a display receipt cannot establish a current check failure')
})

test("executor kernel downgrades verified completion until proof is complete", () => {
  const kernel = createExecutorKernel("chat");
  const decision = kernel.completion.decide({
    mode: "chat",
    requestedOutcome: "VERIFIED_COMPLETE",
    hasWrite: true,
    verificationPolicy: "strict",
    lastVerifierReceipt: mockGreenReceipt,
    toolCallLog: [],
    proof: { compliant: false },
  });

  assert.equal(decision.finalOutcome, "UNVERIFIED_PATCH");
  assert.equal(decision.allowed, false);
});

for (const mode of ['chat', 'deep'] as const) {
  test(`${mode} cannot certify coarse proof without trusted criterion evidence`, () => {
    const decision = createExecutorKernel(mode).completion.decide({
      ...kernelVerifierFixture(),
      mode,
      requestedOutcome: 'VERIFIED_COMPLETE',
      hasWrite: true,
      verificationPolicy: 'none',
      toolCallLog: [],
      proof: { compliant: true },
    });
    assert.equal(decision.finalOutcome, 'UNVERIFIED_PATCH');
    assert.equal(decision.allowed, false);
    assert.match(decision.reason, /acceptance/);
  });
}

test("plan kernel denies mutation tools at the shared dispatch boundary", async () => {
  const kernel = createExecutorKernel("plan");
  const result = await kernel.tools.execute(
    { tool: "file_write", path: "src/example.ts", content: "x" },
    { agentId: "plan-test", runId: "plan-test", babelRoot: process.cwd() },
  );
  assert.equal(result.exit_code, 1);
  assert.match(result.stderr ?? "", /plan_read_only/i);
});

test("executor kernel exposes sync evaluateEvidence twin", () => {
  const kernel = createExecutorKernel("chat");
  assert.equal(typeof kernel.completion.evaluateEvidenceSync, "function");
  assert.equal(typeof kernel.completion.evaluateEvidence, "function");
});

test("executor kernel rejects an incomplete proof even with a green verifier", () => {
  const kernel = createExecutorKernel("deep");
  const decision = kernel.completion.decide({
    mode: "deep",
    requestedOutcome: "VERIFIED_COMPLETE",
    hasWrite: true,
    verificationPolicy: "strict",
    lastVerifierReceipt: mockGreenReceipt,
    toolCallLog: [],
    proof: { compliant: false, errors: ["missing claim receipt"] },
  });
  assert.equal(decision.finalOutcome, "UNVERIFIED_PATCH");
  assert.match(decision.reason, /evidence_incomplete/);
});

test("executor kernel downgrades verified completion when verifierEvidenceErrors present", () => {
  const kernel = createExecutorKernel("chat");
  const decision = kernel.completion.decide({
    mode: "chat",
    requestedOutcome: "VERIFIED_COMPLETE",
    hasWrite: true,
    verificationPolicy: "none",
    verifierEvidenceErrors: ["invalid receipt format"],
    toolCallLog: [],
    proof: { compliant: true },
  });
  assert.equal(decision.finalOutcome, "UNVERIFIED_PATCH");
  assert.match(decision.reason, /verifier_receipt_invalid/);
});

test('shared final-revision authority certifies a current witness', () => {
  const kernel = createExecutorKernel('deep')
  const decision = kernel.completion.decideFinalRevision({
    verifiedClaim: true,
    finalRevision: {
      schema_version: 1,
      contract: 'final-revision-v1',
      status: 'verified',
      candidate: null,
      verified_against: 'required_verifier',
      stale_paths: [],
      unverified_paths: [],
      reason: null,
    },
  })
  assert.equal(decision.finalOutcome, 'VERIFIED_COMPLETE')
  assert.equal(decision.allowed, true)
  assert.equal(decision.reason, 'final_revision_verified')
})

test('shared final-revision authority downgrades a stale witness with paths', () => {
  const kernel = createExecutorKernel('deep')
  const decision = kernel.completion.decideFinalRevision({
    verifiedClaim: true,
    finalRevision: {
      schema_version: 1,
      contract: 'final-revision-v1',
      status: 'stale',
      candidate: null,
      verified_against: null,
      stale_paths: ['src/app.ts'],
      unverified_paths: ['src/app.ts'],
      reason: 'mutation_after_required_verifier',
    },
  })
  assert.equal(decision.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(decision.allowed, false)
  assert.deepEqual(decision.stalePaths, ['src/app.ts'])
  assert.match(decision.reason, /final_revision_stale/)
})

test('a stale witness forbids read-only no-change success', () => {
  const kernel = createExecutorKernel('chat')
  const decision = kernel.completion.decide({
    mode: 'chat',
    requestedOutcome: 'NO_CHANGE_REQUIRED',
    hasWrite: false,
    verificationPolicy: 'required',
    finalRevisionRequired: true,
    toolCallLog: [{ tool: 'read_file', target: 'a.ts', exit_code: 0 }],
    finalRevision: {
      schema_version: 1,
      contract: 'final-revision-v1',
      status: 'stale',
      candidate: null,
      verified_against: null,
      stale_paths: ['a.ts'],
      unverified_paths: [],
      reason: 'inspected_bytes_changed_before_publication',
    },
  })
  assert.equal(decision.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(decision.allowed, false)
  assert.match(decision.reason, /^final_revision_stale/)
})

test('a stale witness cannot certify VERIFIED_COMPLETE even with a green receipt and proof', () => {
  const kernel = createExecutorKernel('chat')
  const decision = kernel.completion.decide({
    ...kernelVerifierFixture(),
    mode: 'chat',
    requestedOutcome: 'VERIFIED_COMPLETE',
    hasWrite: true,
    verificationPolicy: 'none',
    toolCallLog: [],
    proof: { compliant: true },
    finalRevision: {
      schema_version: 1,
      contract: 'final-revision-v1',
      status: 'stale',
      candidate: null,
      verified_against: null,
      stale_paths: ['a.ts'],
      unverified_paths: [],
      reason: 'mutation_after_required_verifier',
    },
  })
  assert.equal(decision.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(decision.allowed, false)
})

const revisionWitness = (status: 'verified' | 'unverified' | 'stale' | 'unavailable', stalePaths: string[] = []) => ({
  schema_version: 1 as const,
  contract: 'final-revision-v1' as const,
  status,
  candidate: null,
  verified_against: status === 'verified' ? 'inspection_reads' as const : null,
  stale_paths: stalePaths,
  unverified_paths: [],
  reason: status === 'verified' ? null : `synthetic_${status}`,
})

test('NO_CHANGE requires a verified witness when a project-scoped proof is required', () => {
  const kernel = createExecutorKernel('chat')
  const unproven = kernel.completion.decide({
    mode: 'chat',
    requestedOutcome: 'NO_CHANGE_REQUIRED',
    hasWrite: false,
    verificationPolicy: 'required',
    finalRevisionRequired: true,
    finalRevision: revisionWitness('unverified'),
    toolCallLog: [{ tool: 'grep', target: 'TODO', exit_code: 0 }],
  })
  assert.equal(unproven.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(unproven.allowed, false)
  assert.match(unproven.reason, /^final_revision_unverified/)

  const verified = kernel.completion.decide({
    mode: 'chat',
    requestedOutcome: 'NO_CHANGE_REQUIRED',
    hasWrite: false,
    verificationPolicy: 'required',
    finalRevisionRequired: true,
    finalRevision: revisionWitness('verified'),
    toolCallLog: [{ tool: 'read_file', target: 'a.ts', exit_code: 0 }],
  })
  assert.equal(verified.finalOutcome, 'NO_CHANGE_REQUIRED')
  assert.equal(verified.allowed, true)
})

test('NO_CHANGE defaults fail-closed when no witness is supplied', () => {
  const kernel = createExecutorKernel('chat')
  const decision = kernel.completion.decide({
    mode: 'chat', requestedOutcome: 'NO_CHANGE_REQUIRED', hasWrite: false,
    verificationPolicy: 'required',
    toolCallLog: [{ tool: 'grep', target: 'TODO', exit_code: 0 }],
  })
  assert.equal(decision.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(decision.allowed, false)
  assert.match(decision.reason, /^final_revision_unavailable/)
})

test('implementation no-change needs positive acceptance even with inspected bytes and a current green', () => {
  const toolCallLog = [{ tool: 'read_file', target: 'a.ts', detail: 'Read file', exit_code: 0 }]
  const decision = createExecutorKernel('chat').completion.decide({
    ...kernelVerifierFixture(),
    mode: 'chat', requestedOutcome: 'NO_CHANGE_REQUIRED', hasWrite: false,
    verificationPolicy: 'required', requireNoChangeAcceptance: true,
    finalRevision: revisionWitness('verified'), toolCallLog,
  })
  assert.equal(decision.allowed, false)
  assert.equal(decision.finalOutcome, 'UNVERIFIED_PATCH')
  assert.match(decision.reason, /acceptance/)
})

test('policyVersion names the final-revision contract only when a witness is used', () => {
  const kernel = createExecutorKernel('chat')
  const without = kernel.completion.decide({
    mode: 'chat', requestedOutcome: 'UNVERIFIED_PATCH', hasWrite: false,
    verificationPolicy: 'none', toolCallLog: [],
  })
  assert.equal(without.policyVersion, 'executor-contract-v1')
  const withWitness = kernel.completion.decide({
    mode: 'chat', requestedOutcome: 'NO_CHANGE_REQUIRED', hasWrite: false,
    verificationPolicy: 'none', finalRevisionRequired: true,
    finalRevision: revisionWitness('verified'), toolCallLog: [],
  })
  assert.equal(withWitness.policyVersion, 'executor-contract-v1+final-revision-v1')
})

test('effect-unproven config-capable git is a soft downgrade, not a false block', () => {
  const effectWitness = {
    ...revisionWitness('unverified'),
    reason: 'effect_unproven:config_capable_git',
  }
  const deep = createExecutorKernel('deep').completion.decideFinalRevision({
    verifiedClaim: true,
    finalRevision: effectWitness,
  })
  assert.equal(deep.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(deep.allowed, true)
  assert.match(deep.reason, /^effect_unproven:/)

  const noChange = createExecutorKernel('chat').completion.decide({
    mode: 'chat', requestedOutcome: 'NO_CHANGE_REQUIRED', hasWrite: false,
    verificationPolicy: 'required', finalRevisionRequired: true,
    finalRevision: effectWitness,
    toolCallLog: [{ tool: 'read_file', target: 'a.ts', exit_code: 0 }],
  })
  assert.equal(noChange.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(noChange.allowed, false)
  assert.match(noChange.reason, /^effect_unproven/)
})

test('an advisory request cannot claim no change after a write', () => {
  const decision = createExecutorKernel('chat').completion.decide({
    mode: 'chat', requestedOutcome: 'NO_CHANGE_REQUIRED', hasWrite: true,
    requireNoChangeAcceptance: false, verificationPolicy: 'none',
    finalRevision: revisionWitness('verified'), toolCallLog: [],
  })
  assert.equal(decision.finalOutcome, 'UNVERIFIED_PATCH')
  assert.match(decision.reason, /mutation/)
})
