import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ChatEngine } from './chatEngine.js'
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js'
import { grantWorkspaceTrust, inspectWorkspaceTrust } from '../config/workspaceTrust.js'
import { attachSessionAdmissionStore } from '../interactive/execution/chatTransport.js'
import type { ResolvedModelPolicy } from '../modelPolicy.js'

// Synthetic OOXML workbook: one sheet, A2=7, B2=A2*2, cached value 14.
const workbook = Buffer.from('UEsDBBQAAAAIABh4jF0cdPw42AAAAPYBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbK2RvU4DMQzHX+WUtWpcGDqgXhfKCgy8gJvz9aLLl2K3XN++uVAYUIGFyUr+Hz9L3rydE3EzeRe4VYNIegBgM5BH1jFRKEofs0cpz3yAhGbEA8H9arUGE4NQkKXMHWq72VGPRyfN01S+2cbQqkyOVfP4YZxZrcKUnDUoRYdT6L5RlleCLsnq4cEmXhSDgpuEWfkZcM29nChn21Hzilme0RcXTA7eYx73MY7695IbW8a+t4a6aI6+RDSnTNjxQCTe6Tq1RxsWf/OrmaGOu39e5Kv/cw+o595eAFBLAwQUAAAACAAYeIxd/luGcooAAADwAAAACwAAAF9yZWxzLy5yZWxzjc8xDsIwDAXQq1Q+QF0YGFDaiaUr4gImddqqTRw5QZTbk7EgBkbrf70vmyuvlGcJaZpjqja/htTClHM8IyY7sadUS+RQEifqKZdTR4xkFxoZj01zQt0b0Jm9WfVDC9oPB6hur8j/2OLcbPki9uE55B8TX40ik46cW9hWfIoud5GlLihgZ/Djwe4NUEsDBBQAAAAIABh4jF1WGRphkQAAAOQAAAAPAAAAeGwvd29ya2Jvb2sueG1sjY8xDoMwDEWvEvkANXTogIClXThGSkwTQeLIDmqPXwRl72T//+X35fbNMj+ZZ/OJS9IOfCm5QdTRU7R64UxpSyaWaMsm5YWahaxTT1TigtequmG0IcFBaOQfBk9TGOnB4xoplQMitNgSOKkPWaFv9wb9TZNspA7uvKaiYHZvcB3UYKQJ2yKDqwH7Fs8zPD/rv1BLAwQUAAAACAAYeIxdtlSqz44AAADxAAAAGgAAAHhsL19yZWxzL3dvcmtib29rLnhtbC5yZWxzjc89DsIwDAXgq1Q5QN0yMKAmE0tXxAWi1G2iNj+yjYDbEzGgIjEwWX6WvicPF9yshJzYh8LNI26JtfIi5QTAzmO03OaCqV7mTNFKXWmBYt1qF4RD1x2B9oYyw95sxkkrGqdeNddnwX/sPM/B4Tm7W8QkPyrgnmlljygVtbSgaPWJGN6jb6uqwAzw9aF5AVBLAwQUAAAACAAYeIxdD22oeaUAAAD7AAAAGAAAAHhsL3dvcmtzaGVldHMvc2hlZXQxLnhtbE2P0QrCMAxFf2X00QfjiihIFpj6B35BmZ0rru1o4+bn225QfAgkJ/deElx8eMdBa66+dnSxEQPzdAGI3aCtins/aZc2vQ9WcRrDC+IUtHquJjuCPBxOYJVxgnBld8WKMPilCo2oE+1y09ai4kYYNxqnHxwSN5GQ6eY/jhGYEDKALlUylwRZEnI30xlh3mQrvWbaUyt3EqHPgvpYFFsQ/J0F5V/6AVBLAQIUAxQAAAAIABh4jF0cdPw42AAAAPYBAAATAAAAAAAAAAAAAACAAQAAAABbQ29udGVudF9UeXBlc10ueG1sUEsBAhQDFAAAAAgAGHiMXf5bhnKKAAAA8AAAAAsAAAAAAAAAAAAAAIABCQEAAF9yZWxzLy5yZWxzUEsBAhQDFAAAAAgAGHiMXVYZGmGRAAAA5AAAAA8AAAAAAAAAAAAAAIABvAEAAHhsL3dvcmtib29rLnhtbFBLAQIUAxQAAAAIABh4jF22VKrPjgAAAPEAAAAaAAAAAAAAAAAAAACAAXoCAAB4bC9fcmVscy93b3JrYm9vay54bWwucmVsc1BLAQIUAxQAAAAIABh4jF0Pbah5pQAAAPsAAAAYAAAAAAAAAAAAAACAAUADAAB4bC93b3Jrc2hlZXRzL3NoZWV0MS54bWxQSwUGAAAAAAUABQBFAQAAGwQAAAAA', 'base64')
const policy: ResolvedModelPolicy = {
  policyPath: 'fixture', family: 'fixture', selectedTier: 'cheap', resolvedBackendKey: 'fixture',
  provider: 'opencode-go', providerModelId: 'fixture-model', expensive: false, enabled: true,
  experimental: true, blockedWithoutExplicitOptIn: false, approximateInputTokens: 0, approximateOutputTokens: 0,
  warnings: [], waterfall: [], stagePolicies: [], contextWindow: 128000, contextLimit: 128000,
  maxOutputTokens: 1024, nativeToolUse: true,
}

for (const preexisting of [false, true]) test(`binary process output preserves workbook bytes and exclusive ownership: existing=${preexisting}`, { timeout: 30000 }, async t => {
  const base = mkdtempSync(join(tmpdir(), 'babel-binary-publication-'))
  const root = join(base, 'project')
  mkdirSync(root)
  const previous = process.env
  process.env = { ...previous, BABEL_RUNS_DIR: join(base, 'runs'), BABEL_STATE_DIR: join(base, 'state'),
    BABEL_EXECUTION_PROFILE: 'host_native', BABEL_BENCHMARK_MODE: '1', BABEL_BENCHMARK_AUTO_APPROVE: '1',
    BABEL_TOOL_PROFILE: 'native', BABEL_DRY_RUN: 'false', BABEL_CHAT_MAX_COST: 'unlimited', BABEL_DIFF_CRITIC: '0',
    BABEL_AUTONOMY_LEASE: JSON.stringify({ version: 2, leaseId: 'binary-output-fixture',
      scope: { repository: 'fixture', objective: 'copy workbook with an authorized process' },
      allowedCapabilities: ['run_arbitrary_code', 'run_local_command', 'edit_task_files', 'inspect_repository'] }) }
  let engine: ChatEngine | undefined
  t.after(() => { engine?.closeAdmissionStore(); process.env = previous; rmSync(base, { recursive: true, force: true }) })
  writeFileSync(join(root, 'input.xlsx'), workbook)
  const script = "import {readFileSync,writeFileSync,appendFileSync} from 'node:fs'; appendFileSync('starts.txt','1'); writeFileSync(process.argv[3],readFileSync(process.argv[2]));"
  writeFileSync(join(root, 'copy.mjs'), script)
  if (preexisting) writeFileSync(join(root, 'copy.xlsx'), 'user-owned destination')
  grantWorkspaceTrust(inspectWorkspaceTrust(root), process.env)
  const task = 'Run copy.mjs to create copy.xlsx from input.xlsx.'
  let requests = 0
  const runner = {
    async *executeWithToolsStream() {
      if (requests++ < 2) {
        yield { type: 'tool_use', id: 'copy-' + requests, name: 'run_command', input: { command: 'node copy.mjs input.xlsx copy.xlsx' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else { yield { type: 'text_delta', text: 'The command observation is available.' }; yield { type: 'done', finishReason: 'stop' } }
    },
    async executeRaw() { return JSON.stringify({ verdict: 'pass', confidence: 1, reasons: [] }) },
    getLastInvocationMetadata: () => null,
  }
  const choice = { profile: 'host_native', source: 'persisted', expectedBoundary: 'host' } as const
  engine = withExecutionPolicyChoice(choice, () => new ChatEngine({ task, projectRoot: root, model: 'fixture-model',
    providerRunner: runner as never, providerPolicy: policy, executionPolicy: choice, maxTurns: 4 }))
  attachSessionAdmissionStore(engine)
  const events = []
  for await (const event of engine.submitMessageStream(task)) events.push(event)
  assert.deepEqual(readFileSync(join(root, 'input.xlsx')), workbook, 'input bytes remain unchanged')
  assert.equal(readFileSync(join(root, 'copy.mjs'), 'utf8'), script)
  if (preexisting) {
    assert.equal(readFileSync(join(root, 'copy.xlsx'), 'utf8'), 'user-owned destination')
    assert.equal(existsSync(join(root, 'starts.txt')), false, 'a preexisting destination prevents launch')
  } else {
    assert.deepEqual(readFileSync(join(root, 'copy.xlsx')), workbook, 'binary publication is byte exact')
    assert.equal(readFileSync(join(root, 'starts.txt'), 'utf8'), '1', 'duplicate proposals do not rerun the process')
    assert.equal(engine.getParityRuntime().sessionEvents.events.some(e => e.kind === 'tool_completed' && e.exit_code === 0), true, JSON.stringify(events.at(-1)))
    const delivered = events.at(-1)
    assert.equal(delivered?.type === 'done' && delivered.delivery?.ready_for_review, true, JSON.stringify(delivered))
  }
  const terminal = events.at(-1)
  assert.notEqual(terminal?.type === 'done' && terminal.outcome, 'VERIFIED_COMPLETE', 'publishing a workbook does not prove its cells or formulas')
})
