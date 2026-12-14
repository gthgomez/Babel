import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseTextToolTurn,
  buildTextToolProtocolSection,
  TEXT_TOOL_ARGUMENT_SHAPES,
  TEXT_TOOL_NAMES,
  TEXT_TOOL_PROTOCOL_SECTION,
  isUnresolvedTextToolAttempt,
  buildTextToolProtocolRejectMessage,
} from './textToolParser.js';

test('text protocol manual documents every parser tool and its accepted fields', () => {
  assert.deepEqual(new Set(Object.keys(TEXT_TOOL_ARGUMENT_SHAPES)), TEXT_TOOL_NAMES);
  for (const [name, fields] of Object.entries(TEXT_TOOL_ARGUMENT_SHAPES)) {
    assert.ok(TEXT_TOOL_PROTOCOL_SECTION.includes(`- ${name}: ${fields}`));
  }
  assert.match(TEXT_TOOL_PROTOCOL_SECTION, /indent every value line by two spaces/);
  assert.match(TEXT_TOOL_PROTOCOL_SECTION, /quote arguments containing spaces/);
  assert.match(TEXT_TOOL_PROTOCOL_SECTION, /without a shell/);
});

test('documented text-tool shapes produce the corresponding supported actions', () => {
  const examples: Array<[string, string]> = [
    ['read_file', 'path: src/app.ts'],
    ['read_range', 'file_path: src/app.ts\nstart_line: 3001\nend_line: 3010'],
    ['read_artifact', 'artifact_id: 00000000-0000-0000-0000-000000000000\nquery: diagnostic'],
    ['write_file', 'path: src/app.ts\ncontent:\n  export const ok = true;'],
    ['str_replace', 'file_path: src/app.ts\nold_str: old\nnew_str: new'],
    ['grep', 'pattern: needle\npath: src/'],
    ['glob', 'pattern: **/*.ts'],
    ['run_command', 'command: node "scripts/test runner.mjs" --name "happy path"'],
    ['finish', ''],
  ];

  for (const [name, fields] of examples) {
    assert.ok(TEXT_TOOL_NAMES.has(name));
    const parsed = parseTextToolTurn(`[TOOL:${name}]${fields ? `\n${fields}` : ''}`);
    assert.equal(parsed.type, 'tool_calls', name);
    assert.equal(parsed.actions?.length, 1, name);
    assert.equal(parsed.actions?.[0]?.type, name, name);
  }
});

test('malformed decision control invalidates every sibling action in the text-tool batch', () => {
  const raw = [
    '[TOOL:request_user_decision]',
    'question: Which output format should the report use?',
    'options:',
    '  - JSON',
    'impact: This determines the generated file format.',
    '[TOOL:write_file]',
    'path: export.js',
    'content:',
    '  export const format = "json"',
  ].join('\n');
  const parsed = parseTextToolTurn(raw);
  assert.equal(parsed.type, 'completion');
  assert.equal(parsed.type === 'completion' && parsed.protocolError, 'malformed_decision_request');
  assert.equal(isUnresolvedTextToolAttempt(raw), true, 'invalid control cannot degrade to an executable sibling');
});

test('retired tools are no longer advertised or parsed into actions', () => {
  for (const name of ['think', 'ask', 'remember', 'recall', 'check', 'plan']) {
    assert.equal(TEXT_TOOL_NAMES.has(name), false, `${name} must not be advertised`);
    assert.equal(
      Object.prototype.hasOwnProperty.call(TEXT_TOOL_ARGUMENT_SHAPES, name),
      false,
      `${name} must not be documented`,
    );
    assert.doesNotMatch(TEXT_TOOL_PROTOCOL_SECTION, new RegExp(`- ${name}:`), name);
    const parsed = parseTextToolTurn(`[TOOL:${name}]\nkey: value`);
    assert.equal(parsed.type, 'completion', `${name} must not become an action`);
  }
});

test('multiline text fields preserve blank lines and additional indentation', () => {
  const parsed = parseTextToolTurn([
    '[TOOL:write_file]',
    'path: src/message.txt',
    'content:',
    '  first',
    '  ',
    '    indented third',
  ].join('\n'));
  assert.equal(parsed.type, 'tool_calls');
  assert.equal((parsed.actions?.[0] as any).content, 'first\n\n  indented third');
});

test('scoped text manual omits disallowed tools and irrelevant usage guidance', () => {
  const readOnly = buildTextToolProtocolSection(['read_file', 'grep']);
  assert.match(readOnly, /- read_file: path/);
  assert.match(readOnly, /- grep: pattern, path \(optional\)/);
  assert.doesNotMatch(readOnly, /write_file|str_replace|run_command|multi-line field|shell operators/);

  const writeOnly = buildTextToolProtocolSection(['write_file']);
  assert.match(writeOnly, /path, content \(multiline\)/);
  assert.match(writeOnly, /multi-line field/);
  assert.match(writeOnly, /\[TOOL:write_file\]/);
  assert.doesNotMatch(writeOnly, /\[TOOL:read_file\]|run_command|shell operators/);
});

test('scoped run_command manual reflects the read-only verifier constraint', () => {
  const unrestricted = buildTextToolProtocolSection(['read_file', 'run_command']);
  assert.doesNotMatch(unrestricted, /exact foreground commands/);

  const restricted = buildTextToolProtocolSection(
    ['read_file', 'run_command'],
    ['npm test', 'npm run typecheck'],
  );
  assert.match(restricted, /exact foreground commands/);
  assert.match(restricted, /`npm test`/);
  assert.match(restricted, /`npm run typecheck`/);
  assert.match(restricted, /Background and detached execution are not available/);
});

// ─── read_file ────────────────────────────────────────────────────────────────

test('parses [TOOL:read_file] with path', () => {
  const input = '[TOOL:read_file]\npath: src/auth.ts';
  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'tool_calls');
  assert.equal(result.actions?.length, 1);
  assert.equal(result.actions![0]!.type, 'read_file');
  assert.equal((result.actions![0] as any).path, 'src/auth.ts');
});

// ─── write_file ───────────────────────────────────────────────────────────────

test('parses [TOOL:write_file] with multi-line content', () => {
  const input = [
    '[TOOL:write_file]',
    'path: src/hello.ts',
    'content:',
    '  export function hello() {',
    '    return "world";',
    '  }',
  ].join('\n');

  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'tool_calls');
  assert.equal(result.actions?.length, 1);
  assert.equal(result.actions![0]!.type, 'write_file');
  assert.equal((result.actions![0] as any).path, 'src/hello.ts');
  assert.equal(
    (result.actions![0] as any).content,
    'export function hello() {\n  return "world";\n}',
  );
});

// ─── str_replace ──────────────────────────────────────────────────────────────

test('parses [TOOL:str_replace] with multi-line old_str and new_str', () => {
  const input = [
    '[TOOL:str_replace]',
    'file_path: src/auth.ts',
    'old_str:',
    '  if (token = null) {',
    '    return false;',
    '  }',
    'new_str:',
    '  if (token === null) {',
    '    return false;',
    '  }',
  ].join('\n');

  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'tool_calls');
  assert.equal(result.actions?.length, 1);
  assert.equal(result.actions![0]!.type, 'str_replace');
  assert.equal((result.actions![0] as any).file_path, 'src/auth.ts');
  assert.equal(
    (result.actions![0] as any).old_str,
    'if (token = null) {\n  return false;\n}',
  );
  assert.equal(
    (result.actions![0] as any).new_str,
    'if (token === null) {\n  return false;\n}',
  );
});

// ─── grep ─────────────────────────────────────────────────────────────────────

test('parses [TOOL:grep] with pattern and path', () => {
  const input = '[TOOL:grep]\npattern: isAuthenticated\npath: src/';
  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'tool_calls');
  assert.equal(result.actions?.length, 1);
  assert.equal(result.actions![0]!.type, 'grep');
  assert.equal((result.actions![0] as any).pattern, 'isAuthenticated');
  assert.equal((result.actions![0] as any).path, 'src/');
});

test('parses [TOOL:grep] without optional path', () => {
  const input = '[TOOL:grep]\npattern: TODO';
  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'tool_calls');
  assert.equal(result.actions![0]!.type, 'grep');
  assert.equal((result.actions![0] as any).pattern, 'TODO');
  assert.equal((result.actions![0] as any).path, undefined);
});

// ─── glob ─────────────────────────────────────────────────────────────────────

test('parses [TOOL:glob]', () => {
  const input = '[TOOL:glob]\npattern: **/*.test.ts';
  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'tool_calls');
  assert.equal(result.actions![0]!.type, 'glob');
  assert.equal((result.actions![0] as any).pattern, '**/*.test.ts');
});

// ─── run_command ──────────────────────────────────────────────────────────────

test('parses [TOOL:run_command]', () => {
  const input = '[TOOL:run_command]\ncommand: npm test';
  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'tool_calls');
  assert.equal(result.actions![0]!.type, 'run_command');
  assert.equal((result.actions![0] as any).command, 'npm test');
});

// ─── finish ───────────────────────────────────────────────────────────────────

test('parses [TOOL:finish] with no parameters', () => {
  const input = '[TOOL:finish]';
  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'tool_calls');
  assert.equal(result.actions![0]!.type, 'finish');
});

// ─── Multiple tools ───────────────────────────────────────────────────────────

test('parses multiple tool blocks in one turn', () => {
  const input = [
    '[TOOL:read_file]',
    'path: src/auth.ts',
    '',
    '[TOOL:grep]',
    'pattern: isAuthenticated',
    'path: src/',
    '',
    '[TOOL:finish]',
  ].join('\n');

  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'tool_calls');
  assert.equal(result.actions?.length, 3);
  assert.equal(result.actions![0]!.type, 'read_file');
  assert.equal(result.actions![1]!.type, 'grep');
  assert.equal(result.actions![2]!.type, 'finish');
});

// ─── ANSWER block ─────────────────────────────────────────────────────────────

test('parses [ANSWER] block as completion', () => {
  const input = [
    '[ANSWER]',
    'The bug was on line 42.',
    'Changed `=` to `===`.',
  ].join('\n');

  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'completion');
  assert.ok(result.answer?.includes('bug was on line 42'));
});

// ─── Lenient fallbacks ────────────────────────────────────────────────────────

test('plain text without any markers is treated as completion', () => {
  const input = 'The answer is 42.';
  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'completion');
  assert.equal(result.answer, 'The answer is 42.');
});

test('unknown tool name is ignored, text becomes completion', () => {
  const input = '[TOOL:unknown_tool]\nparam: value';
  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'completion');
});

test('empty text returns polite fallback', () => {
  const result = parseTextToolTurn('');

  assert.equal(result.type, 'completion');
  assert.ok(result.answer!.length > 0);
});

test('whitespace-only text returns polite fallback', () => {
  const result = parseTextToolTurn('   \n  \n  ');

  assert.equal(result.type, 'completion');
  assert.ok(result.answer!.length > 0);
});

// ─── Missing required params ──────────────────────────────────────────────────

test('a missing required field rejects the whole batch, including valid siblings', () => {
  const input = [
    '[TOOL:read_file]',
    'wrong_key: src/auth.ts',
    '',
    '[TOOL:grep]',
    'pattern: TODO',
  ].join('\n');

  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'completion')
  assert.equal(isUnresolvedTextToolAttempt(input), true)
});

// ─── Case insensitivity ───────────────────────────────────────────────────────

test('tool names are case-insensitive', () => {
  const input = '[TOOL:Read_File]\npath: src/foo.ts';
  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'tool_calls');
  assert.equal(result.actions![0]!.type, 'read_file');
});

test('parameter keys are case-insensitive', () => {
  const input = '[TOOL:read_file]\nPATH: src/foo.ts';
  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'tool_calls');
  assert.equal((result.actions![0] as any).path, 'src/foo.ts');
});

// ─── Preamble text before first tool ──────────────────────────────────────────

test('a marker embedded in a narrative is not a top-level tool request', () => {
  const input = [
    'I will read the file now.',
    '',
    '[TOOL:read_file]',
    'path: src/auth.ts',
  ].join('\n');

  const result = parseTextToolTurn(input);

  assert.deepEqual(result, { type: 'completion', answer: input })
  assert.equal(isUnresolvedTextToolAttempt(input), false)
});

// ─── Mixed tool and answer blocks ─────────────────────────────────────────────

test('mixed tool and answer blocks are ambiguous and cannot execute', () => {
  const input = [
    '[TOOL:read_file]',
    'path: src/auth.ts',
    '',
    '[ANSWER]',
    'Here is my analysis...',
  ].join('\n');

  const result = parseTextToolTurn(input);

  assert.equal(result.type, 'completion')
  assert.equal(isUnresolvedTextToolAttempt(input), true)
});

test('quoted, fenced, indented, and explicitly answered examples stay inert', () => {
  const call = '[TOOL:write_file]\npath: note.txt\ncontent: amber'
  for (const text of [
    'Example only:\n' + call,
    'Example only:\n~~~\n' + call + '\n~~~',
    '\x60\x60\x60text\n' + call + '\n\x60\x60\x60',
    '> ' + call.replaceAll('\n', '\n> '),
    '    ' + call.replaceAll('\n', '\n    '),
    '[ANSWER]\n' + call,
    '"' + call + '"',
  ]) {
    assert.equal(parseTextToolTurn(text).type, 'completion', text)
    assert.equal(isUnresolvedTextToolAttempt(text), false, text)
  }
})

test('a single emphasized inspection still needs one complete, standalone request', () => {
  for (const [name, fields] of [
    ['read_file', 'path: clock.js'], ['glob', 'pattern: **/*.js'], ['grep', 'pattern: counter'],
    ['read_range', 'file_path: clock.js\nstart_line: 1\nend_line: 2'],
  ]) {
    const header = '[TOOL:' + name + ']'
    const bare = parseTextToolTurn(header + '\n' + fields)
    assert.equal(bare.type, 'tool_calls')
    assert.deepEqual(parseTextToolTurn('**' + header + '**\r\n' + fields), bare)
  }
  const read = '**[TOOL:read_file]**\npath: clock.js'
  for (const text of [
    'For example:\n' + read, '  ' + read, '> ' + read, read + '\nHere is its content',
    read + '\n' + read, read + '\n[TOOL:run_command]\ncommand: npm test',
    '[TOOL:write_file]\npath: out\ncontent: x\n' + read,
    '**[TOOL:run_command]**\ncommand: npm test', '**[TOOL:write_file]**\npath: out\ncontent: x',
    '**[TOOL:read_file]\npath: clock.js', read + '\npath: duplicate',
  ]) assert.equal(parseTextToolTurn(text).type, 'completion', text)
})

test('a lone terminal Markdown delimiter does not discard an otherwise complete tool call', () => {
  const end = '\x60\x60\x60'
  for (const block of [
    '[TOOL:read_file]\npath: src/clock.js',
    '[TOOL:run_command]\ncommand: npm test',
    '[TOOL:glob]\npattern: **/*.js',
    '[TOOL:str_replace]\nfile_path: clock.js\nold_str: ticks - 1\nnew_str: ticks + 1',
    '[TOOL:write_file]\npath: note.md\ncontent:\n  hello\n  ',
  ]) {
    const expected = parseTextToolTurn(block)
    assert.equal(expected.type, 'tool_calls')
    assert.deepEqual(parseTextToolTurn(block + '\n' + end + '\n'), expected)
    assert.deepEqual(parseTextToolTurn((block + '\n' + end).replaceAll('\n', '\r\n')),
      parseTextToolTurn(block.replaceAll('\n', '\r\n')))
  }
  const literal = '[TOOL:write_file]\npath: a.md\ncontent:\n  text\n  ' + end
  const turn = parseTextToolTurn(literal)
  assert.equal(turn.type, 'tool_calls')
  if (turn.type === 'tool_calls') assert.deepEqual(turn.actions, [{ type: 'write_file', path: 'a.md', content: 'text\n' + end }])
})

test('a delimiter never rescues an example, malformed batch or ambiguous empty edit', () => {
  const end = '\x60\x60\x60'
  const call = '[TOOL:run_command]\ncommand: npm test'
  for (const rejected of [
    end + '\n' + call, 'Example:\n' + call, call + '\n' + end, call + '\ntrailing text',
    call + '\n' + call, call + '\n[TOOL:bad]', call + '\n  extra command',
    '[TOOL:write_file]\npath: a\ncontent:', '[TOOL:str_replace]\nfile_path: a\nold_str: old\nnew_str:',
    '[TOOL:str_replace]\nfile_path: a\nold_str: old', '[TOOL:request_user_decision]\nquestion: Do it?',
  ]) assert.equal(parseTextToolTurn(rejected + '\n' + end).type, 'completion', rejected)
})

test('an unknown, malformed, or duplicated field cannot authorize any sibling', () => {
  const valid = '[TOOL:write_file]\npath: note.txt\ncontent: amber'
  for (const invalid of [
    '[TOOL:bogus]\npath: note.txt',
    '[TOOL:read_file]\npath: first\nPATH: second',
    '[TOOL:read_file]\npath: x\nextra: ignored',
    '[TOOL:read_file]\npath: x\nunparsed trailing prose',
    '[TOOL:read_file]\npath: x\n[TOOL:',
    '[TOOL:write_file]\npath: x\ncontent:\n missing indentation',
    '[TOOL:str_replace]\nfile_path: note.txt\nold_str: violet',
    '[TOOL:str_replace]\nfile_path: note.txt\nold_str: violet\nnew_str:\n  ok\nbroken continuation',
    '[TOOL:run_command]\ncommand: echo hello\n  ignored second line',
  ]) {
    for (const text of [invalid, valid + '\n' + invalid, invalid + '\n' + valid]) {
      assert.equal(parseTextToolTurn(text).type, 'completion', text)
      assert.equal(isUnresolvedTextToolAttempt(text), true, text)
    }
  }
})

test('literal edit values round-trip including blank lines, tabs, spaces and tool-looking code', () => {
  for (const content of ['', '  green\n', '\n\n', 'a\r\nb\r\n', '\n  indented  \n\t\t\n  ', '[TOOL:finish]\n[ANSWER]\n']) {
    const literal = content.split('\n').map(line => '  ' + line).join('\n')
    assert.deepEqual(parseTextToolTurn('\n[TOOL:write_file]\npath: note.txt\ncontent:\n' + literal + '\n'), {
      type: 'tool_calls', actions: [{ type: 'write_file', path: 'note.txt', content }],
    })
    assert.deepEqual(parseTextToolTurn('[TOOL:str_replace]\nfile_path: note.txt\nold_str:   green  \nnew_str:\n' + literal), {
      type: 'tool_calls', actions: [{ type: 'str_replace', file_path: 'note.txt', old_str: '  green  ', new_str: content }],
    })
  }
  assert.deepEqual(parseTextToolTurn('[TOOL:str_replace]\nfile_path: note.txt\nold_str: violet\nnew_str:'), {
    type: 'tool_calls', actions: [{ type: 'str_replace', file_path: 'note.txt', old_str: 'violet', new_str: '' }],
  })
})

// ─── Unresolved text-tool attempts ────────────────────────────────────────────

test('isUnresolvedTextToolAttempt flags marker-without-action replies', () => {
  assert.equal(isUnresolvedTextToolAttempt('[TOOL:read_file]\npath: x'), false);
  assert.equal(isUnresolvedTextToolAttempt('[TOOL:unknown_tool]\nparam: value'), true);
  assert.equal(isUnresolvedTextToolAttempt('[TOOL:think]\nthought: hmm'), true);
  assert.equal(isUnresolvedTextToolAttempt('The answer is 42.'), false);
  assert.equal(isUnresolvedTextToolAttempt('[ANSWER]\nAll done.'), false);
  assert.equal(isUnresolvedTextToolAttempt(''), false);
});

test('buildTextToolProtocolRejectMessage names the executable tools', () => {
  const message = buildTextToolProtocolRejectMessage();
  assert.match(message, /not a valid tool call/);
  for (const name of TEXT_TOOL_NAMES) {
    assert.ok(message.includes(name), name);
  }
});
