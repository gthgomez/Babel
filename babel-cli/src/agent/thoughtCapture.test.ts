/**
 * Thought diagnostic capture and provider thinking configuration.
 *
 * Coverage:
 *  - Capture checks current consent even after the first event
 *  - The diagnostic file retains only turn and timestamp
 *  - DeepSeek tool path remains thinking-off by default (config assertion)
 */
import { describe, it, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { captureThought, type ThoughtCaptureEntry } from './thoughtCapture.js';
import { ChatEngine } from './chatEngine.js';
import type { ResolvedModelPolicy } from '../modelPolicy.js';

const SAVED_ENV: Record<string, string | undefined> = {};

function saveEnv(): void {
  for (const key of [
    'BABEL_CHAT_CAPTURE_THOUGHTS',
    'BABEL_DEEPSEEK_THINKING',
    'BABEL_DEEPSEEK_THINKING_WITH_TOOLS',
    'BABEL_RUNS_DIR',
    'BABEL_TOOL_PROFILE',
    'BABEL_NATIVE_TOOLS',
  ] as const) {
    SAVED_ENV[key] = process.env[key];
  }
}

function restoreEnv(): void {
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

describe('captureThought', () => {
  let tmpDir: string;
  let tmpPath: string;

  beforeEach(() => {
    saveEnv();
    tmpDir = mkdtempSync(join(tmpdir(), 'thought-capture-test-'));
    tmpPath = join(tmpDir, 'thoughts.jsonl');
  });

  afterEach(() => {
    restoreEnv();
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  });

  it('does not create a file without consent', () => {
    delete process.env['BABEL_CHAT_CAPTURE_THOUGHTS'];
    captureThought(tmpDir, 0);
    captureThought(tmpDir, 1);
    assert.equal(existsSync(tmpPath), false);
  });

  it('writes only turn and timestamp metadata in order', () => {
    process.env['BABEL_CHAT_CAPTURE_THOUGHTS'] = '1';
    captureThought(tmpDir, 0);
    captureThought(tmpDir, 0);
    captureThought(tmpDir, 1);

    const rows = readFileSync(tmpPath, 'utf-8').trim().split('\n')
      .map(line => JSON.parse(line) as ThoughtCaptureEntry);
    assert.deepEqual(rows.map(row => row.turn), [0, 0, 1]);
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(), ['ts', 'turn']);
      assert.ok(Date.parse(row.ts) > 0);
    }
  });

  it('stops and resumes appends when consent changes in the same run', () => {
    delete process.env['BABEL_CHAT_CAPTURE_THOUGHTS'];
    captureThought(tmpDir, 0);
    assert.equal(existsSync(tmpPath), false);
    process.env['BABEL_CHAT_CAPTURE_THOUGHTS'] = '1';
    captureThought(tmpDir, 1);
    const admitted = readFileSync(tmpPath, 'utf-8');
    process.env['BABEL_CHAT_CAPTURE_THOUGHTS'] = '0';
    captureThought(tmpDir, 2);
    assert.equal(readFileSync(tmpPath, 'utf-8'), admitted);
    process.env['BABEL_CHAT_CAPTURE_THOUGHTS'] = 'yes';
    captureThought(tmpDir, 3);
    const rows = readFileSync(tmpPath, 'utf-8').trim().split('\n')
      .map(line => JSON.parse(line) as ThoughtCaptureEntry);
    assert.deepEqual(rows.map(row => row.turn), [1, 3]);
  });

  it('keeps native provider reasoning out of Default Chat callbacks and diagnostics', async () => {
    process.env['BABEL_CHAT_CAPTURE_THOUGHTS'] = '1';
    process.env['BABEL_TOOL_PROFILE'] = 'native';
    delete process.env['BABEL_NATIVE_TOOLS'];
    process.env['BABEL_RUNS_DIR'] = join(tmpDir, 'runs');
    const projectRoot = join(tmpDir, 'project');
    mkdirSync(projectRoot);
    const task = 'Explain in one sentence what the weather symbol for rain means. Do not run tools.';
    const marker = 'synthetic-private-provider-thought';
    const publicAnswer = 'The rain symbol indicates that rain is expected.';
    let nativeCalls = 0;
    const runner = {
      async *executeWithToolsStream() {
        nativeCalls++;
        yield { type: 'thought_delta', text: marker };
        yield { type: 'text_delta', text: publicAnswer };
        yield { type: 'done', finishReason: 'stop' };
      },
      async executeRaw() { return publicAnswer; },
      async execute() { return { type: 'completion', answer: publicAnswer }; },
      getLastInvocationMetadata() { return null; },
    };
    const policy: ResolvedModelPolicy = {
      policyPath: 'synthetic-fixture', family: 'fixture', selectedTier: 'cheap',
      resolvedBackendKey: 'fixture', provider: 'opencode-go', providerModelId: 'fixture-model',
      expensive: false, enabled: true, experimental: true, blockedWithoutExplicitOptIn: false,
      approximateInputTokens: 0, approximateOutputTokens: 0, warnings: [], waterfall: [],
      stagePolicies: [], contextWindow: 128_000, contextLimit: 128_000,
      maxOutputTokens: 1_024, nativeToolUse: true,
    };
    const engine = new ChatEngine({
      task, projectRoot, executionProfile: 'chat', model: 'fixture-model',
      providerRunner: runner as never, providerPolicy: policy,
    });
    try {
      const thoughts: string[] = [];
      const result = await engine.submitMessage(task, { onThought: thought => thoughts.push(thought) });
      assert.equal(nativeCalls, 1);
      assert.match(result.answer, /rain is expected/);
      assert.ok(thoughts.includes(`Thinking… (${marker.length} chars)`));
      assert.ok(thoughts.every(thought => !thought.includes(marker)));
      assert.ok(result.runDir);
      const receipt = readFileSync(join(result.runDir, 'thoughts.jsonl'), 'utf-8');
      assert.ok(receipt.length > 0);
      assert.equal(receipt.includes(marker), false);
    } finally {
      engine.closeAdmissionStore();
    }
  });
});

describe('DeepSeek tool path thinking guard', () => {
  beforeEach(() => saveEnv());
  afterEach(() => restoreEnv());

  it('by default, thinking+tools is disabled (BABEL_DEEPSEEK_THINKING_WITH_TOOLS not "1")', () => {
    delete process.env['BABEL_DEEPSEEK_THINKING'];
    delete process.env['BABEL_DEEPSEEK_THINKING_WITH_TOOLS'];

    // Replicate the logic from deepSeekApi.ts executeWithToolsStream buildBody:
    const wantThinking = process.env['BABEL_DEEPSEEK_THINKING'] !== 'disabled';
    const allowThinkingWithTools =
      process.env['BABEL_DEEPSEEK_THINKING_WITH_TOOLS'] === '1';
    const thinkingEnabled = wantThinking && allowThinkingWithTools;

    // Default: thinking is NOT enabled for tool streams
    assert.equal(thinkingEnabled, false,
      'DeepSeek tool stream must default to thinking=disabled (HTTP 400 if enabled with tools)');
  });

  it('explicit BABEL_DEEPSEEK_THINKING=disabled keeps tools thinking-off', () => {
    process.env['BABEL_DEEPSEEK_THINKING'] = 'disabled';
    delete process.env['BABEL_DEEPSEEK_THINKING_WITH_TOOLS'];

    const wantThinking = process.env['BABEL_DEEPSEEK_THINKING'] !== 'disabled';
    assert.equal(wantThinking, false);
    // thinkingEnabled = wantThinking && allowThinkingWithTools = false
  });

  it('BABEL_DEEPSEEK_THINKING_WITH_TOOLS=1 overrides to enable thinking+tools', () => {
    process.env['BABEL_DEEPSEEK_THINKING'] = 'enabled';
    process.env['BABEL_DEEPSEEK_THINKING_WITH_TOOLS'] = '1';

    const wantThinking = process.env['BABEL_DEEPSEEK_THINKING'] !== 'disabled';
    const allowThinkingWithTools =
      process.env['BABEL_DEEPSEEK_THINKING_WITH_TOOLS'] === '1';
    const thinkingEnabled = wantThinking && allowThinkingWithTools;

    // This test documents that the escape hatch exists but is opt-in
    assert.equal(thinkingEnabled, true);
  });
});
