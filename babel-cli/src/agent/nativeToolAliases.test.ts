import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeModelToolName, normalizeNativeToolArguments } from './canonicalToolMapping.js'
import { parseChatTurn, ChatTurnParseError } from './chatToolDefinitions.js'
import { nativeToolUseToChatAction } from './chatEngineSupport.js'

test('common provider tool spellings normalize to one canonical vocabulary', () => {
  for (const [raw, canonical] of [
    ['bash', 'run_command'],
    ['terminal', 'run_command'],
    ['edit_file', 'str_replace'],
    ['read', 'read_file'],
    ['view', 'read_file'],
    ['search_files', 'grep'],
    ['find_files', 'glob'],
    ['create_file', 'write_file'],
    ['apply_diff', 'apply_patch'],
    ['ls', 'list_dir'],
  ] as const) assert.equal(normalizeModelToolName(raw), canonical, raw)
})

test('native tool argument aliases translate without inventing missing required values', () => {
  assert.deepEqual(
    nativeToolUseToChatAction('bash', { cmd: 'npm test', workdir: 'packages/app' }),
    { type: 'run_command', command: 'npm test', cwd: 'packages/app' },
  )
  assert.deepEqual(
    nativeToolUseToChatAction('edit_file', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }),
    { type: 'str_replace', file_path: 'src/a.ts', old_str: 'a', new_str: 'b' },
  )
  assert.deepEqual(
    nativeToolUseToChatAction('read', { file_path: 'src/a.ts' }),
    { type: 'read_file', path: 'src/a.ts' },
  )
  assert.deepEqual(
    nativeToolUseToChatAction('write', { file_path: 'src/a.ts', contents: 'next\n' }),
    { type: 'write_file', path: 'src/a.ts', content: 'next\n' },
  )
  assert.deepEqual(
    nativeToolUseToChatAction('apply_patch', { input: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n' }),
    { type: 'apply_patch', patch: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n' },
  )
  assert.deepEqual(
    nativeToolUseToChatAction('grep', { query: 'export', path: 'src' }),
    { type: 'grep', pattern: 'export', path: 'src' },
  )
  assert.deepEqual(
    nativeToolUseToChatAction('read_range', { path: 'src/a.ts', start: 2, end: 4 }),
    { type: 'read_range', file_path: 'src/a.ts', start_line: 2, end_line: 4 },
  )
  assert.throws(() => nativeToolUseToChatAction('bash', {}), /command/)
  assert.throws(() => nativeToolUseToChatAction('unrecognized_tool', { anything: true }), /type|invalid/)
  assert.deepEqual(normalizeNativeToolArguments('read_file', { path: 'exact.ts', file_path: 'ignored.ts' }), {
    path: 'exact.ts',
    file_path: 'ignored.ts',
  })
})

test('legacy JSON chat turns accept the same provider aliases and still reject malformed turns', () => {
  const turn = parseChatTurn(JSON.stringify({
    type: 'tool_calls',
    actions: [
      { type: 'bash', cmd: 'npm test' },
      { type: 'edit_file', file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
    ],
  }))
  assert.deepEqual(turn, {
    type: 'tool_calls',
    actions: [
      { type: 'run_command', command: 'npm test' },
      { type: 'str_replace', file_path: 'src/a.ts', old_str: 'a', new_str: 'b' },
    ],
  })
  assert.throws(() => parseChatTurn(JSON.stringify({
    type: 'tool_calls', actions: [{ type: 'bash' }],
  })), ChatTurnParseError)
})
