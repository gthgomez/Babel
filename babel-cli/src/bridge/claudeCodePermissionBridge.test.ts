import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  bridgeClaudeCanUseTool,
  CLAUDE_HOST_BROKERED_TOOLS,
  isClaudeHostBrokeredToolName,
} from './claudeCodePermissionBridge.js';
import { RemoteApprovalBroker } from './remoteApproval.js';

describe('claudeCodePermissionBridge', () => {
  it('denies unknown tool representation without broker pending', async () => {
    const broker = new RemoteApprovalBroker();
    const decision = await bridgeClaudeCanUseTool({
      req: { toolName: 'WarpDrive', input: {} },
      cwd: '/tmp',
      threadId: 't1',
      turnId: 'turn-1',
      broker,
      generation: 1,
      activeGeneration: () => 1,
    });
    assert.equal(decision.behavior, 'deny');
    assert.match(decision.message ?? '', /unknown_tool_representation/);
    assert.equal(broker.listPending('t1').length, 0);
  });

  it('only brokers the bounded host tool surface', () => {
    assert.equal(isClaudeHostBrokeredToolName('Read'), true);
    assert.equal(isClaudeHostBrokeredToolName('WebFetch'), false);
    assert.equal(CLAUDE_HOST_BROKERED_TOOLS.length, 6);
  });

  it('denies representative side-effectful SDK tools without broker pending', async () => {
    const broker = new RemoteApprovalBroker();
    for (const toolName of ['WebFetch', 'Task', 'NotebookEdit', 'mcp__foo__bar']) {
      const decision = await bridgeClaudeCanUseTool({
        req: { toolName, input: {} },
        cwd: '/tmp',
        threadId: 't1',
        turnId: 'turn-1',
        broker,
        generation: 1,
        activeGeneration: () => 1,
      });
      assert.equal(decision.behavior, 'deny');
      assert.match(decision.message ?? '', /unknown_tool_representation/);
    }
    assert.equal(broker.listPending('t1').length, 0);
  });

  it('fails closed on stale generation after approval wait', async () => {
    const broker = new RemoteApprovalBroker();
    let gen = 1;
    const pending = broker.createPending({
      thread_id: 't1',
      turn_id: 'turn-1',
      operation: {
        action_type: 'read_file',
        command: '',
        canonical_cwd: '/tmp',
        target_path: '/tmp/a',
        thread_id: 't1',
        turn_id: 'turn-1',
      },
    });
    gen = 2;
    const decision = await bridgeClaudeCanUseTool({
      req: { toolName: 'Read', input: { path: '/tmp/a' } },
      cwd: '/tmp',
      threadId: 't1',
      turnId: 'turn-1',
      broker,
      generation: 1,
      activeGeneration: () => gen,
    });
    assert.equal(decision.behavior, 'deny');
    void pending;
  });

  it('denies a native input changed during approval and returns a snapshot for unchanged input', async () => {
    const broker = new RemoteApprovalBroker();
    const req = { toolName: 'Write', input: { file_path: '/tmp/a', content: 'hello' } };
    const request = () => bridgeClaudeCanUseTool({
      req,
      cwd: '/tmp',
      threadId: 't1',
      turnId: 'turn-1',
      broker,
      generation: 1,
      activeGeneration: () => 1,
    });
    const first = request();
    const pending = broker.listPending('t1')[0];
    assert.ok(pending);
    req.input.content = 'changed';
    assert.equal(broker.decide({
      approval_id: pending.approval_id,
      decision: 'allow_once',
      thread_id: 't1',
      turn_id: 'turn-1',
      operation_digest: pending.digest,
    }).ok, true);
    const denied = await first;
    assert.equal(denied.behavior, 'deny');
    assert.equal(denied.message, 'stale_tool_input_after_approval');

    const second = request();
    const current = broker.listPending('t1')[0];
    assert.ok(current);
    assert.equal(broker.decide({
      approval_id: current.approval_id,
      decision: 'allow_once',
      thread_id: 't1',
      turn_id: 'turn-1',
      operation_digest: current.digest,
    }).ok, true);
    const allowed = await second;
    assert.equal(allowed.behavior, 'allow');
    if (allowed.behavior === 'allow') {
      assert.deepEqual(allowed.updatedInput, req.input);
      assert.notEqual(allowed.updatedInput, req.input);
    }
  });

  it('denies a cyclic native input before creating an approval', async () => {
    const broker = new RemoteApprovalBroker();
    const input: Record<string, unknown> = { file_path: '/tmp/a', content: 'hello' };
    input.self = input;
    const decision = await bridgeClaudeCanUseTool({
      req: { toolName: 'Write', input },
      cwd: '/tmp',
      threadId: 't1',
      turnId: 'turn-1',
      broker,
      generation: 1,
      activeGeneration: () => 1,
    });
    assert.equal(decision.behavior, 'deny');
    assert.equal(broker.listPending('t1').length, 0);
  });
});
