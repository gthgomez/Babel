import assert from 'node:assert/strict';
import test from 'node:test';
import { oneTimeOperationParts } from './oneTimeProcess.js';

import {
  buildWindowsCommandShellArgs,
  CommandArgvParseError,
  formatArgvAsCommand,
  foregroundTaskClauses,
  parseCommandArgv,
  parseForegroundCommandClause,
  quoteWindowsCommandArg,
} from './commandArgv.js';

test('foreground argv does not depend on Markdown or executable vocabulary', () => {
  for (const command of ['node emit.cjs', 'python3 tools/check.py --mode report', 'widget inspect data.json', 'echo hello']) {
    assert.deepEqual(parseForegroundCommandClause(`Run ${command}`), parseCommandArgv(command));
    assert.deepEqual(parseForegroundCommandClause(`Execute \`${command}\``), parseCommandArgv(command));
  }
  assert.deepEqual(parseForegroundCommandClause('Please run node "path with spaces/emit.cjs" --label "if and when" --mode fast'),
    ['node', 'path with spaces/emit.cjs', '--label', 'if and when', '--mode', 'fast']);
  assert.deepEqual(foregroundTaskClauses(['Run node emit.cjs. Report its output.']), ['Run node emit.cjs', 'Report its output']);
});

test('foreground argv preserves the quoted-only historical grammar', () => {
  assert.equal(parseForegroundCommandClause('Run node emit.cjs', 'quoted'), null);
  assert.deepEqual(parseForegroundCommandClause('Run `node emit.cjs`', 'quoted'), ['node', 'emit.cjs']);
});

test('unquoted prose, conditions and composition cannot become foreground argv', () => {
  for (const clause of [
    'Run the project tests', 'Execute this script', 'Run all checks',
    'Run node emit.cjs if the user approves', 'If approved, run node emit.cjs',
    'Run node emit.cjs only after review', 'Run node emit.cjs before editing',
    'Run node emit.cjs and report its output', 'Run node emit.cjs to inspect the result',
    'Run node emit.cjs, then report its output', 'Run node emit.cjs?',
    'Run `node emit.cjs` if possible', 'Explain how to run node emit.cjs',
    'Run node emit.cjs && echo ok', 'Run node emit.cjs > result.txt',
    'Run node "unterminated.cjs', 'Run npm run tally once',
  ]) assert.equal(parseForegroundCommandClause(clause), null, clause);
});

test('counted commands consume only complete count phrases outside literal operands', () => {
  for (const suffix of ['once only', 'exactly 1 time', 'exactly once, please', 'at most once']) {
    const instruction = 'Run npm test ' + suffix
    assert.equal(parseForegroundCommandClause(instruction), null, instruction)
    assert.deepEqual(oneTimeOperationParts(instruction), { argv: ['npm', 'test'] }, instruction)
    for (const tail of [' if approved', ' && echo ok', ' --watch', ' again', ', then run make', ' once']) {
      assert.equal(oneTimeOperationParts(instruction + tail), null, instruction + tail)
    }
    const literal = 'Run node print.mjs "' + suffix + '"'
    assert.equal(oneTimeOperationParts(literal), null, literal)
    assert.deepEqual(parseForegroundCommandClause(literal), ['node', 'print.mjs', suffix])
    assert.equal(oneTimeOperationParts('Run npm test -- ' + suffix), null, suffix)
  }
  for (const text of [
    'Run npm test 1 time', 'Run npm test exactly 11 times', 'Run npm test once only after approval',
    'Run npm test exactly once, please clean up', 'Run npm test once only if tests change',
    'Do not run npm test exactly once, please', 'Run npm test && echo ok exactly 1 time',
  ]) assert.equal(oneTimeOperationParts(text), null, text)
  assert.deepEqual(parseForegroundCommandClause('Run npm test -- exactly 1 time'), ['npm', 'test', '--', 'exactly', '1', 'time'])
})

test('parseCommandArgv preserves quoted whitespace and empty arguments', () => {
  assert.deepEqual(parseCommandArgv('node "path with spaces/app.js" \'\''), [
    'node',
    'path with spaces/app.js',
    '',
  ]);
});

test('parseCommandArgv preserves Windows backslashes', () => {
  assert.deepEqual(parseCommandArgv('node "C:\\work tree\\app.js"', 'win32'), [
    'node',
    'C:\\work tree\\app.js',
  ]);
});

test('parseCommandArgv preserves quoted Windows UNC prefixes', () => {
  const command = String.raw`type "\\server\share\file.txt"`;
  assert.deepEqual(parseCommandArgv(command, 'win32'), [
    'type',
    String.raw`\\server\share\file.txt`,
  ]);
});

test('parseCommandArgv preserves empty Windows arguments', () => {
  assert.deepEqual(parseCommandArgv('node ""', 'win32'), ['node', '']);
});

test('parseCommandArgv rejects unterminated quotes', () => {
  assert.throws(
    () => parseCommandArgv('node "missing-close'),
    (error: unknown) => error instanceof CommandArgvParseError,
  );
});

test('native invocation admission preserves quoted code but rejects shell composition', () => {
  const options = { rejectUnquotedOperators: true };
  const payload = 'const value = { total: 3 }; console.log(value.total > 1 && "$literal");';
  assert.deepEqual(parseCommandArgv(`node -e '${payload}'`, 'linux', options), ['node', '-e', payload]);
  assert.deepEqual(parseCommandArgv(String.raw`python -c 'print('\''ready'\'')'`, 'linux', options), ['python', '-c', "print('ready')"]);
  assert.deepEqual(parseCommandArgv(String.raw`node helper\ name.cjs`, 'linux', options), ['node', 'helper name.cjs']);
  for (const command of [
    'node helper.cjs && echo later', 'node helper.cjs; echo later',
    'node helper.cjs > output.txt', 'node helper.cjs\necho later',
    'node helper.cjs ＆ echo later', 'node "unterminated',
    'node -e "nul\0payload"',
  ]) assert.throws(() => parseCommandArgv(command, 'linux', options), CommandArgvParseError, command);
});

test('native invocation admission preserves Windows native argv without admitting command-shell operators', () => {
  const options = { rejectUnquotedOperators: true };
  const payload = 'console.log("literal & % ! > ^");';
  const command = `${quoteWindowsCommandArg('C:\\Program Files\\nodejs\\node.exe')} -e ${quoteWindowsCommandArg(payload)}`;
  assert.deepEqual(parseCommandArgv(command, 'win32', options), [
    'C:\\Program Files\\nodejs\\node.exe', '-e', payload,
  ]);
  for (const command of ['node helper.cjs & echo later', 'node helper.cjs %PATH%', 'node helper.cjs ^& echo later']) {
    assert.throws(() => parseCommandArgv(command, 'win32', options), CommandArgvParseError, command);
  }
});

test('quoteWindowsCommandArg quotes values needed by cmd.exe', () => {
  assert.equal(quoteWindowsCommandArg('path with spaces.txt'), '"path with spaces.txt"');
  assert.equal(quoteWindowsCommandArg('plain.txt'), 'plain.txt');
  assert.equal(quoteWindowsCommandArg(''), '""');
});

test('Windows quoting round-trips trailing backslashes and embedded quotes', () => {
  const values = ['C:\\work tree\\', 'a"b', 'C:\\work tree\\"quoted"'];
  for (const value of values) {
    const command = `node ${quoteWindowsCommandArg(value)}`;
    assert.deepEqual(parseCommandArgv(command, 'win32'), ['node', value], value);
  }
});

test('formatArgvAsCommand round-trips npm post-run arguments', () => {
  const argv = ['npm', 'run', 'test:unit', '--', '--filter', 'critical']
  const command = formatArgvAsCommand(argv)
  assert.equal(command, 'npm run test:unit -- --filter critical')
  assert.deepEqual(parseCommandArgv(command), argv)
})

test('Windows cmd invocation keeps the quoted command as one verbatim payload', () => {
  assert.deepEqual(
    buildWindowsCommandShellArgs(['C:\\Program Files\\nodejs\\node.exe', 'arg with spaces', '']),
    [
      '/d',
      '/s',
      '/c',
      '""C:\\Program Files\\nodejs\\node.exe" "arg with spaces" """',
    ],
  );
});
