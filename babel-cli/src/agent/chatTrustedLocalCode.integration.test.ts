import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ProviderMessage, ToolDefinition, ToolStreamEvent } from '../runners/base.js';
import { isSyntheticProviderFixtureReady, prepareSyntheticProviderFixture, removeSyntheticProviderFixture,
  summarizeSyntheticProviderOutput } from '../testinfra/synthetic-provider-fixture.mjs';

if (!isSyntheticProviderFixtureReady()) {
  test('trusted local-code Chat admission uses real children in an isolated provider fixture', async t => {
    const fixture = prepareSyntheticProviderFixture();
    t.after(() => removeSyntheticProviderFixture(fixture.root));
    const child = spawn(process.execPath, ['--import', new URL('../testinfra/synthetic-provider-fixture.mjs', import.meta.url).href,
      '--import', import.meta.resolve('tsx'), '--test', '--test-reporter=tap', fileURLToPath(import.meta.url)],
    { cwd: fixture.cwd, env: fixture.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { output += String(chunk); });
    const code = await new Promise<number>(resolve => {
      child.once('error', () => resolve(1));
      child.once('close', value => resolve(value ?? 1));
    });
    t.diagnostic(summarizeSyntheticProviderOutput(output, code));
    assert.equal(code, 0, 'isolated local-code admission integration must pass');
  });
} else {
  const { ChatEngine } = await import('./chatEngine.js');
  const { createToolExecutor } = await import('./toolExecutor.js');
  const { executeTool } = await import('../localTools.js');
  const { babelReviewModelPolicy } = await import('../services/babelChatReview.js');
  const { grantWorkspaceTrust, inspectWorkspaceTrust, withWorkspaceTrust } = await import('../config/workspaceTrust.js');
  process.env['BABEL_LIVE'] = 'true';
  process.env['BABEL_DIFF_CRITIC'] = '0';
  const root = process.cwd();
  grantWorkspaceTrust(inspectWorkspaceTrust(root), process.env);
  const initial = '{"value":81,"formula":"=B2*2","other":"preserve"}\n';
  const code = "const fs=require('node:fs');const p='sheet.json';const x=JSON.parse(fs.readFileSync(p));x.value=87;fs.writeFileSync(p,JSON.stringify(x));fs.writeFileSync('started.txt','1')";
  const quote = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const command = `node -e ${quote(code)}`;
  const task = 'Update the value in sheet.json to 87 and preserve the other fields.';
  function setup(t: { after(fn: () => void): void }): void {
    writeFileSync(join(root, 'sheet.json'), initial);
    writeFileSync(join(root, 'allowed.txt'), 'unchanged');
    t.after(() => {
      for (const path of ['sheet.json', 'allowed.txt', 'started.txt']) rmSync(join(root, path), { force: true });
    });
  }
  function nativeRunner() {
    let used = false;
    return {
      async *executeWithToolsStream(_messages: ProviderMessage[], _tools: ToolDefinition[]): AsyncGenerator<ToolStreamEvent> {
        const call = !used;
        used = true;
        yield call ? { type: 'tool_use', id: 'local-code', name: 'run_command', input: { command } }
          : { type: 'text_delta', text: 'The observed tool result is reported without an independent behavior claim.' };
        yield { type: 'done', finishReason: call ? 'tool_calls' : 'stop' };
      },
      async executeRaw() { return 'The observed tool result is available.'; },
      getLastInvocationMetadata() { return null; },
      buildNativeToolsWireBody(messages: unknown, tools: unknown) {
        return JSON.stringify({ model: 'fixture', max_tokens: 4096, messages, tools, stream: true });
      },
      getNativeRequestReservedCompletionTokens() { return 4096; },
    };
  }
  function engineFor(request: string, text = false, options: {
    plan?: boolean;
    beforeNativeHandler?: (engine: InstanceType<typeof ChatEngine>) => void | Promise<void>;
  } = {}) {
    const policy = babelReviewModelPolicy('mimo-v2.5', root);
    let used = false;
    const runner = text ? {
      async *executeRawStream() {
        yield used ? 'The observed tool result is reported without an independent behavior claim.'
          : `[TOOL:run_command]\ncommand: ${command}`;
        used = true;
      },
      getLastInvocationMetadata() { return null; },
    } : nativeRunner();
    const engine = new ChatEngine({ task: request, projectRoot: root, model: 'mimo-v2.5', maxTurns: 5,
      ...(options.plan ? { executionProfile: 'plan' as const } : {}),
      executionPolicy: { profile: 'host_native', source: 'default', expectedBoundary: 'host' },
      providerRunner: runner as never, providerPolicy: text ? { ...policy, nativeToolUse: false } : policy,
      ...(options.beforeNativeHandler ? { toolExecutorForTesting: createToolExecutor({
        executeTool: async (request, context) => {
          await options.beforeNativeHandler?.(engine);
          return executeTool(request, context);
        },
      }) } : {}),
    });
    return engine;
  }
  for (const format of ['native', 'text'] as const) test(format + ' Chat admits model-chosen inline code for the current trusted implementation task', async t => {
    setup(t);
    const engine = engineFor(task, format === 'text');
    const result = await withWorkspaceTrust(() => engine.submitMessage(task, {}));
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'sheet.json'), 'utf8')), { value: 87, formula: '=B2*2', other: 'preserve' });
    assert.equal(readFileSync(join(root, 'allowed.txt'), 'utf8'), 'unchanged');
    assert.equal(readFileSync(join(root, 'started.txt'), 'utf8'), '1');
    const row = engine['toolCallLog'].find(row => row.tool === 'run_command');
    assert.equal(row?.processExecuted, true);
    assert.equal(row?.processCompleted, true);
    assert.equal(row?.simulated, undefined);
    assert.equal(row?.exit_code, 0);
    assert.notEqual(result.outcome, 'VERIFIED_COMPLETE', 'an edit command is not a behavioral verifier');
  });

  for (const request of [
    'Update the value in sheet.json to 87. Do not run any commands.',
    'Inspect the data in sheet.json. Do not edit any files.',
    'Update only allowed.txt. Do not edit any other files.',
  ]) test('Chat task ceiling blocks local code: ' + request, async t => {
    setup(t);
    const engine = engineFor(request);
    await withWorkspaceTrust(() => engine.submitMessage(request, {}));
    assert.equal(readFileSync(join(root, 'sheet.json'), 'utf8'), initial);
    assert.equal(readFileSync(join(root, 'allowed.txt'), 'utf8'), 'unchanged');
    assert.equal(existsSync(join(root, 'started.txt')), false);
    assert.ok(engine['toolCallLog'].every(row => row.processExecuted !== true));
  });

  test('Chat Plan mode does not issue a local-code grant', async t => {
    setup(t);
    const engine = engineFor(task, false, { plan: true });
    await withWorkspaceTrust(() => engine.submitMessage(task, {}));
    assert.equal(existsSync(join(root, 'started.txt')), false);
    assert.equal(readFileSync(join(root, 'sheet.json'), 'utf8'), initial);
  });

  for (const change of ['contract', 'cancel'] as const) test('actual Chat grant is retired during async preparation: ' + change, async t => {
    setup(t);
    let handlerCalls = 0;
    const engine = engineFor(task, false, { beforeNativeHandler: async current => {
      handlerCalls += 1;
      await Promise.resolve();
      if (change === 'cancel') current.cancel();
      else {
        // Boundary fault injection: change only the accepted contract identity,
        // leaving submission generation unchanged. The real grant callback must
        // still refuse this old invocation at native dispatch.
        const authority = current.getParityRuntime().liveAuthority;
        assert.ok(authority);
        authority.taskContract = { ...authority.taskContract, contract_id: 'replacement-contract' };
      }
    } });
    await withWorkspaceTrust(() => engine.submitMessage(task, {}));
    assert.equal(handlerCalls, 1);
    assert.equal(existsSync(join(root, 'started.txt')), false);
    assert.equal(readFileSync(join(root, 'sheet.json'), 'utf8'), initial);
    assert.ok(engine['toolCallLog'].every(row => row.processExecuted !== true));
  });
}
