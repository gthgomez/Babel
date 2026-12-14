import assert from 'node:assert/strict'
import test from 'node:test'
import { CompactionManager, HeuristicTruncationStrategy, estimateTokens, type ChatMessage } from './chatCompaction.js'
import { runChatEngineCompaction, type ChatEngineCompactionHost } from './compactionCommit.js'
import { createSessionEventLog } from './sessionEvents.js'
import { createThreadEventLog, recordAssistantMessage, recordUserMessage, rebuildProviderMessagesFromEvents, startTurn } from './threadEventLog.js'

for (const followups of [2, 8, 40]) {
  test(`heuristic compaction preserves multi-file work, failure and user constraints after ${followups} follow-ups`, async () => {
    const task = 'Repair checkout; preserve notes.md and existing callers.'
    const threadLog = createThreadEventLog(), sessionLog = createSessionEventLog()
    const turnId = startTurn(threadLog, { task, model: 'test-model', provider: 'deepseek', projectRoot: '/tmp', policyPreset: 'chat' })
    const conversation: ChatMessage[] = [{ role: 'system', content: 'Current host policy' }]
    const add = (user: string, assistant: string) => {
      recordUserMessage(threadLog, turnId, user); recordAssistantMessage(threadLog, turnId, assistant)
      conversation.push({ role: 'user', content: user }, { role: 'assistant', content: assistant })
    }
    add(task, `Observed rounding regression in tests/cart.test.js after changing src/cost.js and src/cart.js. ${'x'.repeat(72_000)}`)
    for (let index = 0; index < followups; index++) add(`Inspect helper ${index}`, `Read helper${index}.ts ${'detail '.repeat(25)}`)
    const host: ChatEngineCompactionHost = {
      conversation, compactionManager: new CompactionManager([new HeuristicTruncationStrategy(2)]),
      options: { task, model: 'test-model' }, limits: { maxEstimatedTokens: 16_384 },
      abortSignal: new AbortController().signal, writeCount: 2, turnIndex: followups,
      toolCallLog: [
        { tool: 'apply_patch', target: 'src/cost.js', mutation_paths: ['src/cost.js', 'src/cart.js'], effect_status: 'confirmed_change' },
        { tool: 'run_command', target: 'setup command', effect_status: 'confirmed_change' },
        ...Array.from({ length: followups }, (_, index) => ({ tool: 'file_read', target: `helper${index}.ts` })),
      ],
      lastVerifierReceipt: { command: 'npm test', exit_code: 1 },
      workingState: { failureSurface: {
        kind: 'TEST_FAILURE', causality: 'unknown', errorSignature: 'rounding-regression',
        failingTests: ['rounding regression'], failingFiles: ['tests/cart.test.js'], exitCode: 1,
        changedSincePrevious: true, evidenceRefs: ['observation:failed-test'],
      } },
      progress: { receipts: [], consecutiveNoProgress: 0 }, threadLog, sessionLog, turnId,
      shouldUseTextTools: () => false, compactHeuristic: () => { throw new Error('Unexpected second fallback') },
      checkpoint: async () => {}, reserveTokens: 0, textToolsReserve: 0, forceCompaction: true,
      resolveModel: () => 'test-model', shouldCompactByTokens: () => true, estimateTokens,
    }
    const result = await runChatEngineCompaction(host)
    assert.equal(result?.commit?.status, 'committed')
    assert.deepEqual(result.commit.capsule.changedPaths, ['src/cost.js', 'src/cart.js'])
    assert.ok(result.commit.capsule.unresolvedFailures.some(failure => failure.includes('tests/cart.test.js')))
    assert.equal(result.commit.capsule.verifierSummary, 'npm test→1')
    assert.equal(result.commit.capsule.verifierFreshness, 'unbound')
    const rebuilt = rebuildProviderMessagesFromEvents(threadLog, { systemPrompt: 'Current host policy' })
    const text = rebuilt.map(message => message.content).join('\n')
    for (const fact of ['notes.md', 'src/cost.js', 'src/cart.js', 'tests/cart.test.js', 'rounding regression', 'npm test']) assert.ok(text.includes(fact), fact)
    const summary = host.conversation.find(message => message.name === 'compaction_summary')
    assert.equal(summary?.role, 'assistant')
    assert.equal(summary?.authoritative, false)
  })
}

test('heuristic advisory context survives a later compaction without becoming authority', async () => {
  const strategy = new HeuristicTruncationStrategy(2)
  const first = await strategy.compact([
    { role: 'system', content: 'Host policy' },
    { role: 'user', content: 'Preserve protected-notes.md.' },
    { role: 'assistant', content: 'Hypothesis: rounding behavior needs inspection; this is unverified.' },
    ...Array.from({ length: 10 }, (_, i): ChatMessage => ({ role: i % 2 ? 'assistant' : 'user', content: `Follow-up ${i} ${'detail '.repeat(20)}` })),
  ], { model: 'test-model', maxTokens: 4096 })
  const second = await strategy.compact([...first,
    ...Array.from({ length: 10 }, (_, i): ChatMessage => ({ role: i % 2 ? 'assistant' : 'user', content: `Later ${i}` })),
  ], { model: 'test-model', maxTokens: 4096 })
  const summary = second.find(message => message.name === 'compaction_summary')
  assert.match(summary?.content ?? '', /protected-notes\.md/)
  assert.match(summary?.content ?? '', /rounding behavior/)
  assert.equal(summary?.authoritative, false)
})
