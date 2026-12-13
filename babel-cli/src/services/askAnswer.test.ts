import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { applyAskGroundingReview, buildAskPrompt, runAskAnswerPath } from './askAnswer.js';
import type { AskAnswer } from '../schemas/agentContracts.js';

function makeExampleBrowserGameFixture(): { root: string; workspace: string; target: string } {
  const root = mkdtempSync(join(tmpdir(), 'babel-ask-target-'));
  const workspace = join(root, 'example_game_suite');
  const target = join(workspace, 'exampleBrowserGame');
  mkdirSync(target, { recursive: true });
  writeFileSync(
    join(target, 'README.md'),
    '# exampleBrowserGame\n\nA roguelike extraction prototype built for Godot.\n',
    'utf-8',
  );
  writeFileSync(
    join(target, 'PROJECT_CONTEXT.md'),
    'ExampleBrowserGame is the active child game project.\n',
    'utf-8',
  );
  writeFileSync(join(target, 'AGENTS.md'), 'Prefer target-local evidence.\n', 'utf-8');
  writeFileSync(join(target, 'package.json'), '{"name":"example-browser-game"}\n', 'utf-8');
  return { root, workspace, target };
}

function streamingChatResponse(content: string): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              model: 'deepseek/deepseek-v4-flash-0731',
              choices: [{ delta: { content } }],
            })}\n`,
          ),
        );
        controller.enqueue(encoder.encode(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n`,
        ));
        controller.enqueue(encoder.encode('data: [DONE]\n'));
        controller.close();
      },
    }),
    { status: 200 },
  );
}

test('an existing project does not validate invented workbook totals', t => {
  const fixture = makeExampleBrowserGameFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))
  const answer: AskAnswer = { schema_version: 1, status: 'ANSWER_READY', summary: 'Revenue',
    answer: 'sales.xlsx contains a total of 999 dollars.', facts: ['Revenue is 999 dollars.'],
    assumptions: [], evidence: [], next: [] }
  const result = applyAskGroundingReview(answer, { task: 'Calculate the total in sales.xlsx.', projectRoot: fixture.target })
  assert.equal(result.review.status, 'unverified')
  assert.equal(result.review.local_evidence_count, 0)
  assert.equal(result.answer.answer, answer.answer, 'the review must not fabricate a corrected total')
})

test('ask prompt includes target-local evidence and shallow listing', async () => {
  const fixture = makeExampleBrowserGameFixture();
  try {
    const prompt = await buildAskPrompt({
      task: 'what is exampleBrowserGame?',
      project: 'example_game_suite',
      projectRoot: fixture.target,
      workspaceRoot: fixture.workspace,
    });

    assert.equal(prompt.includes(`Target: ${fixture.target}`), true);
    assert.match(prompt, /Workspace root:/);
    assert.match(prompt, /Prioritize target-local files/);
    assert.match(prompt, /## Shallow Directory Listing/);
    assert.match(prompt, /\[file\] README\.md/);
    assert.match(prompt, /## Target Name Evidence/);
    assert.match(prompt, /## README\.md/);
    assert.match(prompt, /roguelike extraction prototype/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('ask grounding review repairs unsupported absence claims using local target evidence', () => {
  const fixture = makeExampleBrowserGameFixture();
  try {
    const answer: AskAnswer = {
      schema_version: 1,
      status: 'ANSWER_READY',
      summary: 'exampleBrowserGame was not recognized',
      answer: 'exampleBrowserGame does not appear to be mentioned in the available project context.',
      facts: [],
      assumptions: ['exampleBrowserGame is absent from the current workspace.'],
      evidence: [],
      next: [],
    };

    const result = applyAskGroundingReview(answer, {
      task: 'what is exampleBrowserGame?',
      projectRoot: fixture.target,
      workspaceRoot: fixture.workspace,
    });

    assert.equal(result.review.status, 'repaired');
    assert.equal(result.review.contradiction, 'unsupported_absence_claim');
    assert.match(result.answer.answer, /exampleBrowserGame is a roguelike extraction prototype/);
    assert.match(result.answer.facts.join('\n'), /exampleBrowserGame exists at/);
    assert.doesNotMatch(result.answer.assumptions.join('\n'), /absent/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('default Ask connection drives discovery and receives the resulting file observation', async t => {
  const fixture = makeExampleBrowserGameFixture()
  const originalFetch = globalThis.fetch
  const model = 'qwen3:1.7b'
  const settings = {
    BABEL_STATE_DIR: fixture.root, BABEL_RUNS_DIR: join(fixture.root, 'runs'),
    BABEL_CONNECTION: 'local', BABEL_LITE_OFFLINE: '0', BABEL_OFFLINE: '0',
    BABEL_PIPELINE_V9_OFFLINE: '0',
  }
  const prior = Object.keys(settings).map(key => [key, process.env[key]] as const)
  t.after(() => {
    globalThis.fetch = originalFetch
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(fixture.root, { recursive: true, force: true })
  })
  Object.assign(process.env, settings)
  writeFileSync(join(fixture.root, 'preferences.json'), JSON.stringify({
    schemaVersion: 1,
    connections: { local: { id: 'local', provider: 'ollama', model, baseUrl: 'http://127.0.0.1:11434/v1' } },
    defaults: { connection: 'local', model, modelsByConnection: { local: model } },
  }))
  writeFileSync(join(fixture.target, 'rules.txt'), 'An empty stack scores seventeen points.')
  const requests: Array<{ model: string; messages: unknown[] }> = []
  globalThis.fetch = async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)))
    const output = requests.length === 1
      ? { actions: [{ type: 'read_file', path: 'rules.txt' }, { type: 'finish', summary: 'Located the rule.' }] }
      : { schema_version: 1, status: 'ANSWER_READY', summary: 'Scoring rule', answer: 'Seventeen points.',
          facts: [], assumptions: [], evidence: ['rules.txt'], next: [] }
    return Response.json({
      model, choices: [{ message: { role: 'assistant', content: JSON.stringify(output) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
    })
  }
  const result = await runAskAnswerPath({ task: 'How does scoring work?', projectRoot: fixture.target })
  assert.deepEqual(requests.map(request => request.model), [model, model])
  assert.match(JSON.stringify(requests[1]?.messages), /empty stack scores seventeen points/)
  assert.equal(result.answer.status, 'ANSWER_READY')
})

test('streamed ask retries non-streaming after schema failure without preserving partial chunks', async () => {
  const fixture = makeExampleBrowserGameFixture();
  const originalFetch = globalThis.fetch;
  const route = 'deepseek/deepseek-v4-flash-0731';
  const settings = {
    BABEL_STATE_DIR: fixture.root,
    BABEL_RUNS_DIR: join(fixture.root, 'runs'),
    BABEL_CONNECTION: 'fixture-router',
    BABEL_LITE_OFFLINE: '1',
    OPENROUTER_API_KEY: 'sk-test-router-key',
  };
  const priorSettings = Object.entries(settings).map(([key, value]) => {
    const previous = process.env[key];
    process.env[key] = value;
    return [key, previous] as const;
  });
  let calls = 0;
  let resetCalled = false;
  let streamedText = '';
  const requestBodies: Array<{ stream?: boolean; model?: string }> = [];
  try {
    writeFileSync(join(fixture.root, 'preferences.json'), JSON.stringify({
      schemaVersion: 1,
      connections: {
        'fixture-router': { id: 'fixture-router', provider: 'openrouter', apiKeyEnvVar: 'OPENROUTER_API_KEY' },
      },
    }));
    globalThis.fetch = (async (_input, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean; model?: string };
      requestBodies.push(body);
      if (calls === 1) {
        return streamingChatResponse(
          '{"schema_version":1,"status":"ANSWER_READY","summary":"partial","answer":"Partial',
        );
      }
      return new Response(
        JSON.stringify({
          model: route,
          choices: [
            {
              message: {
                content: JSON.stringify({
                  schema_version: 1,
                  status: 'ANSWER_READY',
                  summary: 'exampleBrowserGame is a game project.',
                  answer: 'exampleBrowserGame is a roguelike extraction prototype built for Godot.',
                  facts: ['README.md identifies exampleBrowserGame.'],
                  assumptions: [],
                  evidence: ['README.md'],
                  next: ['Run bl plan "inspect exampleBrowserGame architecture" for a deeper plan.'],
                }),
              },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 20,
            total_tokens: 120,
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const result = await runAskAnswerPath({
      task: 'what is exampleBrowserGame?',
      projectRoot: fixture.target,
      workspaceRoot: fixture.workspace,
      model: route,
      onChunk(chunk) {
        streamedText += chunk;
      },
      onStreamReset() {
        resetCalled = true;
        streamedText = '';
      },
    });

    assert.equal(calls, 2);
    assert.equal(requestBodies[0]?.stream, true);
    assert.equal(requestBodies[0]?.model, route);
    assert.equal(requestBodies[1]?.stream, false);
    assert.equal(resetCalled, true);
    assert.equal(streamedText, '');
    assert.match(result.answer.answer, /roguelike extraction prototype/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of priorSettings) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
