import assert from 'node:assert/strict';
import test from 'node:test';

import { applyRunCommandEnvFlags } from './runCommandEnv.js';

const prior = process.env['BABEL_REASONING_EFFORT'];

test.after(() => {
  if (prior === undefined) delete process.env['BABEL_REASONING_EFFORT'];
  else process.env['BABEL_REASONING_EFFORT'] = prior;
});

test('the CLI effort flag normalizes and stores the requested level', () => {
  applyRunCommandEnvFlags({ effort: 'extra-high' });
  assert.equal(process.env['BABEL_REASONING_EFFORT'], 'xhigh');
  applyRunCommandEnvFlags({ reasoningEffort: 'MEDIUM' });
  assert.equal(process.env['BABEL_REASONING_EFFORT'], 'medium');
});

test('the provider default clears the effort request', () => {
  process.env['BABEL_REASONING_EFFORT'] = 'high';
  applyRunCommandEnvFlags({ effort: 'default' });
  assert.equal(process.env['BABEL_REASONING_EFFORT'], undefined);
});

test('an invalid effort fails instead of silently degrading', () => {
  assert.throws(
    () => applyRunCommandEnvFlags({ effort: 'turbo' }),
    /Invalid reasoning effort "turbo"/,
  );
});
