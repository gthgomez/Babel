import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

test('bare launch loads the REPL without importing execution or optional services', async () => {
  const modules = new Set<string>();
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      modules.add(result.url);
      return result;
    },
  });
  try {
    const { programFactory } = await import('./cliStartup.js');
    const bare = (await programFactory(['node', 'babel']))();
    assert.deepEqual(bare.commands.map(c => c.name()), ['interactive']);
    assert.deepEqual(bare.commands[0]?.aliases(), ['app']);
    const graph = [...modules].join('\n');
    assert.match(graph, /interactive\/BabelRepl\.[jt]s/);
    for (const forbidden of ['cliProgram.', 'commands/workflowCommands.', 'agent/chatEngine.',
      'js-tiktoken/', 'services/liteIndexWarmup.', 'interactive/commands/mcp.']) {
      assert.ok(!graph.includes(forbidden), 'Unexpected startup dependency: ' + forbidden);
    }
  } finally {
    hook.deregister();
  }
});

test('explicit invocations retain command discovery and the shared interactive options', async () => {
  const { programFactory } = await import('./cliStartup.js');
  const bare = (await programFactory(['node', 'babel']))();
  const full = (await programFactory(['node', 'babel', '--help']))();
  assert.ok(full.commands.some(c => c.name() === 'run'));
  assert.equal(full.commands.find(c => c.name() === 'interactive')?.helpInformation(),
    bare.commands[0]?.helpInformation());
});

test('daemon prewarming requires opt-in and respects test isolation', async () => {
  const { isDaemonWarmEnabled } = await import('../interactive/replWarmup.js');
  assert.equal(isDaemonWarmEnabled({}), false);
  assert.equal(isDaemonWarmEnabled({ BABEL_DAEMON_WARM: '0' }), false);
  assert.equal(isDaemonWarmEnabled({ BABEL_DAEMON_WARM: '1' }), true);
  assert.equal(isDaemonWarmEnabled({ BABEL_DAEMON_WARM: '1', BABEL_TEST: '1' }), false);
});
