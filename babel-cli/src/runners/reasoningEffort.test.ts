import assert from 'node:assert/strict';
import test from 'node:test';

import {
  normalizeReasoningEffort,
  reasoningEffortCapability,
  reasoningEffortReceiptFields,
  resolveReasoningEffort,
} from './reasoningEffort.js';

test('normalizes operator effort values without inventing provider values', () => {
  assert.equal(normalizeReasoningEffort('LOW'), 'low');
  assert.equal(normalizeReasoningEffort('extra-high'), 'xhigh');
  assert.equal(normalizeReasoningEffort('extra_high'), 'xhigh');
  assert.equal(normalizeReasoningEffort('max'), 'max');
  assert.equal(normalizeReasoningEffort('none'), 'none');
  assert.equal(normalizeReasoningEffort(''), 'default');
  assert.equal(normalizeReasoningEffort('auto'), 'default');
  assert.equal(normalizeReasoningEffort('turbo'), null);
});

test('OpenRouter DeepSeek V4.1 Flash advertises low/high/max/none', () => {
  const capability = reasoningEffortCapability('openrouter', 'deepseek/deepseek-v4.1-flash');
  assert.ok(capability);
  assert.deepEqual([...capability.supported], ['low', 'high', 'max', 'none']);
  assert.equal(capability.defaultEffort, 'high');
  assert.equal(capability.mandatory, false);
  assert.equal(capability.observedAt, '2026-12-02');
  assert.equal(reasoningEffortCapability('openrouter', 'unknown/model'), null);
  assert.equal(reasoningEffortCapability('command-code', 'deepseek/deepseek-v4.1-flash'), null);
  assert.equal(
    reasoningEffortCapability('openrouter', 'deepseek/deepseek-v4.1-flash', Date.parse('2027-03-03')),
    null,
    'expired capability evidence is unknown, not silently trusted',
  );
});

test('the current exact 1214 snapshot has separately dated effort evidence', () => {
  const capability = reasoningEffortCapability('openrouter', 'deepseek/deepseek-v4.1-flash-1214')
  assert.ok(capability)
  assert.equal(capability.observedAt, '2026-12-28')
  assert.equal(resolveReasoningEffort('max', capability).wireValue, 'max')
  assert.equal(reasoningEffortCapability('openrouter', 'deepseek/deepseek-v4.1-flash-1214', Date.parse('2027-03-29')), null)
  assert.equal(reasoningEffortCapability('openrouter', 'deepseek/deepseek-v4.1-flash-1017')?.observedAt, '2026-12-02')
})

test('resolves direct, translated, omitted and unknown effort', () => {
  const capability = reasoningEffortCapability('openrouter', 'deepseek/deepseek-v4.1-flash');
  assert.deepEqual(resolveReasoningEffort(undefined, capability), {
    requested: null, normalized: null, resolution: 'omitted',
  });
  assert.deepEqual(resolveReasoningEffort('default', capability), {
    requested: 'default', normalized: null, resolution: 'omitted',
  });
  assert.equal(resolveReasoningEffort('low', capability).wireValue, 'low');
  assert.equal(resolveReasoningEffort('high', capability).resolution, 'pass');
  assert.equal(resolveReasoningEffort('none', capability).wireValue, 'none');
  assert.equal(resolveReasoningEffort('medium', capability).wireValue, 'high');
  assert.equal(resolveReasoningEffort('medium', capability).resolution, 'translated');
  assert.equal(resolveReasoningEffort('xhigh', capability).wireValue, 'max');
  assert.equal(resolveReasoningEffort('xhigh', capability).resolution, 'translated');
  assert.equal(resolveReasoningEffort('max', capability).wireValue, 'max');
  assert.equal(resolveReasoningEffort('max', capability).resolution, 'pass');
});

test('unknown routes omit the wire value and say why', () => {
  const unknown = resolveReasoningEffort('high', null);
  assert.equal(unknown.wireValue, undefined);
  assert.equal(unknown.resolution, 'unknown');
  assert.match(unknown.reason ?? '', /no verified reasoning-effort capability/);
  const invalid = resolveReasoningEffort('turbo', reasoningEffortCapability('openrouter', 'deepseek/deepseek-v4.1-flash'));
  assert.equal(invalid.resolution, 'unsupported');
  assert.match(invalid.reason ?? '', /Unknown reasoning effort/);
});

test('receipt fields keep requested, normalized and sent distinct', () => {
  const resolved = resolveReasoningEffort(
    'medium',
    reasoningEffortCapability('openrouter', 'deepseek/deepseek-v4.1-flash'),
  );
  for (const sent of ['high', null]) {
    assert.deepEqual(reasoningEffortReceiptFields(resolved, sent), {
      requested_reasoning_effort: 'medium',
      normalized_reasoning_effort: 'high',
      sent_reasoning_effort: sent,
      observed_reasoning_effort: null,
    });
  }
});
