import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { appendThreadEvent, createThreadEventLog, endTurn, recordAssistantMessage, startTurn } from '../agent/threadEventLog.js';
import type { HistoryCellRecord } from '../ui/historyCells/types.js';
import type { ReplContext } from './context.js';

import {
  chatMessagesToInteractiveTurns,
  hydrateReplTurnsFromCells,
  hydrateReplTurnsFromChatTranscript,
  parseChatTranscriptFile,
  projectResumeHistoryCells,
  recoveredTerminalFromTruth,
} from './chatTranscriptHydration.js';
import { BabelRepl } from './BabelRepl.js';
import { renderChatTranscript } from '../ui/chatPanel.js';
import { stripAnsi } from '../ui/theme.js';

const sampleTranscript = [
  { role: 'system', content: 'You are a helpful coding assistant.' },
  { role: 'user', content: 'What is in this repository?' },
  {
    role: 'assistant',
    content: 'Let me explore the repository structure.',
    name: 'tool_calls',
  },
  { role: 'tool', content: 'src/\npackage.json\nREADME.md' },
  {
    role: 'assistant',
    content: 'This repository contains source code in src/, a package.json, and a README.',
  },
  { role: 'user', content: 'Show me the main entry point.' },
  { role: 'assistant', content: 'The main entry point is src/index.ts.' },
];

test('cell hydration projects the settled answer only onto the matching final exchange', () => {
  const log = createThreadEventLog('fixture-thread');
  const prompt = 'Same request in two turns';
  const start = (submissionIndex: number) => startTurn(log, {
    task: prompt, submissionIndex, model: 'fixture', provider: 'fixture', projectRoot: null,
    executionScope: { kind: 'conversation' }, policyPreset: 'read_only',
  });
  const prior = start(1);
  endTurn(log, prior, 'NO_CHANGE_REQUIRED', 'completed', undefined, { kind: 'answer', content: 'Older archived reply' });
  const current = start(2);
  appendThreadEvent(log, { kind: 'user_message', turn_id: current, content: 'Copied request', context_copy: true });
  recordAssistantMessage(log, current, 'No tests ran');
  endTurn(log, current, 'UNVERIFIED_PATCH', 'completed', undefined, { kind: 'answer', content: 'Settled reply' });

  const cell = (kind: 'user_message' | 'assistant_message', turn_id: number, message: string): HistoryCellRecord => ({
    schema_version: 1, kind, cell_id: `${kind}-${turn_id}`, lifecycle: 'committed', revision: 0,
    thread_id: log.thread_id, turn_id,
    ts: '2026-01-01T00:00:00Z', payload: { message },
  });
  const first = cell('user_message', 1, prompt);
  const latest = cell('user_message', 2, prompt);
  const { thread_id: _threadId, turn_id: _turnId, ...legacy } = latest;
  const records = [first, latest];
  const streamed = cell('assistant_message', 2, 'No tests ran');
  const { thread_id: _assistantThread, turn_id: _assistantTurn, ...legacyAssistant } = streamed;
  const unrelated = cell('assistant_message', 2, 'Other narration');
  const cases = [
    { records, turnId: current, answers: ['Settled reply'] },
    { records, turnId: prior, answers: [] },
    { records: records.slice(1), turnId: current, answers: [] },
    { records: [first, { ...latest, thread_id: 'foreign-thread' }], turnId: current, answers: [] },
    { records: [first, legacy], turnId: current, answers: [] },
    { records: [first, { ...latest, turn_id: 3 }], turnId: current, answers: [] },
    { records: [...records, streamed], turnId: current, answers: ['Settled reply'] },
    { records: [...records, { ...streamed, thread_id: 'foreign-thread' }], turnId: current, answers: ['No tests ran'] },
    { records: [...records, { ...streamed, turn_id: 1 }], turnId: current, answers: ['No tests ran'] },
    { records: [...records, legacyAssistant], turnId: current, answers: ['No tests ran'] },
    { records: [...records, unrelated], turnId: current, answers: ['Other narration'] },
    { records: [first, { ...latest, thread_id: 'foreign-thread' }, streamed], turnId: current, answers: ['No tests ran'] },
    {
      records: [first, cell('assistant_message', 1, 'Older report'), latest, streamed],
      turnId: current,
      answers: ['Older report', 'Settled reply'],
    },
    {
      records: [...records, { ...cell('assistant_message', 2, 'Provisional reply'), lifecycle: 'active' as const }],
      turnId: current,
      answers: ['Settled reply'],
    },
    { records: [...records, cell('assistant_message', 2, 'Settled reply')], turnId: current, answers: ['Settled reply'] },
  ];
  for (const fixture of cases) {
    const ctx = { state: {} } as ReplContext;
    const before = structuredClone(fixture.records);
    const displayRecords = projectResumeHistoryCells(fixture.records, { log, turnId: fixture.turnId });
    hydrateReplTurnsFromCells(ctx, displayRecords, {
      terminal: { outcome: 'UNVERIFIED_PATCH', finished: true },
    });
    assert.deepEqual(fixture.records, before);
    assert.deepEqual(ctx.turns.filter(turn => turn.role === 'assistant').map(turn => turn.answer), fixture.answers);
    assert.equal(ctx.state.lastRunUserStatus, 'not_verified');
  }
});

test('chatMessagesToInteractiveTurns maps user/assistant exchanges and skips tool rows', () => {
  const turns = chatMessagesToInteractiveTurns(sampleTranscript as any, {
    targetRoot: '/tmp/project',
    workspaceRoot: '/tmp',
  });

  assert.equal(turns.length, 4);
  assert.equal(turns[0]?.role, 'user');
  assert.equal(turns[0]?.input, 'What is in this repository?');
  assert.equal(
    turns[1]?.answer,
    'This repository contains source code in src/, a package.json, and a README.',
  );
  assert.equal(turns[2]?.role, 'user');
  assert.equal(turns[2]?.input, 'Show me the main entry point.');
  assert.equal(turns[3]?.answer, 'The main entry point is src/index.ts.');
});

test('parseChatTranscriptFile reads JSONL transcript', () => {
  const dir = mkdtempSync(join(tmpdir(), 'babel-transcript-'));
  const path = join(dir, 'transcript.jsonl');
  writeFileSync(path, sampleTranscript.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf-8');
  try {
    const messages = parseChatTranscriptFile(path);
    assert.equal(messages.length, sampleTranscript.length);
    assert.equal(messages[1]?.role, 'user');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hydrateReplTurnsFromChatTranscript populates ctx.turns for /chat', () => {
  const dir = mkdtempSync(join(tmpdir(), 'babel-hydrate-'));
  const transcriptPath = join(dir, 'transcript.jsonl');
  writeFileSync(
    transcriptPath,
    sampleTranscript.map((m) => JSON.stringify(m)).join('\n') + '\n',
    'utf-8',
  );

  const ctx = Object.create(BabelRepl.prototype) as {
    turns: unknown[];
    turnCounter: number;
    lastAssistantAnswer: string | null;
    lastAssistantNext: string | null;
    lastAssistantStatus: string | null;
    lastResolvedTask: string | null;
    lastRunDir: string | null;
    state: { lastRunUserStatus: string };
    saveSessionState: () => void;
  };
  ctx.turns = [];
  ctx.turnCounter = 0;
  ctx.lastAssistantAnswer = null;
  ctx.lastAssistantNext = null;
  ctx.lastAssistantStatus = null;
  ctx.lastResolvedTask = null;
  ctx.lastRunDir = null;
  ctx.state = { lastRunUserStatus: 'ready' };
  ctx.saveSessionState = () => undefined;

  try {
    const { turnCount, exchangeCount } = hydrateReplTurnsFromChatTranscript(ctx as any, {
      sessionId: 'demo-session',
      transcriptPath,
      targetRoot: '/tmp/project',
      workspaceRoot: '/tmp',
    });

    assert.equal(turnCount, 4);
    assert.equal(exchangeCount, 2);
    assert.equal(ctx.turnCounter, 4);
    assert.equal(ctx.lastAssistantAnswer, 'The main entry point is src/index.ts.');

    const rendered = stripAnsi(renderChatTranscript(ctx.turns as any));
    assert.match(rendered, /What is in this repository/);
    assert.match(rendered, /main entry point is src\/index\.ts/);
    assert.doesNotMatch(rendered, /No chat turns recorded yet/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BL-14: an unfinished selected turn never hydrates as complete from older prose', () => {
  const dir = mkdtempSync(join(tmpdir(), 'babel-hydrate-interrupted-'));
  const transcriptPath = join(dir, 'transcript.jsonl');
  writeFileSync(
    transcriptPath,
    sampleTranscript.map((m) => JSON.stringify(m)).join('\n') + '\n',
    'utf-8',
  );

  const ctx = Object.create(BabelRepl.prototype) as {
    turns: unknown[];
    turnCounter: number;
    lastAssistantAnswer: string | null;
    lastAssistantNext: string | null;
    lastAssistantStatus: string | null;
    lastResolvedTask: string | null;
    lastRunDir: string | null;
    state: { lastRunUserStatus: string };
    saveSessionState: () => void;
  };
  ctx.turns = [];
  ctx.turnCounter = 0;
  ctx.lastAssistantAnswer = null;
  ctx.lastAssistantNext = null;
  ctx.lastAssistantStatus = null;
  ctx.lastResolvedTask = null;
  ctx.lastRunDir = null;
  ctx.state = { lastRunUserStatus: 'ready' };
  ctx.saveSessionState = () => undefined;

  try {
    hydrateReplTurnsFromChatTranscript(ctx as any, {
      sessionId: 'interrupted-session',
      transcriptPath,
      targetRoot: '/tmp/project',
      workspaceRoot: '/tmp',
      terminal: { status: 'INTERRUPTED', finished: false, turn_state: 'active' },
    });

    // History remains visible, but the selected turn did not settle.
    assert.equal(ctx.lastAssistantStatus, 'not_verified');
    assert.equal(ctx.state.lastRunUserStatus, 'not_verified');
    assert.notEqual(ctx.lastAssistantStatus, 'complete');
    assert.equal(ctx.lastAssistantAnswer, 'The main entry point is src/index.ts.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BL-14: the TUI terminal projection preserves the unfinished signal', () => {
  const projected = recoveredTerminalFromTruth({
    outcome: null,
    status: 'INTERRUPTED',
    finished: false,
    turn_state: 'active',
  });
  assert.deepEqual(projected, {
    status: 'INTERRUPTED',
    finished: false,
    turn_state: 'active',
  });
});

test('BL-14: a journal-less legacy session keeps transcript-only hydration', () => {
  assert.equal(
    recoveredTerminalFromTruth({
      outcome: null,
      status: null,
      finished: false,
      turn_state: 'none',
    }),
    undefined,
  );

  const dir = mkdtempSync(join(tmpdir(), 'babel-hydrate-legacy-'));
  const transcriptPath = join(dir, 'transcript.jsonl');
  writeFileSync(
    transcriptPath,
    sampleTranscript.map((m) => JSON.stringify(m)).join('\n') + '\n',
    'utf-8',
  );
  const ctx = Object.create(BabelRepl.prototype) as any;
  ctx.turns = [];
  ctx.turnCounter = 0;
  ctx.lastAssistantAnswer = null;
  ctx.lastAssistantNext = null;
  ctx.lastAssistantStatus = null;
  ctx.lastResolvedTask = null;
  ctx.lastRunDir = null;
  ctx.state = { lastRunUserStatus: 'ready' };
  ctx.saveSessionState = () => undefined;
  try {
    hydrateReplTurnsFromChatTranscript(ctx, {
      sessionId: 'legacy-session',
      transcriptPath,
      targetRoot: '/tmp/project',
      workspaceRoot: '/tmp',
    });
    assert.equal(ctx.lastAssistantStatus, 'complete');
    assert.equal(ctx.state.lastRunUserStatus, 'complete');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
