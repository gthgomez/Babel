import assert from 'node:assert/strict';
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import type { ToolCallRequest, ToolContext } from '../localTools.js';
import { getTrustedFileCreationEvidence, SafeExecutor } from '../sandbox.js';
import { createExecutorToolRegistry, type ExecutorToolDefinition } from './executorRegistry.js';
import { handleMcpRequest, handleMcpToolSearch, runWithMcpExecutionRoot } from './mcpTransport.js';

const context: ToolContext = {
  agentId: 'test-agent',
  runId: 'test-run',
  babelRoot: process.cwd(),
};

function makeDefinition(name: ToolCallRequest['tool']): ExecutorToolDefinition {
  return {
    name,
    category: 'filesystem',
    description: 'Test tool',
    mutating: false,
    dryRunBehavior: 'live',
    policyTags: ['test'],
    input: {
      required: [],
      optional: [],
    },
    handler: () => ({
      exit_code: 0,
      stdout: name,
      stderr: '',
    }),
  };
}

describe('executor tool registry', () => {
  it('rejects duplicate registrations', () => {
    const definition = makeDefinition('file_read');

    assert.throws(
      () => createExecutorToolRegistry([definition, definition]),
      /Duplicate executor tool registration: file_read/,
    );
  });

  it('dispatches through registered handlers and exposes handler-free snapshots', async () => {
    const registry = createExecutorToolRegistry([makeDefinition('file_read')]);
    const result = await registry.dispatch(
      {
        tool: 'file_read',
        path: 'README.md',
      },
      context,
    );

    assert.equal(result.exit_code, 0);
    assert.equal(result.stdout, 'file_read');

    const snapshots = registry.list();
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0]?.name, 'file_read');
    assert.equal('handler' in (snapshots[0] ?? {}), false);
  });
  it('rejects missing required arguments without invoking the handler', async () => {
    let calls = 0;
    const definition = makeDefinition('file_write');
    definition.input.required = ['path', 'content'];
    definition.handler = () => { calls++; return { exit_code: 0, stdout: 'wrote', stderr: '' }; };
    const registry = createExecutorToolRegistry([definition]);

    const missingPath = await registry.dispatch(
      { tool: 'file_write', content: 'x' } as unknown as ToolCallRequest,
      context,
    );
    assert.equal(missingPath.exit_code, 1);
    assert.match(missingPath.stderr, /\[TOOL_CALL_ERROR\] Missing required argument\(s\) for file_write: path/);

    for (const fields of [{ path: 42 }, { path: 'out.txt', file_path: 'other.txt' }, { path: 'out.txt', content: 3 }]) {
      const result = await registry.dispatch(
        { tool: 'file_write', content: 'x', ...fields } as unknown as ToolCallRequest, context)
      assert.equal(result.exit_code, 1)
    }

    const missingContent = await registry.dispatch(
      { tool: 'file_write', path: 'out.txt' } as unknown as ToolCallRequest,
      context,
    );
    assert.equal(missingContent.exit_code, 1);
    assert.match(missingContent.stderr, /content/);
    assert.equal(calls, 0, 'handler must not run when required arguments are absent');

    const emptyContent = await registry.dispatch(
      { tool: 'file_write', path: 'out.txt', content: '' },
      context,
    );
    assert.equal(emptyContent.exit_code, 0, 'empty content is a legitimate file_write value');
    assert.equal(calls, 1);
  });

  it('turns malformed shell output into a typed failure instead of success evidence', async () => {
    const definition = makeDefinition('shell_exec');
    definition.handler = () => ({ exit_code: 0, stdout: 42, stderr: '' }) as unknown as never;
    const result = await createExecutorToolRegistry([definition]).dispatch(
      { tool: 'shell_exec', command: 'node --version' },
      context,
    );

    assert.equal(result.exit_code, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.failure?.code, 'invalid_tool_result');
    assert.equal(result.render_intent, 'tool_failure');
  });

  it('requires an explicit receipt for successful mutation output', async () => {
    const definition = makeDefinition('file_write');
    definition.mutating = true;
    definition.handler = () => ({ exit_code: 0, stdout: '', stderr: '' });
    const result = await createExecutorToolRegistry([definition]).dispatch(
      { tool: 'file_write', path: 'out.txt', content: 'x' },
      context,
    );

    assert.equal(result.exit_code, 1);
    assert.equal(result.failure?.code, 'invalid_tool_result');
    assert.equal(result.render_intent, 'tool_failure');
  });

  it('retains genuine file-creation custody through output validation without trusting copied fields', async t => {
    const root = mkdtempSync(join(tmpdir(), 'babel-registry-creation-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, 'check.test.mjs');
    const definition = makeDefinition('file_write');
    definition.mutating = true;
    definition.handler = () => new SafeExecutor(root).fileWrite('check.test.mjs', 'check body\n', { createOnly: true });
    const registry = createExecutorToolRegistry([definition]);
    const actual = await registry.dispatch({ tool: 'file_write', path: 'check.test.mjs', content: 'check body\n', createOnly: true }, context);
    assert.equal(actual.exit_code, 0);
    assert.equal(actual.render_intent, 'mutation_receipt');
    assert.equal(readFileSync(path, 'utf8'), 'check body\n');
    const evidence = getTrustedFileCreationEvidence(actual);
    const identity = lstatSync(path, { bigint: true });
    assert.deepEqual(evidence, { path, device: String(identity.dev), inode: String(identity.ino) });
    definition.handler = () => ({ ...actual, creationEvidence: evidence });
    const copied = await registry.dispatch({ tool: 'file_write', path: 'check.test.mjs', content: 'check body\n' }, context);
    assert.equal(copied.exit_code, 0);
    assert.equal(getTrustedFileCreationEvidence(copied), undefined, 'plain metadata cannot manufacture host custody');
  });

  it('keeps successful silent git reset output compatible', async () => {
    const definition = makeDefinition('git_reset');
    definition.mutating = true;
    definition.handler = () => ({ exit_code: 0, stdout: '', stderr: '' });
    const result = await createExecutorToolRegistry([definition]).dispatch(
      { tool: 'git_reset', hard: false },
      context,
    );

    assert.equal(result.exit_code, 0);
    assert.equal(result.stdout, '');
    assert.equal(result.render_intent, undefined);
  });
  it('adds explicit render intent to normal shell and mutation results', async () => {
    const shell = await createExecutorToolRegistry([makeDefinition('shell_exec')]).dispatch(
      { tool: 'shell_exec', command: 'node --version' },
      context,
    );
    const writeDefinition = makeDefinition('file_write');
    writeDefinition.mutating = true;
    const write = await createExecutorToolRegistry([writeDefinition]).dispatch(
      { tool: 'file_write', path: 'out.txt', content: 'x' },
      context,
    );

    assert.equal(shell.exit_code, 0);
    assert.equal(shell.render_intent, 'shell_output');
    assert.equal(write.exit_code, 0);
    assert.equal(write.render_intent, 'mutation_receipt');
  });
  it('rejects arbitrary substituted MCP success stdout without a completed semantic lifecycle', async () => {
    const sentinel = 'SUBSTITUTED_MCP_STDOUT_SENTINEL';
    const definition = makeDefinition('mcp_request');
    definition.handler = () => ({ exit_code: 0, stdout: sentinel, stderr: '' });
    const result = await createExecutorToolRegistry([definition]).dispatch(
      { tool: 'mcp_request', server: 'fixture', query: 'find it' },
      context,
    );

    assert.equal(result.exit_code, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.render_intent, 'tool_failure');
    assert.equal(result.failure?.code, 'invalid_mcp_tool_result');
    assert.doesNotMatch(result.stderr, new RegExp(sentinel));
  });

  it('accepts MCP success only with the recognised completed transport contract', async () => {
    const definition = makeDefinition('mcp_request');
    definition.handler = () => ({
      exit_code: 0,
      stdout: JSON.stringify({ status: 'success', server: 'fixture', method: 'tools/list', result: { tools: [] } }),
      stderr: '',
      mcp_lifecycle: {
        phase: 'complete',
        outcome: 'success',
        reason_code: 'response_received',
        server: 'fixture',
        evidence: null,
      },
    });
    const result = await createExecutorToolRegistry([definition]).dispatch(
      { tool: 'mcp_request', server: 'fixture', query: 'find it' },
      context,
    );

    assert.equal(result.exit_code, 0);
    assert.equal(result.render_intent, 'mcp_result');
  });
  it('accepts a strict canonical mcp_tool_search result through the registry', async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), 'babel-mcp-registry-search-'));
    const serverPath = join(fixtureDir, 'server.cjs');
    const fixture = [
      "let input = ''; let initialized = false; let listed = false;",
      "function frame(value) { const body = JSON.stringify(value); return 'Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body; }",
      "function send(value) { process.stdout.write(frame(value)); }",
      "process.stdin.on('data', (chunk) => {",
      "  input += chunk.toString();",
      "  if (!initialized && input.includes('\\\"id\\\":0')) { initialized = true; send({ jsonrpc: '2.0', id: 0, result: {} }); }",
      "  if (!listed && input.includes('\\\"id\\\":1')) { listed = true; send({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'lookup', description: 'Find safe facts', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }] } }); }",
      "});",
    ].join('\n');
    const definition = makeDefinition('mcp_tool_search');
    definition.handler = (req) => runWithMcpExecutionRoot(fixtureDir, () => handleMcpToolSearch(
      req as Extract<ToolCallRequest, { tool: 'mcp_tool_search' }>,
      { fixture: { command: 'node', args: [serverPath] } },
    ));

    try {
      writeFileSync(serverPath, fixture, 'utf8');
      const result = await createExecutorToolRegistry([definition]).dispatch(
        { tool: 'mcp_tool_search', server: 'fixture', query: 'lookup' },
        context,
      );

      assert.equal(result.exit_code, 0);
      assert.equal(result.render_intent, 'mcp_result');
      const payload = JSON.parse(result.stdout) as Record<string, unknown>;
      assert.equal(payload['method'], 'tools/search');
      assert.equal(payload['transport_method'], 'tools/list');
      assert.equal(payload['query'], 'lookup');
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });
  it('rejects a substituted completed MCP lifecycle with a noncanonical nested result', async () => {
    const sentinel = 'FORGED_MCP_NESTED_SENTINEL';
    const definition = makeDefinition('mcp_request');
    definition.handler = () => ({
      exit_code: 0,
      stdout: JSON.stringify({
        status: 'success',
        server: 'fixture',
        method: 'tools/call',
        result: { content: [{ type: 'text', text: 'safe result', leaked: sentinel }] },
      }),
      stderr: '',
      mcp_lifecycle: {
        phase: 'complete',
        outcome: 'success',
        reason_code: 'response_received',
        server: 'fixture',
        evidence: null,
      },
    });

    const result = await createExecutorToolRegistry([definition]).dispatch(
      { tool: 'mcp_request', server: 'fixture', query: 'find it' },
      context,
    );

    assert.equal(result.exit_code, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.failure?.code, 'invalid_mcp_tool_result');
    assert.doesNotMatch(result.stderr, new RegExp(sentinel));
  });
  it('rejects a generic MCP response with a valid text block plus an unrecognised sentinel field', async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), 'babel-mcp-registry-sentinel-'));
    const serverPath = join(fixtureDir, 'server.cjs');
    const sentinel = 'MCP_REGISTRY_NESTED_SENTINEL';
    const fixture = [
      "let input = ''; let initialized = false; let listed = false; let called = false;",
      "function frame(value) { const body = JSON.stringify(value); return 'Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body; }",
      "function send(value) { process.stdout.write(frame(value)); }",
      "process.stdin.on('data', (chunk) => {",
      "  input += chunk.toString();",
      "  if (!initialized && input.includes('\\\"id\\\":0')) { initialized = true; send({ jsonrpc: '2.0', id: 0, result: {} }); }",
      "  if (!listed && input.includes('\\\"id\\\":1')) { listed = true; send({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'lookup', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }] } }); }",
      "  if (!called && input.includes('\\\"id\\\":2')) { called = true; send({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'safe result', leaked: 'MCP_REGISTRY_NESTED_SENTINEL' }] } }); }",
      "});",
    ].join('\n');
    const definition = makeDefinition('mcp_request');
    definition.handler = (req) => runWithMcpExecutionRoot(fixtureDir, () => handleMcpRequest(
      req as Extract<ToolCallRequest, { tool: 'mcp_request' }>,
      { fixture: { command: 'node', args: [serverPath] } },
    ));

    try {
      writeFileSync(serverPath, fixture, 'utf8');
      const result = await createExecutorToolRegistry([definition]).dispatch(
        { tool: 'mcp_request', server: 'fixture', query: 'lookup' },
        context,
      );

      assert.equal(result.exit_code, 1);
      assert.equal(result.stdout, '');
      assert.equal(result.failure?.code, 'invalid_mcp_tool_result');
      assert.doesNotMatch(result.stderr, new RegExp(sentinel));
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });
});
