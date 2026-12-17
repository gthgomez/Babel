import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_COMPOSER_QUEUE_MAX } from '../../ui/composerQueue.js';
import { orderedPipeInput } from './replLoop.js';

const controls = {
  active: () => false,
  cancel: () => assert.fail('unexpected cancellation'),
  overflow: () => assert.fail('unexpected overflow'),
};

test('piped commands, tasks and exit cannot overtake a lazy command or each other', async () => {
  const events: string[] = [];
  let mode = 'work';
  const accept = orderedPipeInput(async line => {
    if (line === '/doctor') await new Promise(resolve => setImmediate(resolve));
    if (line === '/mode plan') mode = 'plan';
    if (line === 'fix calc.js') {
      events.push(mode);
      await new Promise(resolve => setImmediate(resolve));
    }
    events.push(line);
  }, controls);
  const chunk = ['/doctor', '/mode plan', 'fix calc.js', '/exit'];
  await Promise.all(chunk.map(accept));
  assert.deepEqual(events, ['/doctor', '/mode plan', 'plan', 'fix calc.js', '/exit']);
});

test('cancellation stays live during work and literal inside a queued paste', async () => {
  const lines: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let cancelled = 0;
  const accept = orderedPipeInput(async line => {
    lines.push(line);
    if (line === 'task') await pending;
  }, { ...controls, active: () => true, cancel: () => { cancelled++; release(); } });
  const paste = ['```', ...Array<string>(30).fill('/cancel'), '```'];
  const task = accept('task');
  const buffered = paste.map(accept);
  assert.equal(cancelled, 0);
  await accept('/cancel');
  assert.equal(cancelled, 1);
  await Promise.all([task, ...buffered]);
  assert.deepEqual(lines, ['task', ...paste]);
});

test('overflow refuses the remainder instead of skipping a mode change and executing later work', async () => {
  const lines: string[] = [];
  let refused = 0;
  const accept = orderedPipeInput(async line => { lines.push(line); },
    { ...controls, overflow: () => { refused++; } });
  const allowed = Array<string>(DEFAULT_COMPOSER_QUEUE_MAX + 1).fill('task');
  await Promise.all([...allowed, '/mode plan', 'must not execute'].map(accept));
  assert.deepEqual(lines, allowed);
  assert.equal(refused, 1);
});
