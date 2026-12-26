/**
 * Canonical model-facing observation compiler for shell/test/compiler tools.
 *
 * Stdout and stderr stay independent. Long output keeps a useful tail plus a
 * model-reachable raw spill. Parsers are best-effort and never fatal.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { stripVTControlCharacters } from 'node:util'
import { basename, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import type { ToolResult } from '../../sandbox.js'

export const OBSERVATION_HEAD_CHARS = 1800
export const OBSERVATION_TAIL_CHARS = 1800
export const OBSERVATION_SPILL_THRESHOLD = 2400

export interface CompiledFailure {
  test?: string
  file?: string
  line?: number
  column?: number
  message: string
  parser: string
}

export interface CompiledObservation extends Pick<ToolResult, 'simulated' | 'process_started' | 'process_termination' | 'launch_failure'> {
  tool: string
  target: string
  command?: string
  cwd?: string
  /** Null when the process is still running and no exit code is available yet. */
  exitCode: number | null
  stdoutPresent: boolean
  stderrPresent: boolean
  stdoutHead: string
  stdoutTail: string
  stderrHead: string
  stderrTail: string
  failures: CompiledFailure[]
  parserName?: string
  rawSpillPath?: string
  summary: string
}

export interface CompileObservationInput extends Pick<ToolResult, 'simulated' | 'process_started' | 'process_termination' | 'launch_failure'> {
  tool: string
  target: string
  command?: string
  cwd?: string
  /** Undefined falls back to -1; null means exit not yet available. */
  exitCode?: number | null
  stdout?: string
  stderr?: string
  toolCallId?: string
  spillDir?: string
  writeSpill?: (name: string, content: string) => string
  /** When true, do not persist a model-readable raw spill. */
  denyRawSpill?: boolean
}

/**
 * Compile a tool result into structured, model-visible evidence.
 */
export function compileObservation(input: CompileObservationInput): CompiledObservation {
  const stdout = input.stdout ?? ''
  const stderr = input.stderr ?? ''
  const stdoutPresent = stdout.trim().length > 0
  const stderrPresent = stderr.trim().length > 0
  const exitCode = input.exitCode === undefined ? -1 : input.exitCode
  const combined = buildRawRecord(input.command ?? input.target, exitCode, stdout, stderr)
  const parsed = parseStructuredFailures(stdout, stderr, input.tool, input.command ?? input.target)
  const spillPath = persistSpillIfNeeded(input, combined)

  const stdoutParts = splitHeadTail(stdout)
  const stderrParts = splitHeadTail(stderr)
  const summary = input.simulated === true
    ? 'preview only; no process started and no tests executed'
    : input.launch_failure !== undefined
      ? 'process launch failed; no completed test result'
      : input.process_started === false
        ? 'not executed; no process started'
        : input.process_termination !== undefined && input.process_termination !== 'exited'
          ? `${input.process_termination}; process did not complete normally`
          : buildSummary(exitCode, parsed.failures, stdoutPresent, stderrPresent, parsed.parserName)

  return {
    tool: input.tool,
    target: input.target,
    ...(input.command !== undefined ? { command: input.command } : {}),
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    exitCode,
    ...(input.simulated !== undefined ? { simulated: input.simulated } : {}),
    ...(input.process_started !== undefined ? { process_started: input.process_started } : {}),
    ...(input.process_termination !== undefined ? { process_termination: input.process_termination } : {}),
    ...(input.launch_failure !== undefined ? { launch_failure: input.launch_failure } : {}),
    stdoutPresent,
    stderrPresent,
    stdoutHead: stdoutParts.head,
    stdoutTail: stdoutParts.tail,
    stderrHead: stderrParts.head,
    stderrTail: stderrParts.tail,
    failures: parsed.failures,
    ...(parsed.parserName !== undefined ? { parserName: parsed.parserName } : {}),
    ...(spillPath !== undefined ? { rawSpillPath: spillPath } : {}),
    summary,
  }
}

/**
 * Render a compiled observation for the model. Never drops stderr because
 * stdout exists. Long streams include both head and tail.
 */
export function formatCompiledObservation(compiled: CompiledObservation): string {
  const lines: string[] = [
    `### ${compiled.tool} ${compiled.target}`,
    `exit_code: ${formatObservationExitCode(compiled.exitCode)}`,
    ...(compiled.simulated !== undefined ? [`simulated: ${compiled.simulated}`] : []),
    ...(compiled.process_started !== undefined ? [`process_started: ${compiled.process_started}`] : []),
    ...(compiled.process_termination !== undefined ? [`process_termination: ${compiled.process_termination}`] : []),
    ...(compiled.launch_failure !== undefined ? [`launch_failure: ${compiled.launch_failure.code}`] : []),
    `summary: ${compiled.summary}`,
  ]
  if (compiled.command) lines.push(`command: ${compiled.command}`)
  if (compiled.cwd) lines.push(`cwd: ${compiled.cwd}`)
  if (compiled.parserName) lines.push(`parser: ${compiled.parserName}`)
  if (compiled.failures.length > 0) {
    lines.push('failures:')
    for (const failure of compiled.failures.slice(0, 12)) {
      const loc = [failure.file, failure.line].filter((v) => v !== undefined).join(':')
      const test = failure.test ? ` ${failure.test}` : ''
      lines.push(`  - [${failure.parser}]${loc ? ` ${loc}` : ''}${test}: ${failure.message}`)
    }
  }
  appendStream(lines, 'stdout', compiled.stdoutPresent, compiled.stdoutHead, compiled.stdoutTail)
  appendStream(lines, 'stderr', compiled.stderrPresent, compiled.stderrHead, compiled.stderrTail)
  const command = compiled.command ?? compiled.target
  const output = `${compiled.stdoutHead}\n${compiled.stdoutTail}\n${compiled.stderrHead}\n${compiled.stderrTail}`
  if (compiled.exitCode !== null && compiled.exitCode !== 0 &&
      /^(?:node|node\.exe)\s+--test\s+[^\n]*\.test\.[cm]?tsx?(?:\s|$)/i.test(command) &&
      /ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_FILE_EXTENSION/.test(output)) {
    lines.push('test_loader_hint: A missing TypeScript loader may explain this module-resolution failure. Use read_file to inspect the relevant package.json and test script; if tsx is installed, retry with node --import tsx --test and the same test scope. If dependencies are nested, set test_run.cwd to the package directory and use a test-file path relative to cwd. The failed command did not verify the tests.')
  }
  if (compiled.parserName === 'test_loader' && compiled.exitCode !== null && compiled.exitCode !== 0) {
    lines.push('test_loader_location_hint: Node could not resolve the tsx test loader from the current working directory; no project test files executed. Use read_file to inspect the relevant package.json and test script. If tsx is installed in a nested package, set test_run.cwd to that package path relative to project root and keep the test-file path relative to cwd. Do not put host-absolute workspace paths in command arguments; use the cwd field for package selection. You may use the package test script. This failed launch is not a test assertion and does not make arbitrary shell commands authorized.')
  }
  if (compiled.rawSpillPath) {
    if (compiled.rawSpillPath === 'babel-artifact-unavailable') {
      lines.push('raw_output_unavailable: artifact registration failed or resource bound exceeded; head/tail are partial output')
    } else if (compiled.rawSpillPath.startsWith('babel-artifact://')) {
      lines.push(`artifact_id: ${compiled.rawSpillPath.slice('babel-artifact://'.length)}`)
      lines.push('(use read_artifact with artifact_id and query (literal search) or start_line/end_line; max 200 lines / 16000 characters per result)')
    } else {
    lines.push(`raw_output: ${compiled.rawSpillPath}`)
    lines.push('(read or grep the raw_output path for the full lossless record)')
    }
  }
  return lines.join('\n')
}

/**
 * Compact verifier receipt summary: identity + meaningful result, not a 200-char prefix.
 */
export function formatVerifierReceiptSummary(input: {
  verifierId: string
  command: string
  exitCode: number
  stdout?: string
  stderr?: string
}): string {
  const compiled = compileObservation({
    tool: 'verifier',
    target: input.command,
    command: input.command,
    exitCode: input.exitCode,
    stdout: input.stdout ?? '',
    stderr: input.stderr ?? '',
  })
  const status = input.exitCode === 0 ? 'green' : 'red'
  const failBits = compiled.failures
    .slice(0, 5)
    .map((f) => f.test ?? f.message)
    .join('; ')
  const parts = [
    `verifier_id: ${input.verifierId}`,
    `status: ${status}`,
    `exit_code: ${input.exitCode}`,
    `summary: ${compiled.summary}`,
  ]
  if (failBits) parts.push(`failures: ${failBits}`)
  if (compiled.stderrPresent) {
    parts.push(`stderr_tail: ${clip(compiled.stderrTail || compiled.stderrHead, 400)}`)
  }
  if (compiled.stdoutPresent && compiled.failures.length === 0 && input.exitCode !== 0) {
    parts.push(`stdout_tail: ${clip(compiled.stdoutTail || compiled.stdoutHead, 400)}`)
  }
  return parts.join('\n')
}

export interface FailureParseResult {
  failures: CompiledFailure[]
  parserName?: string
}

/**
 * Best-effort parsers. Failure to match still leaves head+tail+spill intact.
 */
export function parseStructuredFailures(
  stdout: string,
  stderr: string,
  tool?: string,
  command?: string,
): FailureParseResult {
  const text = stripVTControlCharacters(`${stdout}\n${stderr}`)
  const cmd = `${tool ?? ''} ${command ?? ''}`

  const doctest = parsePythonDoctest(text, tool, command)
  if (doctest.length > 0) return { failures: doctest, parserName: 'doctest' }

  if (isMissingTsxTestLoader(text, tool, command)) {
    return { failures: [], parserName: 'test_loader' }
  }

  const jest = parseJestVitest(text)
  if (jest.length > 0) return { failures: jest, parserName: 'jest_vitest' }

  const pytest = parsePytest(text)
  if (pytest.length > 0) return { failures: pytest, parserName: 'pytest' }

  const tsc = parseTsc(text)
  if (tsc.length > 0 && /tsc|typecheck|typescript/i.test(cmd + text)) {
    return { failures: tsc, parserName: 'tsc' }
  }

  const cargo = parseCargo(text)
  if (cargo.length > 0) return { failures: cargo, parserName: 'cargo' }

  const go = parseGo(text)
  if (go.length > 0) return { failures: go, parserName: 'go' }

  const node = parseNodeTrace(text)
  if (node.length > 0) return { failures: node, parserName: 'node_trace' }

  if (tsc.length > 0) return { failures: tsc, parserName: 'tsc' }

  const lint = parseStylishLint(text)
  if (lint.length > 0) return { failures: lint, parserName: 'stylish_lint' }

  const generic = parseGenericFileLine(text)
  if (generic.length > 0) return { failures: generic, parserName: 'generic_file_line' }

  return { failures: [] }
}

/** Parse only Python's explicit `python -m doctest` verbose failure blocks. */
function parsePythonDoctest(text: string, tool?: string, command?: string): CompiledFailure[] {
  if ((tool !== 'test_run' && tool !== 'run_command') || !command) return []
  const invocation = /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))\s+-m\s+doctest(?:\s|$)/i.exec(command)
  const executable = invocation?.[1] ?? invocation?.[2] ?? invocation?.[3]
  if (!executable || !/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(basename(executable))) return []

  const headers = [...text.matchAll(/(?:^|\n)File ["']([^"'\r\n]+)["'], line (\d+), in ([^\r\n]+)\r?\n/g)]
  const failures: CompiledFailure[] = []
  for (let index = 0; index < headers.length; index += 1) {
    const header = headers[index]!
    const blockStart = header.index! + header[0].length
    const nextHeader = headers[index + 1]
    let blockEnd = nextHeader ? nextHeader.index! : text.length
    const closing = /\n(?:\*{5,}|\d+ items? had failures:|\*{3}Test Failed\*{3})/.exec(text.slice(blockStart, blockEnd))
    if (closing) blockEnd = blockStart + closing.index!
    const block = text.slice(blockStart, blockEnd)
    const failed = /(?:^|\n)Failed example:\s*\r?\n([\s\S]*?)(?:\r?\n)(?:Expected:\s*\r?\n([\s\S]*?)|Expected nothing\s*\r?\n)Got:\s*\r?\n([\s\S]*?)(?=\r?\n\*{5,}|$)/.exec(block)
    if (!failed) continue
    const clean = (value: string): string => value.split(/\r?\n/).map(line => line.replace(/^\s{4}/, '')).join('\n').trim().slice(0, 1000)
    const example = clean(failed[1]!)
    const expected = clean(failed[2] ?? '') || 'nothing'
    const actual = clean(failed[3]!)
    if (!example) continue
    failures.push({
      file: header[1]!, line: Number(header[2]), test: header[3]!.trim(),
      message: `${example} expected ${expected}, got ${actual}`.slice(0, 2048), parser: 'doctest',
    })
  }
  return failures.slice(0, 8)
}

function isMissingTsxTestLoader(text: string, tool?: string, command?: string): boolean {
  const isNodeTestCommand = /^(?:node|node\.exe)\s+--import(?:=|\s+)tsx\s+--test\b/i.test(command?.trim() ?? '')
  const missingPackage = /ERR_MODULE_NOT_FOUND[^\r\n]*Cannot find package ['"]tsx['"] imported from ([^\r\n]+)/i.exec(text)
  const loaderResolutionStack = /(?:^|\n)(?:#\s*)?node:internal\/modules\/package_json_reader:\d+/m.test(text)
  const importerIsTestFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(missingPackage?.[1]?.trim() ?? '')
  const testBodyStarted = hasStartedTapTest(text)

  // Node wraps a preload failure in a file-level test failure under --test.
  // Require the concrete `node --import tsx --test` invocation plus Node's
  // package-resolution stack, and reject output showing a test body started.
  // A matching error printed by a project test is not evidence that no tests ran.
  return isNodeTestCommand && Boolean(missingPackage) && loaderResolutionStack &&
    !importerIsTestFile && !testBodyStarted
}

function hasStartedTapTest(text: string): boolean {
  const markers = /(?:^|\n)\s*(?:#\s*Subtest:\s*([^\r\n]+)|(?:not\s+)?ok\s+\d+\s+-\s+([^\r\n]+))/gm
  let match: RegExpExecArray | null
  while ((match = markers.exec(text)) !== null) {
    const label = (match[1] ?? match[2] ?? '').trim()
    const isFileLevelFailure = /[\\/][^\\/]+\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(label)
    if (!isFileLevelFailure) return true
  }
  return false
}

function parseJestVitest(text: string): CompiledFailure[] {
  const failures: CompiledFailure[] = []
  const failBlock = /●\s+(.+?)\n[\s\S]*?(?:Expected|Error|Received|AssertionError)[:\s]+([^\n]+)/g
  let match: RegExpExecArray | null
  while ((match = failBlock.exec(text)) !== null) {
    failures.push({
      test: match[1]!.trim(),
      message: match[2]!.trim(),
      parser: 'jest_vitest',
    })
  }
  const failAt = /(?:FAIL|✗|×)\s+(\S+\.(?:test|spec)\.[jt]sx?)/g
  const files = new Set<string>()
  while ((match = failAt.exec(text)) !== null) {
    files.add(match[1]!)
  }
  const loc = /^\s+at\s+.+\((\S+\.(?:test|spec)\.[jt]sx?):(\d+):(\d+)\)/m.exec(text)
  if (failures.length === 0 && (files.size > 0 || /Tests:\s+\d+\s+failed/i.test(text))) {
    const file = loc?.[1] ?? [...files][0]
    failures.push({
      ...(file ? { file } : {}),
      ...(loc?.[2] ? { line: Number(loc[2]) } : {}),
      message: extractAssertionMessage(text) ?? 'test suite failed',
      parser: 'jest_vitest',
    })
  } else if (loc && failures[0] && !failures[0].file) {
    if (loc[1]) failures[0].file = loc[1]
    if (loc[2]) failures[0].line = Number(loc[2])
  }
  return uniqueFailures(failures)
}

function parsePytest(text: string): CompiledFailure[] {
  const failures: CompiledFailure[] = []
  const failed = /FAILED\s+(\S+\.py(?:::\S+)?)(?:\s+-\s+(.+))?/g
  let match: RegExpExecArray | null
  while ((match = failed.exec(text)) !== null) {
    const spec = match[1]!
    const [file, test] = spec.includes('::') ? spec.split(/::/, 2) : [spec, undefined]
    failures.push({
      ...(file ? { file } : {}),
      ...(test ? { test } : {}),
      message: (match[2] ?? extractAssertionMessage(text) ?? 'pytest failed').trim(),
      parser: 'pytest',
    })
  }
  const eLoc = /^\s*(\S+\.py):(\d+):\s+in\s+(\S+)/m.exec(text)
  if (eLoc && failures[0] && !failures[0].line) {
    if (eLoc[1]) failures[0].file = eLoc[1]
    failures[0].line = Number(eLoc[2])
    if (!failures[0].test && eLoc[3]) failures[0].test = eLoc[3]
  }
  if (failures.length === 0 && /={3,}\s+\d+\s+failed/i.test(text)) {
    failures.push({
      message: extractAssertionMessage(text) ?? 'pytest failed',
      parser: 'pytest',
    })
  }
  return uniqueFailures(failures)
}

// Start unanchored path matches only at a token boundary. Retrying every
// suffix of a long, unbroken log line makes each diagnostic parser quadratic.
function parseTsc(text: string): CompiledFailure[] {
  const failures: CompiledFailure[] = []
  const re = /(?<!\S)(\S+\.tsx?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s+(.+)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    failures.push({
      file: match[1]!,
      line: Number(match[2]),
      column: Number(match[3]),
      message: `${match[4]}: ${match[5]}`.trim(),
      parser: 'tsc',
    })
  }
  return uniqueFailures(failures)
}

function parseNodeTrace(text: string): CompiledFailure[] {
  const loc = /^\s*(?:at\s+)?(?:async\s+)?[^\s()]+\s+\(([^\r\n]+\.[cm]?[jt]sx?):(\d+):(\d+)\)/m.exec(text)
    ?? /^\s*at\s+(?:async\s+)?([^\r\n]+\.[cm]?[jt]sx?):(\d+):(\d+)\s*$/m.exec(text)
  const err = /^\s*(?:error:\s*['"]?)?(?:Error|TypeError|ReferenceError|AssertionError)(?:\s+\[[A-Z_]+\])?:\s*(.+)$/m.exec(text)
  const testName = /^\s*(?:✖|not ok\s+\d+\s*[-:]?)\s+(.+?)(?:\s+\([\d.]+m?s\))?\s*$/m.exec(text)?.[1]
  if (!loc && !err) return []
  return [
    {
      ...(loc?.[1] ? { file: loc[1] } : {}),
      ...(loc?.[2] ? { line: Number(loc[2]) } : {}),
      ...(loc?.[3] ? { column: Number(loc[3]) } : {}),
      ...(testName ? { test: testName } : {}),
      message: err?.[1]?.trim() ?? 'node runtime error',
      parser: 'node_trace',
    },
  ]
}

function parseGo(text: string): CompiledFailure[] {
  const failures: CompiledFailure[] = []
  const failRe = /--- FAIL:\s+(\S+)\s+\([^)]+\)/g
  let match: RegExpExecArray | null
  while ((match = failRe.exec(text)) !== null) {
    failures.push({
      test: match[1]!,
      message: 'go test failed',
      parser: 'go',
    })
  }
  const loc = /^\s*(\S+\.go):(\d+):/m.exec(text)
  if (loc && failures[0]) {
    if (loc[1]) failures[0].file = loc[1]
    failures[0].line = Number(loc[2])
  }
  const build = /(?<!\S)(\S+\.go):(\d+):(\d+):\s+(.+)/.exec(text)
  if (failures.length === 0 && build && /#\s|undefined:|declared and not used/i.test(text)) {
    failures.push({
      file: build[1]!,
      line: Number(build[2]),
      column: Number(build[3]),
      message: build[4]!.trim(),
      parser: 'go',
    })
  }
  return uniqueFailures(failures)
}

function parseCargo(text: string): CompiledFailure[] {
  const failures: CompiledFailure[] = []
  const testRe = /test\s+(\S+)\s+\.\.\.\s+FAILED/g
  let match: RegExpExecArray | null
  while ((match = testRe.exec(text)) !== null) {
    failures.push({
      test: match[1]!,
      message: 'cargo test failed',
      parser: 'cargo',
    })
  }
  const errRe = /error(?:\[E\d+\])?:\s+(.+)\n\s+-->\s+(\S+):(\d+):(\d+)/g
  while ((match = errRe.exec(text)) !== null) {
    failures.push({
      file: match[2]!,
      line: Number(match[3]),
      column: Number(match[4]),
      message: match[1]!.trim(),
      parser: 'cargo',
    })
  }
  return uniqueFailures(failures)
}

/** XO and ESLint put a location header above severity-bearing diagnostic rows. */
function parseStylishLint(text: string): CompiledFailure[] {
  const failures: CompiledFailure[] = []
  let file: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*(.+\.[cm]?[jt]sx?)(?::\d+:\d+)?\s*$/i.exec(line)
    if (header) {
      file = header[1]!.trim()
      continue
    }
    const row = /^\s*([✖×✗⚠])?[\uFE0E\uFE0F]?\s*(\d+):(\d+)\s+(?:(error|warning)\s+)?(.+?)\s*$/i.exec(line)
    if (!file || !row || row[1] === '⚠' || row[4]?.toLowerCase() === 'warning') continue
    if (!row[1] && row[4]?.toLowerCase() !== 'error') continue
    failures.push({file,line:Number(row[2]),column:Number(row[3]),message:row[5]!,parser:'stylish_lint'})
    if (failures.length >= 8) break
  }
  return uniqueFailures(failures)
}

function parseGenericFileLine(text: string): CompiledFailure[] {
  const failures: CompiledFailure[] = []
  const re = /(?<!\S)(\S+\.[A-Za-z0-9]+):(\d+)(?::(\d+))?:[ \t]*(.+)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const file = match[1]!
    if (/node_modules|^\d+$/.test(file)) continue
    // An optional column can backtrack into the message slot on a bare header.
    // A location alone is not evidence of a failure.
    if (/^\d+\s*$/.test(match[4]!)) continue
    failures.push({
      file,
      line: Number(match[2]),
      ...(match[3] ? { column: Number(match[3]) } : {}),
      message: match[4]!.trim(),
      parser: 'generic_file_line',
    })
    if (failures.length >= 8) break
  }
  return uniqueFailures(failures)
}

function extractAssertionMessage(text: string): string | undefined {
  const patterns = [
    /Expected[:\s]+([^\n]+)/i,
    /AssertionError[:\s]+([^\n]+)/,
    /Error[:\s]+([^\n]+)/,
    /E\s+AssertionError[:\s]+([^\n]+)/,
  ]
  for (const re of patterns) {
    const m = re.exec(text)
    if (m?.[1]) return m[1].trim()
  }
  return undefined
}

function uniqueFailures(failures: CompiledFailure[]): CompiledFailure[] {
  const seen = new Set<string>()
  const out: CompiledFailure[] = []
  for (const f of failures) {
    const key = `${f.parser}|${f.file ?? ''}|${f.line ?? ''}|${f.test ?? ''}|${f.message}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(f)
  }
  return out
}

function splitHeadTail(text: string): { head: string; tail: string } {
  if (text.length <= OBSERVATION_HEAD_CHARS + OBSERVATION_TAIL_CHARS) {
    return { head: text, tail: text.length > OBSERVATION_HEAD_CHARS ? text.slice(-OBSERVATION_TAIL_CHARS) : '' }
  }
  return {
    head: text.slice(0, OBSERVATION_HEAD_CHARS),
    tail: text.slice(-OBSERVATION_TAIL_CHARS),
  }
}

function appendStream(
  lines: string[],
  label: 'stdout' | 'stderr',
  present: boolean,
  head: string,
  tail: string,
): void {
  if (!present) {
    lines.push(`${label}: (empty)`)
    return
  }
  const needsTail = tail.length > 0 && tail !== head
  lines.push(`${label}_head:`)
  lines.push(clip(head, OBSERVATION_HEAD_CHARS))
  if (needsTail) {
    lines.push(`${label}_tail:`)
    lines.push(clip(tail, OBSERVATION_TAIL_CHARS))
  }
}

export function formatObservationExitCode(exitCode: number | null): string {
  return exitCode === null ? 'null' : String(exitCode)
}

function buildSummary(
  exitCode: number | null,
  failures: CompiledFailure[],
  stdoutPresent: boolean,
  stderrPresent: boolean,
  parserName?: string,
): string {
  if (exitCode === null) {
    return 'timed_out (still running; process exit code not available yet)'
  }
  if (exitCode === 0) {
    return `ok (stdout=${stdoutPresent ? 'yes' : 'no'}, stderr=${stderrPresent ? 'yes' : 'no'})`
  }
  if (parserName === 'test_loader') {
    return `test loader unavailable; no project test files executed; exit ${exitCode}`
  }
  if (failures.length > 0) {
    return `${failures.length} structured failure(s); exit ${exitCode}`
  }
  return `exit ${exitCode}; stdout=${stdoutPresent ? 'yes' : 'no'}; stderr=${stderrPresent ? 'yes' : 'no'}`
}

function buildRawRecord(
  command: string,
  exitCode: number | null,
  stdout: string,
  stderr: string,
): string {
  return [
    `command: ${command}`,
    `exit_code: ${formatObservationExitCode(exitCode)}`,
    '--- stdout ---',
    stdout,
    '--- stderr ---',
    stderr,
    '',
  ].join('\n')
}

export function isCredentialDeniedOutput(stderr: string | undefined): boolean {
  if (!stderr) return false
  return /DENY_CREDENTIAL_READ|AUTONOMY_DENIED:CLASS_D|credential store/i.test(stderr)
}

export function resolveContainedSpillPath(spillDir: string, fileName: string): string | null {
  const root = resolve(spillDir)
  const safeName = sanitizeId(fileName)
  const candidate = resolve(root, safeName)
  const rel = relative(root, candidate)
  if (rel.startsWith('..') || isAbsolute(rel)) return null
  if (normalize(candidate) !== candidate && candidate.includes(`..${sep}`)) return null
  return candidate
}

function persistSpillIfNeeded(
  input: CompileObservationInput,
  combined: string,
): string | undefined {
  if (input.denyRawSpill === true) return undefined
  if (isCredentialDeniedOutput(input.stderr)) return undefined
  const large =
    (input.stdout?.length ?? 0) + (input.stderr?.length ?? 0) >= OBSERVATION_SPILL_THRESHOLD
  if (!large) return undefined
  const name = `tool-output-${sanitizeId(input.toolCallId ?? input.tool)}.log`
  if (input.writeSpill) {
    try { return input.writeSpill(name, combined) }
    catch { return 'babel-artifact-unavailable' }
  }
  if (input.spillDir) {
    const path = resolveContainedSpillPath(input.spillDir, name)
    if (!path) return undefined
    mkdirSync(input.spillDir, { recursive: true })
    writeFileSync(path, combined, { encoding: 'utf8', mode: 0o600 })
    return path
  }
  return undefined
}

export function sanitizeSpillId(id: string): string {
  return sanitizeId(id)
}

function sanitizeId(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/\.{2,}/g, '_').replace(/^\.+/, '')
  return (cleaned.length > 0 ? cleaned : 'tool').slice(0, 80)
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n…(${text.length - max} more chars)`
}
