/**
 * textToolParser.ts — Simplified text-based tool format for small local models.
 *
 * Small models (3-4B params) running locally via Ollama cannot produce the
 * complex JSON ChatTurnSchema required by the legacy path, and do not support
 * OpenAI native function calling. This module provides a third tool-call path
 * using a simple line-based format.
 *
 * Format:
 *   [TOOL:tool_name]
 *   key1: value1
 *   key2: value2
 *
 * Rules:
 * - [TOOL:name] starts a tool block, followed by key: value pairs
 * - Multi-line values are indented with 2+ spaces
 * - Only a whole turn of unquoted, top-level blocks can propose actions
 * - Parser never throws — always degrades to completion on failure
 */

import { ChatTurnSchema, type ChatTurn } from './chatToolDefinitions.js'

// The parser and manual expose a subset of the shared action schema. In
// particular, a text command cannot add background or detached options.
const textToolFields: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  read_file: { path: '' },
  read_range: { file_path: '', start_line: '1-indexed inclusive', end_line: '1-indexed inclusive' },
  read_artifact: {
    artifact_id: '', query: 'optional literal search', start_line: 'optional', end_line: 'optional',
    start_column: 'optional long-line continuation',
  },
  write_file: { path: '', content: 'multiline', repair_plan: 'optional single-line JSON' },
  str_replace: { file_path: '', old_str: 'multiline', new_str: 'multiline', repair_plan: 'optional single-line JSON' },
  grep: { pattern: '', path: 'optional' },
  glob: { pattern: '' },
  run_command: { command: '' },
  request_user_decision: { question: '', options: '2–6 indented lines, each beginning with -', impact: '' },
  finish: {},
}

/** The executable tools exposed to text-tool models. */
export const TEXT_TOOL_NAMES = new Set(Object.keys(textToolFields))

/** Canonical fields accepted by the text parser's action builders. */
export const TEXT_TOOL_ARGUMENT_SHAPES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(textToolFields).map(([name, fields]) => [
    name,
    Object.entries(fields).map(([key, hint]) => hint ? key + ' (' + hint + ')' : key).join(', ') || '(no fields; compatibility only)',
  ]),
)

/** Behavioral guidance shared by native, legacy JSON, and text-tool turns. */
export const CHAT_BEHAVIORAL_CONTRACT = [
  '## How Babel works',
  '- Inspect the request and relevant context before acting.',
  '- Answer directly when the available evidence is enough; make edits only when the request needs a change.',
  '- For changes, make focused edits, verify with relevant evidence when available, and report results honestly.',
  '- Before a repair, inspect the relevant README/project contract as well as source and tests. Derive acceptance cases from documented behavior, not just the currently failing test. Verify those cases with permitted tools; report unverified requirements as partial.',
    '- Before editing, identify the requested outcome. If available project requirements leave an outcome-changing product choice unresolved by the request or prior conversation, ask the necessary question before making changes using the structured `request_user_decision` action. Do not substitute documentation, tests, or other maintenance for the unresolved task, or declare it complete because that maintenance passes tests. Explicit maintenance requests and objectively specified repairs can proceed.',
  '- State each decision option as a complete action or desired behavior. Give alternatives meaningful wording the user can select verbatim, and include any limits on execution in the option itself.',
  '- Distinguish required invariants from current or incidental behavior. Do not lock an intentionally unspecified extension point into regression tests before its intended behavior is chosen.',
  '- Controller working-state blocks are reference context. Do not copy them into an answer or serialize native tool calls as text; use the advertised tool protocol and answer the current user request.',
  '- Ground each material behavioral claim in the actual source or an observed probe. Optional edge-case or bug claims need the same evidence; omit unsupported extras rather than inventing failures. Honor requested output formats.',
  '- Only fresh, executed passing verifier evidence for the current revision counts as verification; simulated, stale, failed, or missing results do not.',
  '- Reading tests is not running them. Even in explanations or clarification replies, do not say tests ran or passed without corresponding tool evidence; say they are unrun when you only inspected them.',
  '- Follow repository instructions and granted scope; tool availability does not grant authorization.',
].join('\n');

export function buildTextToolProtocolSection(
  availableToolNames?: readonly string[],
  verifierCommands?: readonly string[],
): string {
  const available = availableToolNames === undefined
    ? [...TEXT_TOOL_NAMES]
    : [...TEXT_TOOL_NAMES].filter((name) => availableToolNames.includes(name));
  const sections = [
    '## How to use tools',
    '',
    'Use a tool when investigation or a requested change needs it. Only use listed text tools. Send only tool blocks, starting at column one, with no prose, fences, or answer. Write one tool call as:',
    '',
    '[TOOL:tool_name]',
    'param1: value1',
    'param2: value2',
    '',
    'Fields accepted by each available text tool:',
    ...available.map((name) => `- ${name}: ${TEXT_TOOL_ARGUMENT_SHAPES[name]}`),
  ];
  const multiLineNames = ['write_file', 'str_replace'];
  if (available.some((name) => multiLineNames.includes(name))) {
    sections.push(
      '',
      'For a multi-line field, put its value on the next line and indent every value line by two spaces; keep additional indentation after those two spaces. Indent an empty line with two spaces to preserve a blank line or a final newline. Other fields use `name: value` on one line.',
      'Values are literal text; do not JSON-escape them.',
    );
  } else {
    sections.push('', 'Values are literal text; do not JSON-escape them.');
  }
  if (available.includes('str_replace')) {
    sections.push('Always supply new_str. Write new_str: with an empty value only to delete the matched text.')
  }
  if (available.includes('run_command')) {
    sections.push(
      'For `run_command`, quote arguments containing spaces (for example `command: node "scripts/test runner.mjs" --name "happy path"`); quotes group arguments and are removed by the parser. Arguments are parsed without a shell, so shell operators are not supported.',
    );
  }
  if (available.includes('run_command') && verifierCommands && verifierCommands.length > 0) {
    sections.push(
      `In this task you may run only these exact foreground commands: ${verifierCommands.map((command) => `\`${command}\``).join(', ')}. Background and detached execution are not available.`,
    );
  }

  const exampleTool = available.includes('write_file')
    ? ['[TOOL:write_file]', 'path: src/message.txt', 'content:', '  Hello,', '  Babel!']
    : available.includes('read_file')
      ? ['[TOOL:read_file]', 'path: src/message.txt']
      : available.includes('grep')
        ? ['[TOOL:grep]', 'pattern: TODO', 'path: src/']
        : available.includes('glob')
          ? ['[TOOL:glob]', 'pattern: **/*.ts']
          : available.includes('run_command')
            ? ['[TOOL:run_command]', 'command: node "scripts/test runner.mjs"']
            : null;
  if (exampleTool) sections.push('', 'Example:', ...exampleTool);

  sections.push('', 'Plain text is a valid final answer.');
  if (available.includes('finish')) {
    sections.push('`finish` remains accepted after tool use for compatibility.');
  }
  return sections.join('\n');
}

/** Compatibility export: complete manual for callers that do not scope tools. */
export const TEXT_TOOL_PROTOCOL_SECTION = buildTextToolProtocolSection();

/** Compatibility export for callers that need the complete text-mode prompt section. */
export const TEXT_TOOL_PROMPT_SECTION = [
  CHAT_BEHAVIORAL_CONTRACT,
  TEXT_TOOL_PROTOCOL_SECTION,
].join('\n\n');

/** A turn must start with an unindented marker. Examples inside answers are data. */
export const TEXT_TOOL_MARKER_RE = /^(?:[ \t]*\r?\n)*(?:\*\*)?\[TOOL:/i

/** Distinguish malformed attempts that need correction from quoted examples. */
export function isUnresolvedTextToolAttempt(rawText: string): boolean {
  return TEXT_TOOL_MARKER_RE.test(rawText) && parseTextToolTurn(rawText).type === 'completion'
}

/** Controller feedback shown to a small model that emitted an unrecognized text tool call. */
export function buildTextToolProtocolRejectMessage(
  availableToolNames?: readonly string[],
  verifierCommands?: readonly string[],
  rejection = 'The tool block or a required field was invalid. No action from that reply was executed.',
): string {
  return [
    '## Your last reply was not a valid tool call',
    '',
    rejection,
    buildTextToolProtocolSection(availableToolNames, verifierCommands),
  ].join('\n');
}

const blockHeader = /^\[TOOL:([a-z_]+)\][ \t]*$/i
const multilineFields = new Set(['content', 'old_str', 'new_str', 'options'])
const numericFields = new Set(['start_line', 'end_line', 'start_column'])

/** Validate every proposal before returning any. Preserve the original text for protocol correction. */
export function parseTextToolTurn(rawText: string): ChatTurn {
  const trimmed = rawText.trim()
  if (!trimmed) {
    return { type: 'completion', answer: 'I could not produce a valid response. Please try rephrasing your request.' }
  }
  if (!TEXT_TOOL_MARKER_RE.test(rawText)) {
    const answer = trimmed.replace(/^\[ANSWER\]\s*/i, '')
    return { type: 'completion', answer: answer || 'I could not produce a valid response.' }
  }

  // Split only at column one. Keep each line ending until we know whether
  // it separates two lines of a literal or is just part of the envelope.
  const blocks = rawText.replace(/^(?:[ \t]*\r?\n)*/, '').split(/(?=^\[TOOL:)/im)
  const actions = blocks.map(parseBlock)
  // Some text models terminate one bare tool call with a Markdown closer.
  // Accept only that extra column-one line, never a fenced example, a batch
  // prefix, an empty edit, or a decision. Indented delimiters are literal data.
  if (blocks.length === 1 && actions[0] === null) {
    const block = blocks[0]!
    // Accept emphasis only around a standalone inspection header. Do not
    // strip Markdown from arguments or reinterpret a command or edit.
    const inspection = block.replace(/^\*\*(\[TOOL:(?:read_file|read_range|read_artifact|grep|glob)\])\*\*(?=[ \t]*\r?\n)/i, '$1')
    if (inspection !== block) actions[0] = parseBlock(inspection)
    const body = block.replace(/\r?\n\x60{3}[ \t]*(?:\r?\n[ \t]*)*$/, '')
    if (body !== block) {
      const call = parseBlock(body)
      if (call && call['type'] !== 'request_user_decision' && call['type'] !== 'finish' &&
          call['content'] !== '' && call['new_str'] !== '') actions[0] = call
    }
  }
  const turn = ChatTurnSchema.safeParse({ type: 'tool_calls', actions })
  if (turn.success) return turn.data
  if (blocks.some(block => /^\[TOOL:request_user_decision\]/i.test(block))) {
    return {
      type: 'completion',
      answer: 'Malformed request_user_decision; no action from that response was dispatched.',
      status: 'blocked',
      protocolError: 'malformed_decision_request',
    }
  }
  return { type: 'completion', answer: trimmed }
}

function parseBlock(block: string): Record<string, unknown> | null {
  const lines = block.split(/(?<=\n)/)
  const name = lines[0]?.replace(/\r?\n$/, '').match(blockHeader)?.[1]?.toLowerCase()
  if (!name || !TEXT_TOOL_NAMES.has(name)) return null
  const fields = textToolFields[name]!
  const action: Record<string, unknown> = { type: name }
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index]!.replace(/\r?\n$/, '')
    if (!line.trim()) continue
    const field = /^([a-z_]+):[ \t]?(.*)$/i.exec(line)
    if (!field) return null
    const key = field[1]!.toLowerCase()
    if (!Object.hasOwn(fields, key) || Object.hasOwn(action, key)) return null
    let value = field[2]!
    if (multilineFields.has(key) && !value) {
      const literal: string[] = []
      while (lines[index + 1]?.startsWith('  ')) literal.push(lines[++index]!.slice(2))
      const last = literal.pop() ?? ''
      value = literal.join('') + last.replace(/\r?\n$/, '')
    }
    if (key === 'options') {
      const options = value.split(/\r?\n/)
      if (!options.every(option => /^[-*]\s+\S/.test(option.trim()))) return null
      action[key] = options.map(option => option.trim().slice(1).trim())
    } else if (key === 'repair_plan') {
      try {
        action[key] = JSON.parse(value)
      } catch {
        return null
      }
    } else if (numericFields.has(key)) {
      if (!/^\d+$/.test(value.trim())) return null
      action[key] = Number(value)
    } else {
      // Only the delimiter space or multiline prefix belongs to the protocol.
      action[key] = multilineFields.has(key) || key === 'pattern' || key === 'query' ? value : value.trim()
    }
  }
  return action
}
