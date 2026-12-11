/**
 * Mutation and verifier tool identity helpers.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  isDirectMutationTool,
  assessMutationEffect,
  confirmedMutationPaths,
  isConfirmedDirectMutation,
  isConfirmedMutation,
  isSuccessfulDirectMutation,
  isVerifierAttemptTool,
  DIRECT_MUTATION_TOOLS,
} from './mutationTools.js';

describe('isDirectMutationTool', () => {
  test('recognizes all direct mutation tools including str_replace', () => {
    for (const tool of DIRECT_MUTATION_TOOLS) {
      assert.equal(isDirectMutationTool(tool), true, tool);
    }
  });

  test('rejects non-mutation tools', () => {
    assert.equal(isDirectMutationTool('read_file'), false);
    assert.equal(isDirectMutationTool('grep'), false);
    assert.equal(isDirectMutationTool('run_command'), false);
    assert.equal(isDirectMutationTool('sub_agent'), false);
  });
});

describe('isSuccessfulDirectMutation', () => {
  test('str_replace success counts', () => {
    assert.equal(isSuccessfulDirectMutation('str_replace'), true);
    assert.equal(isSuccessfulDirectMutation('str_replace', undefined), true);
  });

  test('policy-blocked str_replace does not count', () => {
    assert.equal(isSuccessfulDirectMutation('str_replace', 'blocked'), false);
  });

  test('failed str_replace (anchor miss) does not count', () => {
    assert.equal(
      isSuccessfulDirectMutation('str_replace', 'str_replace: old_str not found'),
      false,
    );
  });

  test('nonzero direct mutation exits do not count without an error string', () => {
    assert.equal(isSuccessfulDirectMutation('write_file', undefined, 1), false);
    assert.equal(isSuccessfulDirectMutation('apply_patch', '', 1), false);
  });

  test('zero exit direct mutations count when the executor confirms success', () => {
    assert.equal(isSuccessfulDirectMutation('write_file', undefined, 0), true);
    assert.equal(isSuccessfulDirectMutation('apply_patch', '', 0), true);
  });
});

describe('assessMutationEffect', () => {
  test('confirms a changed committed receipt', () => {
    assert.equal(assessMutationEffect({
      tool: 'write_file',
      exitCode: 0,
      mutationPaths: ['a.txt'],
      mutationReceipt: {
        status: 'committed',
        changedBytes: 3,
        preImageHashes: { 'a.txt': 'before' },
        postImageHashes: { 'a.txt': 'after' },
      },
    }).status, 'confirmed_change');
  });

  test('confirms a changed receipt even when the process exits nonzero', () => {
    assert.equal(assessMutationEffect({
      tool: 'run_command',
      exitCode: 1,
      mutationPaths: ['a.txt'],
      mutationReceipt: {
        status: 'committed',
        changedBytes: 3,
        preImageHashes: { 'a.txt': 'before' },
        postImageHashes: { 'a.txt': 'after' },
      },
    }).status, 'confirmed_change');
  });

  test('confirms a no-op receipt even when the process exits nonzero', () => {
    assert.equal(assessMutationEffect({
      tool: 'run_command',
      exitCode: 1,
      mutationPaths: ['a.txt'],
      mutationReceipt: {
        status: 'committed',
        changedBytes: 0,
        preImageHashes: { 'a.txt': 'same' },
        postImageHashes: { 'a.txt': 'same' },
      },
    }).status, 'confirmed_no_change');
  });

  test('confirms a committed no-op instead of counting a write', () => {
    assert.equal(assessMutationEffect({
      tool: 'str_replace',
      exitCode: 0,
      mutationPaths: ['a.txt'],
      mutationReceipt: {
        status: 'committed',
        changedBytes: 0,
        preImageHashes: { 'a.txt': 'same' },
        postImageHashes: { 'a.txt': 'same' },
      },
    }).status, 'confirmed_no_change');
  });

  test('keeps failed or receipt-less mutations indeterminate', () => {
    assert.equal(assessMutationEffect({
      tool: 'run_command',
      exitCode: 1,
      mutationPaths: ['a.txt'],
    }).status, 'indeterminate');
    assert.equal(assessMutationEffect({ tool: 'write_file', exitCode: 0 }).status, 'indeterminate');
  });

  test('requires rollback evidence to prove the pre-state was restored', () => {
    const base = {
      tool: 'write_file',
      exitCode: 1,
      effectTransaction: {
        status: 'rollback',
        rollback_result: 'success',
      },
    } as const;
    assert.equal(assessMutationEffect(base).status, 'indeterminate');
    assert.equal(assessMutationEffect({
      ...base,
      effectTransaction: {
        ...base.effectTransaction,
        pre_revision: { compositeTreeHash: 'same' },
        post_revision: { compositeTreeHash: 'same' },
      },
    }).status, 'confirmed_no_change');
    assert.equal(assessMutationEffect({
      ...base,
      effectTransaction: {
        ...base.effectTransaction,
        pre_revision: { compositeTreeHash: 'before' },
        post_revision: { compositeTreeHash: 'after' },
      },
    }).status, 'indeterminate');
  });

  test('withholds change and restoration claims from incomplete revision comparisons', () => {
    const pre = { compositeTreeHash: 'before', snapshotComplete: false };
    for (const status of ['commit', 'rollback'] as const) {
      for (const compositeTreeHash of ['before', 'after']) {
        const effectTransaction = {
          status,
          rollback_result: 'success' as const,
          pre_revision: pre,
          post_revision: { compositeTreeHash, snapshotComplete: true },
        };
        assert.deepEqual(assessMutationEffect({ tool: 'run_command', exitCode: 0, effectTransaction }), {
          status: 'indeterminate', reason: 'workspace revision capture was incomplete',
        });
      }
    }
    assert.equal(assessMutationEffect({
      tool: 'write_file', exitCode: 0,
      mutationReceipt: { status: 'committed', preImageHashes: { 'a.txt': 'old' }, postImageHashes: { 'a.txt': 'new' } },
      effectTransaction: { status: 'commit', pre_revision: { compositeTreeHash: 'before', snapshotComplete: true }, post_revision: pre },
    }).status, 'confirmed_change');
  });

  test('preserves explicit policy denial as not applicable', () => {
    assert.equal(assessMutationEffect({
      tool: 'apply_patch',
      exitCode: 1,
      error: 'blocked',
      policyBlocked: true,
    }).status, 'not_applicable');
  });

  test('fails closed on conflicting receipt evidence', () => {
    assert.equal(assessMutationEffect({
      tool: 'write_file',
      exitCode: 0,
      mutationReceipt: {
        status: 'committed',
        changedBytes: 4,
        preImageHashes: { 'a.txt': 'same' },
        postImageHashes: { 'a.txt': 'same' },
      },
    }).status, 'indeterminate');
    assert.equal(assessMutationEffect({
      tool: 'write_file',
      exitCode: 0,
      mutationReceipt: {
        status: 'committed',
        changedBytes: 0,
        preImageHashes: { 'a.txt': 'before' },
        postImageHashes: { 'a.txt': 'after' },
      },
    }).status, 'indeterminate');
  });
});

describe('isConfirmedDirectMutation', () => {
  test('requires an explicit confirmed-change effect', () => {
    assert.equal(isConfirmedDirectMutation('write_file'), false);
    assert.equal(isConfirmedDirectMutation('write_file', undefined, 'indeterminate'), false);
    assert.equal(isConfirmedDirectMutation('write_file', undefined, 'confirmed_no_change'), false);
    assert.equal(isConfirmedDirectMutation('write_file', undefined, 'confirmed_change'), true);
  });

  test('retains a confirmed effect after a failed process outcome', () => {
    assert.equal(isConfirmedDirectMutation('write_file', 'process exited 1', 'confirmed_change'), true);
    assert.equal(isConfirmedDirectMutation('write_file', 'blocked', 'confirmed_change'), false);
  });

  test('requires explicit effect evidence for shell-backed paths', () => {
    assert.equal(isConfirmedMutation({
      tool: 'run_command',
      mutationPaths: ['a.ts', 'b.ts'],
    }), false);
    assert.equal(isConfirmedMutation({
      tool: 'run_command',
      effectStatus: 'indeterminate',
      mutationPaths: ['a.ts', 'b.ts'],
    }), false);
    assert.equal(isConfirmedMutation({
      tool: 'run_command',
      effectStatus: 'confirmed_change',
      mutationPaths: ['a.ts', 'b.ts'],
    }), true);
    assert.equal(isConfirmedMutation({
      tool: 'run_command',
      effectStatus: 'confirmed_change',
    }), true);
  });

  test('preserves all executor-reported paths for a confirmed mutation', () => {
    assert.deepEqual(confirmedMutationPaths({
      tool: 'apply_patch',
      target: 'a.ts',
      mutationPaths: ['a.ts', 'b.ts'],
      effectStatus: 'confirmed_change',
    }), ['a.ts', 'b.ts']);
    assert.deepEqual(confirmedMutationPaths({
      tool: 'apply_patch',
      target: 'a.ts',
      effectStatus: 'confirmed_no_change',
    }), []);
    assert.deepEqual(confirmedMutationPaths({
      tool: 'run_command',
      target: 'generator',
      mutationPaths: ['a.ts', 'b.ts'],
      effectStatus: 'confirmed_change',
    }), ['a.ts', 'b.ts']);
  });
});

describe('isVerifierAttemptTool', () => {
  test('includes run_command used by chat tools', () => {
    assert.equal(isVerifierAttemptTool('run_command'), true);
    assert.equal(isVerifierAttemptTool('test_run'), true);
    assert.equal(isVerifierAttemptTool('shell_exec'), true);
  });

  test('rejects non-verifier tools', () => {
    assert.equal(isVerifierAttemptTool('write_file'), false);
    assert.equal(isVerifierAttemptTool('str_replace'), false);
  });
});

test('explicit host predispatch rejection is harmless before generic policy blocked classification', () => {
  assert.equal(assessMutationEffect({ tool: 'run_command', policyBlocked: true, error: 'blocked', preDispatchNoEffect: true }).status, 'confirmed_no_change');
  assert.notEqual(assessMutationEffect({ tool: 'run_command', policyBlocked: true, error: 'blocked' }).status, 'confirmed_no_change');
});
