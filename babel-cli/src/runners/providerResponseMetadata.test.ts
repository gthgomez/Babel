import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildInvocationMetadata, mergeOpenRouterUsage } from './providerResponseMetadata.js'

test('sparse usage preserves reported counters and handles a later reasoning alias without double counting', () => {
  const early = { prompt_tokens: 4, completion_tokens: 8, total_tokens: 12, reasoning_tokens: 6, cost: 0 }
  const late = mergeOpenRouterUsage(early, { completion_tokens_details: { reasoning_tokens: 0 } })
  const sparse = mergeOpenRouterUsage(late, { completion_tokens_details: {} })
  const meta = buildInvocationMetadata('openrouter', 'fixture', 1, sparse)
  assert.equal(meta.actual_reasoning_tokens, 0)
  assert.equal(meta.prompt_tokens, 4)
  assert.equal(meta.completion_tokens, 8)
  assert.equal(meta.total_tokens, 12)
  assert.equal(meta.provider_reported_total_charge_usd, 0)
  const withheld = buildInvocationMetadata('openrouter', 'fixture', 1, mergeOpenRouterUsage(sparse, { cost: null }))
  assert.equal(withheld.provider_reported_total_charge_usd, null)
  assert.equal(withheld.actual_reasoning_tokens, 0)
  assert.equal(buildInvocationMetadata('openrouter', 'fixture', 1, mergeOpenRouterUsage(null, {})).actual_reasoning_tokens, null)
})

test('OpenRouter reported billing supports an unpriced model without substituting zero', () => {
  for (const cost of [0, 0.007]) {
    const metadata = buildInvocationMetadata('openrouter', 'deepseek/deepseek-v4.1-flash', 1,
      { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost })
    assert.equal(metadata.estimated_cost_usd, cost)
    assert.equal(metadata.cost_precision, 'exact')
    assert.equal(metadata.provider_reported_total_charge_usd, cost)
  }
  const absent = buildInvocationMetadata('openrouter', 'unpriced-fixture-model', 1,
    { prompt_tokens: 10, completion_tokens: 5 })
  assert.equal(absent.estimated_cost_usd, null)
  assert.equal(absent.cost_precision, 'unknown')
})

test('withheld or invalid reported billing stays unknown even when a pricing estimate exists', () => {
  for (const cost of [null, -1, NaN, Infinity, '0.01']) {
    const metadata = buildInvocationMetadata('openrouter', 'z-ai/glm-5.3-flash', 1,
      { prompt_tokens: 10, completion_tokens: 5, cost })
    assert.equal(metadata.estimated_cost_usd, null)
    assert.equal(metadata.cost_precision, 'unknown')
    assert.equal(metadata.provider_reported_total_charge_usd, null)
  }
})

test('malformed OpenRouter cost does not expose a provider total for campaign settlement', () => {
  const metadata = buildInvocationMetadata('openrouter', 'z-ai/glm-5.3-flash', 1,
    { prompt_tokens: 10, completion_tokens: 5, cost: 'not-a-number' })
  assert.equal(metadata.provider_reported_total_charge_usd, null)
  assert.equal(metadata.cost_precision, 'unknown')
})

test('invalid token counters remain unknown instead of producing fabricated totals', () => {
  const metadata = buildInvocationMetadata('openrouter', 'unpriced-fixture-model', 1, {
    prompt_tokens: -1,
    completion_tokens: 1.5,
    total_tokens: 20,
  });
  assert.equal(metadata.prompt_tokens, null);
  assert.equal(metadata.completion_tokens, null);
  assert.equal(metadata.total_tokens, null);
  assert.equal(metadata.estimated_cost_usd, null);
});

test('token observations distinguish conflicting usage, partial usage and zero from price', () => {
  const make = (usage?: Parameters<typeof buildInvocationMetadata>[3]) =>
    buildInvocationMetadata('openrouter', 'unpriced-fixture-model', 1, usage)
  const conflict = make({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 43, cost: 0 })
  assert.deepEqual(conflict.token_usage_observation, { tokens: null, usage_state: 'invalid' })
  assert.deepEqual([conflict.prompt_tokens, conflict.completion_tokens, conflict.total_tokens], [null, null, null])
  assert.equal(conflict.provider_reported_total_charge_usd, 0)
  assert.deepEqual(make({ prompt_tokens: 2 }).token_usage_observation, { tokens: null, usage_state: 'partial' })
  assert.deepEqual(make().token_usage_observation, { tokens: null, usage_state: 'unknown' })
  const zero = make({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 })
  assert.deepEqual(zero.token_usage_observation, { tokens: 0, usage_state: 'complete' })
  assert.equal(zero.estimated_cost_usd, null)
})
