import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeNativeToolArguments } from './canonicalToolMapping.js'
import { parseChatTurn, ChatTurnParseError } from './chatToolDefinitions.js'
import { nativeToolUseToChatAction } from './chatEngineSupport.js'

test('native tool argument aliases translate without inventing missing required values', () => {
  assert.deepEqual(
    nativeToolUseToChatAction('shell', { cmd: 'npm test', workdir: 'packages/app' }),
    { type: 'run_command', command: 'npm test', cwd: 'packages/app' },
  )
  assert.deepEqual(
    nativeToolUseToChatAction('replace', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }),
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
  assert.throws(() => nativeToolUseToChatAction('shell', {}), /command/)
  assert.throws(() => nativeToolUseToChatAction('unrecognized_tool', { anything: true }), /type|invalid/)
  assert.throws(() => normalizeNativeToolArguments('read_file', { path: 'a', file_path: 'b' }), /Conflicting/)
})

test('legacy JSON chat turns accept the same provider aliases and still reject malformed turns', () => {
  const turn = parseChatTurn(JSON.stringify({
    type: 'tool_calls',
    actions: [
      { type: 'shell', cmd: 'npm test' },
      { type: 'replace', file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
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
    type: 'tool_calls', actions: [{ type: 'shell' }],
  })), ChatTurnParseError)
})

test('native and JSON edits reject ambiguity in either order before dispatch', () => {
  const valid = { file_path: 'a.js', old_str: 'x', new_string: '' }
  for (const args of [
    { ...valid, replacement: 'y' }, { replacement: 'y', ...valid },
    { ...valid, new_str: 'y' }, { ...valid, path: 'other.js' },
    { filePath: 'b.js', ...valid }, { ...valid, filePath: 'b.js' },
    { newString: 'y', ...valid }, { ...valid, newString: 'y' },
    { ...valid, oldString: 'y' }, { ...valid, newStr: 'y' }, { ...valid, oldText: 'z' },
    { ...valid, old_string: 'y' }, { ...valid, file_path: '   ' },
    { file_path: 'a.js', old_str: 'x' }, { old_str: 'x', replacement: '' },
  ]) {
    assert.throws(() => nativeToolUseToChatAction('str_replace', args))
    assert.throws(() => parseChatTurn(JSON.stringify({
      type: 'tool_calls', actions: [{ type: 'str_replace', ...args }],
    })), ChatTurnParseError)
  }
  assert.deepEqual(nativeToolUseToChatAction('str_replace', { ...valid, replacement: '' }),
    { type: 'str_replace', file_path: 'a.js', old_str: 'x', new_str: '' })
  assert.throws(() => nativeToolUseToChatAction('write_file', { path: 'a.js', filePath: 'b.js', content: '' }))
  assert.deepEqual(nativeToolUseToChatAction('str_replace', { filePath: 'a.js', oldString: 'x', newString: '' }),
    { type: 'str_replace', file_path: 'a.js', old_str: 'x', new_str: '' })
  assert.deepEqual(nativeToolUseToChatAction('write_file', { path: 'a.js', content: '' }),
    { type: 'write_file', path: 'a.js', content: '' })
})
