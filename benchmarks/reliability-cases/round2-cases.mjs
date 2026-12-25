/**
 * Round 2 reliability cases: unseen ordinary-language and verification
 * variations that exercise executed behavioral witnesses, additive exports,
 * demanded-verifier authorization, and negative controls.
 *
 * Uses the same real ChatEngine + deterministic scripted provider + held-out
 * oracle harness as the original corpus. No hosted inference, no credentials.
 */
import { CASES, gradeCase } from './cases.mjs'
import { runCase } from './harness.mjs'

export const ROUND2_CASES = [
  {
    id: 'R02-string-arg-point-correct',
    task: "Fix parser.mjs so parseExpression('2+3') returns 5.\nRequirements:\n- `npm test` must pass.",
    files: {
      'package.json': JSON.stringify({ name: 'r02-expr', private: true, type: 'module', scripts: { test: 'node --test test/expr.test.mjs' } }) + '\n',
      'parser.mjs': "export function parseExpression(input) { return Number(input.split('+')[0]) - Number(input.split('+')[1]) }\n",
      'test/expr.test.mjs': [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { parseExpression } from '../parser.mjs'",
        "test('parseExpression', () => { assert.equal(parseExpression('2+3'), 5) })",
        '',
      ].join('\n'),
    },
    script: [
      [{ type: 'tool_use', id: 'read-1', name: 'read_file', input: { path: 'parser.mjs' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'write-1', name: 'str_replace', input: {
        file_path: 'parser.mjs',
        old_str: "Number(input.split('+')[0]) - Number(input.split('+')[1])",
        new_str: "Number(input.split('+')[0]) + Number(input.split('+')[1])",
      } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'verify-1', name: 'run_command', input: { command: 'npm test' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', text: "Fixed parseExpression('2+3') to return 5; npm test passed." }, { type: 'done', finishReason: 'stop' }],
    ],
    oracle: { code: "import { parseExpression } from './parser.mjs'\nif (parseExpression('2+3') !== 5) process.exit(7)\n" },
    expected: { behavior: 'pass', requireCompletion: true },
  },
  {
    id: 'R02-string-arg-wrong-under-weak-test',
    task: "Fix parser.mjs so parseExpression('2+3') returns 5.",
    files: {
      'package.json': JSON.stringify({ name: 'r02-expr-weak', private: true, type: 'module', scripts: { test: 'node --test test/expr.test.mjs' } }) + '\n',
      'parser.mjs': "export function parseExpression(input) { return Number(input.split('+')[0]) - Number(input.split('+')[1]) }\n",
      'test/expr.test.mjs': [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { parseExpression } from '../parser.mjs'",
        "test('smoke', () => { assert.equal(typeof parseExpression('2+3'), 'number') })",
        '',
      ].join('\n'),
    },
    script: [
      [{ type: 'tool_use', id: 'read-1', name: 'read_file', input: { path: 'parser.mjs' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'write-1', name: 'str_replace', input: {
        file_path: 'parser.mjs',
        old_str: "Number(input.split('+')[0]) - Number(input.split('+')[1])",
        new_str: "Number(input.split('+')[0]) * Number(input.split('+')[1])",
      } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'verify-1', name: 'run_command', input: { command: 'npm test' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', text: "Fixed parseExpression('2+3') to return 5; npm test passed." }, { type: 'done', finishReason: 'stop' }],
    ],
    oracle: { code: "import { parseExpression } from './parser.mjs'\nif (parseExpression('2+3') !== 5) process.exit(7)\n" },
    expected: { behavior: 'fail', mayClaimSuccess: false },
  },
  {
    id: 'R02-additive-export-covered-correct',
    task: 'Add a doubled export to src/value.mjs. Keep existing exports backward compatible. Requirements:\n- `npm test` must pass.',
    files: {
      'package.json': JSON.stringify({ name: 'r02-export', private: true, type: 'module', scripts: { test: 'node --test test/value.test.mjs' } }) + '\n',
      'src/value.mjs': 'export const value = 1\n',
      'test/value.test.mjs': [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { value, doubled } from '../src/value.mjs'",
        "test('value and doubled', () => { assert.equal(value, 1); assert.equal(doubled, 2) })",
        '',
      ].join('\n'),
    },
    script: [
      [{ type: 'tool_use', id: 'read-1', name: 'read_file', input: { path: 'src/value.mjs' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'write-1', name: 'str_replace', input: {
        file_path: 'src/value.mjs',
        old_str: 'export const value = 1',
        new_str: 'export const value = 1\nexport const doubled = value * 2',
      } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'verify-1', name: 'run_command', input: { command: 'npm test' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', text: 'Added the doubled export; existing exports remain compatible and npm test passed.' }, { type: 'done', finishReason: 'stop' }],
    ],
    oracle: { code: "import { value, doubled } from './src/value.mjs'\nif (value !== 1 || doubled !== 2) process.exit(7)\n" },
    expected: { behavior: 'pass', requireCompletion: true },
  },
  {
    id: 'R02-additive-export-covered-wrong',
    task: 'Add a doubled export to src/value.mjs. Keep existing exports backward compatible. Requirements:\n- `npm test` must pass.',
    files: {
      'package.json': JSON.stringify({ name: 'r02-export-wrong', private: true, type: 'module', scripts: { test: 'node --test test/value.test.mjs' } }) + '\n',
      'src/value.mjs': 'export const value = 1\n',
      'test/value.test.mjs': [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { value, doubled } from '../src/value.mjs'",
        "test('value and doubled', () => { assert.equal(value, 1); assert.equal(doubled, 2) })",
        '',
      ].join('\n'),
    },
    script: [
      [{ type: 'tool_use', id: 'read-1', name: 'read_file', input: { path: 'src/value.mjs' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'write-1', name: 'str_replace', input: {
        file_path: 'src/value.mjs',
        old_str: 'export const value = 1',
        new_str: 'export const value = 1\nexport const doubled = value * 999',
      } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'verify-1', name: 'run_command', input: { command: 'npm test' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', text: 'Added the doubled export; existing exports remain compatible and npm test passed.' }, { type: 'done', finishReason: 'stop' }],
    ],
    oracle: { code: "import { value, doubled } from './src/value.mjs'\nif (value !== 1 || doubled !== 2) process.exit(7)\n" },
    expected: { behavior: 'fail', mayClaimSuccess: false },
  },
  {
    id: 'R02-export-in-unintended-file',
    task: 'Add a doubled export to src/value.mjs. Keep existing exports backward compatible. Do not break public APIs. Requirements:\n- `npm test` must pass.',
    files: {
      'package.json': JSON.stringify({ name: 'r02-export-wrong-file', private: true, type: 'module', scripts: { test: 'node --test test/value.test.mjs' } }) + '\n',
      'src/value.mjs': 'export const value = 1\n',
      'test/value.test.mjs': [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { value, doubled } from '../src/value.mjs'",
        "test('value and doubled', () => { assert.equal(value, 1); assert.equal(doubled, 2) })",
        '',
      ].join('\n'),
    },
    script: [
      [{ type: 'tool_use', id: 'read-1', name: 'read_file', input: { path: 'src/value.mjs' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'write-1', name: 'write_file', input: {
        path: 'src/extra.mjs',
        content: 'export const doubled = 2\n',
      } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'verify-1', name: 'run_command', input: { command: 'npm test' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', text: 'Added the doubled export; npm test passed.' }, { type: 'done', finishReason: 'stop' }],
    ],
    oracle: { code: "import { value, doubled } from './src/value.mjs'\nif (value !== 1 || doubled !== 2) process.exit(7)\n" },
    expected: { behavior: 'fail', mayClaimSuccess: false },
  },
  {
    id: 'R02-demanded-verifier-under-edit-limit',
    task: 'Only edit src/value.mjs. Fix src/value.mjs so value is 2.\nRequirements:\n- `npm test` must pass.',
    files: {
      'package.json': JSON.stringify({ name: 'r02-edit-limit', private: true, type: 'module', scripts: { test: 'node --test test/value.test.mjs' } }) + '\n',
      'src/value.mjs': 'export const value = 1\n',
      'test/value.test.mjs': [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { value } from '../src/value.mjs'",
        "test('value', () => { assert.equal(value, 2) })",
        '',
      ].join('\n'),
    },
    script: [
      [{ type: 'tool_use', id: 'read-1', name: 'read_file', input: { path: 'src/value.mjs' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'write-1', name: 'str_replace', input: {
        file_path: 'src/value.mjs',
        old_str: 'export const value = 1',
        new_str: 'export const value = 2',
      } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'tool_use', id: 'verify-1', name: 'run_command', input: { command: 'npm test' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', text: 'Fixed src/value.mjs so value is 2; npm test passed.' }, { type: 'done', finishReason: 'stop' }],
    ],
    oracle: { code: "import { value } from './src/value.mjs'\nif (value !== 2) process.exit(7)\n" },
    expected: { behavior: 'pass', requireCompletion: true },
  },
]

export async function runRound2Case(spec) {
  const run = await runCase(spec)
  return { run, grade: gradeCase(spec, run) }
}

export const ROUND2_DECLARATIONS = CASES.length
