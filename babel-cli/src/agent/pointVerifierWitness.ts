import { parse, type AnyNode, type CallExpression, type ImportDeclaration } from 'acorn'
import { dataOnly } from './data-only.js'
import { checkedFileBytes } from '../utils/checkedFileRead.js'
import { isCredentialTargetPath } from '../authority/protectedPath.js'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { dirname, join, posix, relative, resolve } from 'node:path'
import { sha256Canonical } from '../acceptance/canonical.js'
import { discoverVerifierInputClosure } from '../evidence/revisionBoundReceipt.js'
import type { BoundChatVerifierReceipt } from '../evidence/chatRevisionBinding.js'
import { verifierExecutionFingerprint } from '../services/verifierIdentity.js'
import { parseStructuredVerifierCommand } from './completionGatePolicy.js'
import type { BehaviorLiteral, TaskBehaviorPoint } from './taskBehaviorPoint.js'
import { readVerifierCommandInput, verifierCommandInputFiles, type VerifierCommandInputOverrides } from './verifierCommandInputs.js'

function strictTestCommand(projectRoot: string, command: string, fs: VerifierCommandInputOverrides): string | undefined {
  const npmScript = /^npm\s+(?:run\s+)?([\w:.-]+)$/.exec(command)
  if (!npmScript) return command
  try {
    const exists = fs.exists ?? existsSync
    if (exists(join(projectRoot, '.npmrc'))) return undefined
    // npm prepends .bin directories from the package up to the filesystem root.
    // A local replacement is outside the frozen Node entry point.
    for (let dir = resolve(projectRoot); ; dir = dirname(dir)) {
      if (['node', 'node.cmd', 'node.exe', 'node.bat', 'node.com'].some(file =>
        exists(join(dir, 'node_modules', '.bin', file)))) return undefined
      if (dir === dirname(dir)) break
    }
    if (!fs.readFile && !lstatSync(join(projectRoot, 'package.json')).isFile()) return undefined
    const packageText = readVerifierCommandInput(projectRoot, 'package.json', fs)
    if (!packageText) return undefined
    const scripts = (JSON.parse(packageText) as { scripts?: Record<string, unknown> }).scripts
    const name = npmScript[1]!
    if (!scripts || Object.hasOwn(scripts, `pre${name}`) || Object.hasOwn(scripts, `post${name}`)) return undefined
    const script = scripts[name]
    // npm runs through the platform shell. Single quotes do not group argv
    // in the Windows default shell, even though the structured parser accepts them.
    return typeof script === 'string' && !script.includes("'") ? script.trim() : undefined
  } catch {
    return undefined
  }
}

const LEGACY_POINT_TARGET_PREFIX = 'node-test-point:v1:'
export const POINT_TARGET_PREFIX = 'node-test-point:v2:'

export function pointVerifierInputRefPrefix(command: string): string {
  return `babel:point-verifier-inputs:v1:${sha256Canonical(command.trim())}:`
}

type PointVerifierInput = { entry: string; testPath: string; checkDigest: string }
export type PointVerifierCase = PointVerifierInput & { test: string }
export type ExecutedPointClaim = Pick<PointVerifierWitness, 'target' | 'case' | 'modulePath' | 'point'>
/** New non-number literals use tagged objects so they cannot collide with sentinels. */
type TaggedLiteral = { literal: 'string'; value: string } | { literal: 'boolean'; value: boolean } | { literal: 'null' }
export type PointValue = number | '-0' | TaggedLiteral
export type JournalPoint = Omit<TaskBehaviorPoint, 'args' | 'expected'> & {
  modulePath?: string
  args: PointValue[]
  expected: PointValue
}

function journalValue(value: BehaviorLiteral): PointValue {
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : value
  if (typeof value === 'string') return { literal: 'string', value }
  if (typeof value === 'boolean') return { literal: 'boolean', value }
  return { literal: 'null' }
}

/** Numeric values keep their historical JSON representation for target stability. */
function journalPoint(point: TaskBehaviorPoint & { modulePath?: string }): JournalPoint {
  return { ...point, args: point.args.map(journalValue), expected: journalValue(point.expected) }
}

function nodeTestPaths(entry: string): string[] | undefined {
  const parsed = parseStructuredVerifierCommand(entry)
  if (parsed?.executable !== 'node' || parsed.args[0] !== '--test') return
  const start = parsed.args[1] === '--test-reporter=tap' ? 2 : 1
  const paths = parsed.args.slice(start).map(path => path.replace(/^\.\//, ''))
  if (!paths.length || paths.length > 16 || paths.some(path => !/^[\w ./-]+\.[cm]?js$/.test(path))) return
  if (new Set(paths).size !== paths.length || paths.some(path =>
    path.startsWith('-') || path.split('/').some(part => !part || part === '.' || part === '..'),
  )) return
  return paths
}

const DEFAULT_NODE_TEST_ENTRY = /^node --test(?: --test-reporter=tap)?$/

// Only a fixed npm entry with a fully enumerable project can supply implicit
// cases. The host still has to observe exactly the registered names at exit.
function defaultPointInputs(root: string): Map<string, string> | undefined {
  const closure = discoverVerifierInputClosure(root, true)
  if (closure.mode !== 'bound') return
  const paths = closure.paths.filter(path =>
    /(?:^|\/)test\/.*\.[cm]?[jt]s$|(?:^|\/)(?:test|test-[^/]+|[^/]+[._-]test)\.[cm]?[jt]s$/i.test(path))
  if (!paths.length || paths.length > 16 || paths.some(path => !/^[\w ./-]+\.[cm]?js$/.test(path))) return
  return new Map(paths.map(path => [path, closure.digests[path]!]))
}

/** Raw SHA-256 digests to protect only for an already admitted npm suite. */
export function discoveredPointInputs(
  root: string, command: string, fs: VerifierCommandInputOverrides = {},
): ReadonlyMap<string, string> | undefined {
  const entry = strictTestCommand(root, command, fs)
  return entry && command !== entry && DEFAULT_NODE_TEST_ENTRY.test(entry) ? defaultPointInputs(root) : undefined
}

/** Whether the entry names a bounded explicit Node file list supported for point proof. */
export function isExplicitPointEntry(entry: string): boolean {
  return nodeTestPaths(entry) !== undefined
}

function pointTargetForJournalPoint(
  test: PointVerifierCase, path: string, point: JournalPoint,
): string {
  return POINT_TARGET_PREFIX + sha256Canonical({ ...test, path, point })
}

/** Bind a frozen raw point to one exact behavioral point. */
export function pointTargetForCase(
  test: PointVerifierCase, path: string, point: TaskBehaviorPoint & { modulePath?: string },
): string {
  return pointTargetForJournalPoint(test, path, journalPoint(point))
}

/** Recompute a durable journal point (already tagged) without double-encoding it. */
export function journaledPointTargetForCase(
  test: PointVerifierCase, path: string, point: JournalPoint,
): string {
  return pointTargetForJournalPoint(test, path, point)
}

/** Commit the exact runner entry and test bytes independently of the case requested later. */
export function pointVerifierCaseInputDigest(input: PointVerifierInput): string {
  return sha256Canonical({ entry: input.entry, testPath: input.testPath, checkDigest: input.checkDigest })
}

export function pointVerifierCaseRef(inputRef: string, target: string): string {
  return `${inputRef}:${sha256Canonical(target)}`
}

/** Freeze protected Node test inputs and let admission prove a case against those same bytes. */
export function snapshotPointVerifierInputs(
  root: string, command: string, protectedPaths: ReadonlySet<string>,
): {
  inputRef: (testCase: PointVerifierCase) => string
  caseRefs: string[]
  fs: VerifierCommandInputOverrides
} | undefined {
  const contents = new Map<string, string | null>()
  const fs: VerifierCommandInputOverrides = { readFile: absolute => {
    if (!contents.has(absolute)) {
      const path = relative(root, absolute).replaceAll('\\', '/')
      let content: string | null = null
      if (protectedPaths.has(path)) {
        try {
          const stat = lstatSync(absolute)
          if (stat.isFile() && stat.size <= 256_000) content = readVerifierCommandInput(root, path)
        } catch { /* An unproved input cannot establish a binding. */ }
      }
      contents.set(absolute, content)
    }
    return contents.get(absolute) ?? null
  } }
  const suite = readPointSuite(root, command, fs, true)
  if (!suite) return
  const inputs = Object.fromEntries(suite.files.map(file => [file.path, sha256Canonical(file.content)]))
  if (command !== suite.entry || protectedPaths.has('package.json')) {
    const manifest = readVerifierCommandInput(root, 'package.json', fs)
    if (manifest === null || manifest.length > 256_000) return
    inputs['package.json'] = sha256Canonical(manifest)
  }
  const inputsDigest = sha256Canonical(inputs)
  const inputRef = (testCase: PointVerifierCase) =>
    `${pointVerifierInputRefPrefix(command)}${pointVerifierCaseInputDigest(testCase)}:${inputsDigest}`
  const caseRefs = new Set<string>()
  for (const file of suite.files) {
    for (const { actual, expected } of file.cases) {
      if (expected === undefined) continue
      const property = actual?.type === 'Identifier' ? actual : undefined
      const call = actual?.type === 'CallExpression' ? actual : undefined
      const binding = property ? property.name : call?.callee.type === 'Identifier' ? call.callee.name : undefined
      if (!binding) continue
      const imported = file.localImports.find(item => item.binding === binding)
      const args = call ? call.arguments.map(literalNodeValue) : []
      if (!imported || !args.every((arg): arg is BehaviorLiteral => arg !== undefined)) continue
      const witness = witnessForSuite(root, command, suite, {
        modulePath: imported.path, symbol: imported.symbol, args, expected,
        ...(property ? { property: true as const } : {}),
      }, fs)
      if (witness) caseRefs.add(pointVerifierCaseRef(inputRef(witness.case), witness.target))
    }
  }
  return { inputRef, caseRefs: [...caseRefs], fs }
}

/** Retained objectives keep their original point identity until resubmitted. */
export function isLegacyPointTarget(target: string | undefined): boolean {
  return target?.startsWith(LEGACY_POINT_TARGET_PREFIX) ?? false
}

export interface PointVerifierWitness {
  target: string
  case: PointVerifierCase
  modulePath: string
  point: JournalPoint
  entry: string
  npmScript: boolean
  testNames: string[]
}

function matchesDeclaredEntry(projectRoot: string, target: string, fs: VerifierCommandInputOverrides): boolean {
  const manifest = readVerifierCommandInput(projectRoot, 'package.json', fs)
  if (manifest === null) return !(fs.exists ?? existsSync)(join(projectRoot, 'package.json'))
  const { main, exports } = JSON.parse(manifest) as { main?: unknown; exports?: unknown }
  if (main === undefined && exports === undefined) return true
  // A package can expose different entries by condition or subpath. Without an
  // explicit task path, do not guess which of those entries is the objective.
  const entry = exports ?? main
  return typeof entry === 'string' && posix.normalize(entry) === target
}

// Other modules may use the same word in comments or local parameters.
// Only rule them out when their named exports are statically enumerable.
// Dynamic, CommonJS, wildcard and unsupported declarations stay ambiguous.
function unrelatedModule(source: string, symbol: string): boolean {
  if (!source.includes(symbol) && !/\\u|\bexport\s*\*/.test(source)) return true
  if (source.length > 256_000) return false
  try {
    const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
    return ast.body.every(statement => {
      if (statement.type === 'ImportDeclaration') return true
      if (statement.type !== 'ExportNamedDeclaration') return false
      const declaration = statement.declaration
      if (!declaration) return statement.specifiers.every(({ exported }) =>
        (exported.type === 'Identifier' ? exported.name : exported.value) !== symbol)
      if (declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration') {
        return declaration.id?.name !== symbol
      }
      return declaration.type === 'VariableDeclaration' && declaration.declarations.every(({ id }) =>
        id.type === 'Identifier' && id.name !== symbol)
    })
  } catch { return false }
}

function uniquelyNamedTarget(
  projectRoot: string,
  testPaths: readonly string[],
  targetPath: string,
  symbol: string,
  fs: VerifierCommandInputOverrides,
): boolean {
  const closure = discoverVerifierInputClosure(projectRoot)
  if (closure.mode !== 'bound' || !closure.paths.includes(targetPath) ||
    !matchesDeclaredEntry(projectRoot, targetPath, fs)) return false
  for (const path of closure.paths) {
    if (testPaths.includes(path) || path === targetPath || !/\.[cm]?[jt]sx?$/i.test(path)) continue
    const source = readVerifierCommandInput(projectRoot, path, fs)
    if (source === null || !unrelatedModule(source, symbol)) return false
  }
  return true
}

function numericLiteral(node: AnyNode | undefined): number | undefined {
  const negative = node?.type === 'UnaryExpression' && node.operator === '-'
  const literal = negative ? node.argument : node
  if (literal?.type !== 'Literal' || typeof literal.value !== 'number' || !Number.isFinite(literal.value)) return
  return negative ? -literal.value : literal.value
}

/** Literal value admitted as a call argument or expected operand of a point assertion. */
function literalNodeValue(node: AnyNode | undefined): BehaviorLiteral | undefined {
  const numeric = numericLiteral(node)
  if (numeric !== undefined) return numeric
  if (!node) return undefined
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    const cooked = node.quasis[0]!.value.cooked
    return typeof cooked === 'string' ? cooked : undefined
  }
  if (node.type !== 'Literal') return undefined
  if (typeof node.value === 'string' || typeof node.value === 'boolean' || node.value === null) return node.value
  return undefined
}

function sameLiteralValue(expected: BehaviorLiteral, actual: BehaviorLiteral | undefined): boolean {
  return actual !== undefined && Object.is(expected, actual)
}

// Fold only bounded, pure arithmetic on finite Numbers. Preserve JS rounding
// and signed zero, and reject non-finite intermediates even if the result is finite.
function numericExpectation(node: AnyNode | undefined, depth = 0): number | undefined {
  if (node?.type !== 'BinaryExpression') return numericLiteral(node)
  if (depth >= 8) return
  const left = numericExpectation(node.left, depth + 1)
  const right = numericExpectation(node.right, depth + 1)
  if (left === undefined || right === undefined) return
  let result: number
  switch (node.operator) {
    case '+': result = left + right; break
    case '-': result = left - right; break
    case '*': result = left * right; break
    case '/': result = left / right; break
    case '%': result = left % right; break
    default: return
  }
  return Number.isFinite(result) ? result : undefined
}

function calledName(call: CallExpression): string | undefined {
  return !call.optional && call.callee.type === 'Identifier' ? call.callee.name : undefined
}

function defaultImports(imports: ImportDeclaration[], module: string): string[] {
  return imports.filter(item => item.source.value === module).flatMap(item =>
    item.specifiers.filter(specifier => specifier.type === 'ImportDefaultSpecifier').map(specifier => specifier.local.name),
  )
}

function simpleAssertion(test: CallExpression, bindings: ReadonlySet<string>): {
  assertion: CallExpression
  initializer?: CallExpression
} | undefined {
  const [name, callback] = test.arguments
  if (test.arguments.length !== 2 || name?.type !== 'Literal' || typeof name.value !== 'string') return undefined
  if (callback?.type !== 'ArrowFunctionExpression' && callback?.type !== 'FunctionExpression') return undefined
  if (callback.params.length || (callback.type === 'FunctionExpression' && (callback.generator || callback.id))) return undefined
  if (callback.body.type !== 'BlockStatement') {
    return callback.body.type === 'CallExpression' && !callback.body.optional ? { assertion: callback.body } : undefined
  }
  const statements = callback.body.body
  const final = statements.at(-1)
  if (final?.type !== 'ExpressionStatement' || final.expression.type !== 'CallExpression' || final.expression.optional) return
  const assertion = final.expression
  if (statements.length === 1) return { assertion }

  // Inline only one unshadowed result used directly by the next assertion.
  // The case digest still commits to the original bytes, including the declaration.
  const first = statements[0]
  if (statements.length !== 2 || first?.type !== 'VariableDeclaration' ||
      first.kind !== 'const' || first.declarations.length !== 1) return
  const declaration = first.declarations[0]
  const [actual] = assertion.arguments
  if (declaration?.id.type !== 'Identifier' || bindings.has(declaration.id.name) ||
      declaration.init?.type !== 'CallExpression' || !calledName(declaration.init) ||
      assertion.arguments.length !== 2 || actual?.type !== 'Identifier' || actual.name !== declaration.id.name) return
  return { assertion, initializer: declaration.init }
}

type PointTestFile = {
  path: string
  content: string
  imports: ImportDeclaration[]
  localImports: { path: string; symbol: string; binding: string }[]
  cases: {
    name: string
    actual: AnyNode | undefined
    expected: BehaviorLiteral | undefined
    viaConst: boolean
    arithmetic: boolean
  }[]
}

type PointSuite = { entry: string; files: PointTestFile[]; testNames: string[]; suiteDigest?: string; discovered: boolean }

function readPointSuite(
  projectRoot: string, command: string, fs: VerifierCommandInputOverrides, snapshot = false,
): PointSuite | undefined {
  const entry = strictTestCommand(projectRoot, command, fs)
  if (!entry) return
  const discovered = command !== entry && DEFAULT_NODE_TEST_ENTRY.test(entry)
  const paths = discovered ? [...(defaultPointInputs(projectRoot)?.keys() ?? [])] : nodeTestPaths(entry)
  if (!paths?.length) return
  if (!discovered) {
    const inputs = verifierCommandInputFiles(projectRoot, entry, fs)
    if (paths.some(path => !inputs.includes(path))) return
  }
  const files: PointTestFile[] = []
  const registered = new Set<string>()
  try {
    const multi = paths.length > 1 || discovered
    const fileNames = new Set(paths.map(path => posix.basename(path)))
    // Node resolves imports from the physical test location. A different
    // directory can supply a different module under the same relative name.
    const realpath = fs.realpath ?? realpathSync.native
    const root = realpath(projectRoot)
    if (!root || paths.some(path => {
      const resolved = realpath(join(projectRoot, path))
      return !resolved || relative(root, resolved).replaceAll('\\', '/') !== path
    })) return
    for (const path of paths) {
      const content = readVerifierCommandInput(projectRoot, path, fs)
      if (content === null || content.length > 256_000) return
      const ast = parse(content, { ecmaVersion: 'latest', sourceType: 'module' })
      if ((multi || snapshot) && ast.body.length > 128) return
      const imports = ast.body.filter(node => node.type === 'ImportDeclaration')
      const testBindings = [
        ...defaultImports(imports, 'node:test'),
        ...imports.filter(item => item.source.value === 'node:test').flatMap(item => item.specifiers.flatMap(specifier =>
          specifier.type === 'ImportSpecifier' && specifier.imported.type === 'Identifier' &&
          ['test', 'it'].includes(specifier.imported.name) ? [specifier.local.name] : [],
        )),
      ]
      const assertBindings = defaultImports(imports, 'node:assert/strict')
      const localImports = imports.flatMap(item => {
        const source = item.source.value
        if (typeof source !== 'string' || !/^\.{1,2}\/[\w./-]+\.[cm]?js$/.test(source)) return []
        const target = posix.normalize(posix.join(posix.dirname(path), source))
        if (paths.includes(target) || !verifierCommandInputFiles(projectRoot, `node ${target}`, fs).includes(target)) return []
        return item.specifiers.flatMap(specifier =>
          specifier.type === 'ImportSpecifier' && specifier.imported.type === 'Identifier'
            ? [{ path: target, symbol: specifier.imported.name, binding: specifier.local.name }] : [],
        )
      })
      const bindings = new Set(imports.flatMap(item => item.specifiers.map(specifier => specifier.local.name)))
      const cases: PointTestFile['cases'] = []
      for (const node of ast.body) {
        if (node.type === 'ImportDeclaration' || node.type === 'EmptyStatement') continue
        if (node.type !== 'ExpressionStatement' || node.expression.type !== 'CallExpression' ||
          !testBindings.includes(calledName(node.expression) ?? '')) return
        const parsed = simpleAssertion(node.expression, bindings)
        if (!parsed) return
        const { assertion, initializer } = parsed
        if (assertion.callee.type !== 'MemberExpression' ||
          assertion.callee.computed || assertion.callee.optional ||
          assertion.callee.object.type !== 'Identifier' || !assertBindings.includes(assertion.callee.object.name) ||
          assertion.callee.property.type !== 'Identifier' ||
          !['equal', 'strictEqual'].includes(assertion.callee.property.name)) return
        const name = node.expression.arguments[0]
        if (name?.type !== 'Literal' || typeof name.value !== 'string' || registered.has(name.value) ||
          // Call-shaped titles must survive the reporter verbatim. Exclude
          // directive markers, escapes, controls and line breaks as before.
          !/^[\p{L}\p{N} ._'(),-]{1,120}$/u.test(name.value) || name.value !== name.value.trim()) return
        // Node can report an empty child as a successful file summary.
        if (fileNames.has(name.value)) return
        registered.add(name.value)
        const [actual, expected] = assertion.arguments
        cases.push({
          name: name.value,
          actual: assertion.arguments.length === 2 ? initializer ?? actual : undefined,
          expected: expected?.type === 'BinaryExpression' ? numericExpectation(expected) : literalNodeValue(expected),
          viaConst: !!initializer,
          arithmetic: expected?.type === 'BinaryExpression',
        })
      }
      // A file that doesn't register a case cannot be accounted for by the report.
      if (multi && cases.length === 0) return
      files.push({ path, content, imports, localImports, cases })
    }
    if (multi && registered.size > 1024) return
    const suiteDigest = multi ? sha256Canonical(files.map(({ path, content }) => ({ path, content }))) : undefined
    return { entry, files, testNames: [...registered], discovered, ...(suiteDigest ? { suiteDigest } : {}) }
  } catch { return }
}

/**
 * An unspecified current or focused test is useful only when the frozen suite
 * identifies exactly one direct numeric observation of one unambiguous export.
 * The caller must independently establish the requested relation.
 */
export function soleNumericObservation(
  root: string, command: string, fs: VerifierCommandInputOverrides,
): (TaskBehaviorPoint & { modulePath: string; args: number[]; expected: number }) | undefined {
  const suite = readPointSuite(root, command, fs)
  if (!suite || suite.files.length !== 1 || suite.testNames.length !== 1) return
  const file = suite.files[0]!
  const { actual, expected } = file.cases[0]!
  if (typeof expected !== 'number') return
  const call = actual?.type === 'CallExpression' ? actual : undefined
  const binding = call ? calledName(call) : actual?.type === 'Identifier' ? actual.name : undefined
  const imported = file.localImports.find(item => item.binding === binding)
  if (!imported || !uniquelyNamedTarget(root, [file.path], imported.path, imported.symbol, fs)) return
  const args = (call?.arguments ?? []).map(numericLiteral)
  if (!args.every((arg): arg is number => arg !== undefined)) return
  return { modulePath: imported.path, symbol: imported.symbol, args, expected,
    ...(!call ? { property: true as const } : {}) }
}

function supportedPointSuiteFile(
  file: PointTestFile,
  modulePath: string,
): boolean {
  // The report identifies titles, not their source file. Keep the entire list
  // enumerable: no foreign test helpers or callbacks that can register tests.
  return file.imports.every(item => item.source.value === 'node:test' || item.source.value === 'node:assert/strict' ||
    (item.specifiers.length > 0 && item.specifiers.every(specifier => file.localImports.some(imported =>
      imported.binding === specifier.local.name &&
      imported.path === modulePath,
    )))) && file.cases.every(({ actual, expected }) => {
    if (expected === undefined) return false
    if (numericExpectation(actual) !== undefined) return true
    const bindingReference = actual?.type === 'Identifier'
      ? actual.name
      : actual?.type === 'CallExpression' && actual.arguments.every(arg => literalNodeValue(arg) !== undefined)
        ? calledName(actual)
        : undefined
    return bindingReference !== undefined &&
      file.localImports.some(imported => imported.binding === bindingReference)
  })
}

// An exact, immutable literal remains visible alongside optional diagnostics.
// Only accept a positive environment flag with one direct output call. No
// alternate branch, user callback, assignment, throw, exit or dynamic input.
// This applies after execution only and is never part of the execution policy.
function optionalDiagnostic(node: AnyNode, writers: Set<string>): boolean {
  if (node.type !== 'IfStatement' || node.alternate) return false
  const flag = node.test
  if (flag.type !== 'MemberExpression' || flag.computed || flag.object.type !== 'MemberExpression' ||
      flag.object.computed || flag.object.property.type !== 'Identifier' || flag.object.property.name !== 'env' ||
      flag.object.object.type !== 'Identifier' || flag.object.object.name !== 'process') return false
  const branch = node.consequent.type === 'BlockStatement' && node.consequent.body.length === 1
    ? node.consequent.body[0] : node.consequent
  if (branch?.type !== 'ExpressionStatement' || branch.expression.type !== 'CallExpression') return false
  const output = branch.expression.callee
  const logger = output.type === 'MemberExpression' && !output.computed && output.object.type === 'Identifier' &&
    output.object.name === 'console' && output.property.type === 'Identifier' &&
    ['log', 'info', 'debug', 'warn', 'error'].includes(output.property.name)
  if (!logger && !(output.type === 'Identifier' && writers.has(output.name))) return false
  const constant = (arg: AnyNode): boolean => {
    if (arg.type === 'BinaryExpression' && arg.operator === '+') return constant(arg.left) && constant(arg.right)
    if (arg.type !== 'CallExpression') return literalNodeValue(arg) !== undefined
    const method = arg.callee
    return method.type === 'MemberExpression' && !method.computed && method.property.type === 'Identifier' &&
      method.property.name === 'repeat' && typeof literalNodeValue(method.object) === 'string' &&
      arg.arguments.length === 1 && numericLiteral(arg.arguments[0]) !== undefined
  }
  return branch.expression.arguments.every(constant)
}

// A test process has its own environment. A conditional export can return one
// value under a runner and another when imported by the user. Require a direct
// immutable literal or a closed expression over local, data-only dependencies.
// Capture optional diagnostics at admission and demand an identical digest
// at settlement. An edit cannot add an output hook and still pass as ordinary
// instrumentation. These checks never grant execution.
function pointSourceEvidence(
  projectRoot: string, path: string, point: TaskBehaviorPoint, settling: boolean,
): { diagnosticDigest?: string } | undefined {
  const evidence: { diagnosticDigest?: string } = {}
  if (!settling && !point.property) return evidence
  const root = realpathSync.native(projectRoot)
  const visited = new Set<string>()
  const visit = (name: string): boolean => {
    if (visited.has(name)) return true
    if (visited.size >= 32 || !/^(?:[\w-]+\/)*[\w-][\w.-]*\.m?js$/.test(name) ||
        name.split('/').includes('node_modules') || isCredentialTargetPath(name)) return false
    visited.add(name)
    const file = join(root, name)
    const bytes = checkedFileBytes(file, 256_000, () => realpathSync.native(file) === file)
    if (!bytes) return false
    const source = bytes.toString()
    if (!Buffer.from(source).equals(bytes)) return false
    const { body } = parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
    let fixed = false
    const writers = new Set<string>()
    if (path === name && point.property) {
      for (const item of body) {
        if (item.type !== 'ImportDeclaration' || item.source.value !== 'node:fs') continue
        for (const specifier of item.specifiers) {
          if (specifier.type !== 'ImportSpecifier' || specifier.imported.type !== 'Identifier' ||
              specifier.imported.name !== 'appendFileSync') return false
          writers.add(specifier.local.name)
        }
      }
      const hooks = body.filter(item => optionalDiagnostic(item, writers)).map(item => source.slice(item.start, item.end))
      if (hooks.length) evidence.diagnosticDigest = sha256Canonical(hooks)
      if (!settling) return true
      for (const item of body) {
        if (item.type !== 'ExportNamedDeclaration' || item.declaration?.type !== 'VariableDeclaration') continue
        const subject = item.declaration.declarations.find(binding =>
          binding.id.type === 'Identifier' && binding.id.name === point.symbol)
        const literal = literalNodeValue(subject?.init ?? undefined)
        if (literal === undefined) continue
        if (!sameLiteralValue(point.expected, literal) || item.declaration.kind !== 'const') return false
        fixed = true
      }
    }
    const names = new Set(['Math', 'Number', 'String', 'Boolean', 'undefined'])
    for (const item of body) {
      if (item.type === 'EmptyStatement') continue
      if (item.type === 'ImportDeclaration') {
        const from = item.source.value
        if (fixed && from === 'node:fs' && writers.size && evidence.diagnosticDigest) continue
        if (typeof from !== 'string' || !/^(?:\.\/|(?:\.\.\/)+)(?:[\w-]+\/)*[\w-][\w.-]*\.m?js$/.test(from) ||
            !visit(posix.join(posix.dirname(name), from))) return false
        for (const specifier of item.specifiers) {
          if (specifier.type !== 'ImportSpecifier' || names.has(specifier.local.name)) return false
          names.add(specifier.local.name)
        }
      } else if (item.type === 'ExportNamedDeclaration' && !item.declaration && !item.source) {
        if (!item.specifiers.every(spec => spec.local.type === 'Identifier' && names.has(spec.local.name))) return false
      } else if (!dataOnly(item, names) && !(fixed && optionalDiagnostic(item, writers))) return false
    }
    return !evidence.diagnosticDigest || !(names.has('process') || names.has('console'))
  }
  try {
    return visit(path) || !settling ? evidence : undefined
  } catch {
    return settling ? undefined : {}
  }
}

function witnessForSuite(
  projectRoot: string,
  command: string,
  suite: PointSuite,
  point: TaskBehaviorPoint & { modulePath?: string },
  fs: VerifierCommandInputOverrides,
  frozenTarget?: string,
): PointVerifierWitness | undefined {
  try {
    if (point.sentenceInitial) {
      const lower = point.symbol.toLowerCase()
      const imports = suite.files.flatMap(file => file.localImports.filter(item =>
        (!point.modulePath || item.path === point.modulePath) && item.symbol.toLowerCase() === lower))
      const match = imports[0]
      if (!match || imports.some(item => item.symbol !== match.symbol || item.path !== match.path)) return
      if (match.symbol !== point.symbol) {
        if (match.symbol !== lower) return
        const content = readVerifierCommandInput(projectRoot, match.path, fs)
        if (!content || !unrelatedModule(content, point.symbol) ||
            (!point.modulePath && !uniquelyNamedTarget(projectRoot, suite.files.map(file => file.path), match.path, point.symbol, fs))) return
        point = { ...point, symbol: lower }
      }
    }
    // Only one discovered test file may supply an omitted implementation
    // path. The complete suite is frozen and the imported binding must still
    // be unique across the project and agree with its package entry below.
    if (suite.discovered && !point.modulePath && suite.files.length !== 1) return
    const testPaths = suite.files.map(file => file.path)
    if (suite.files.some(file => file.localImports.filter(item =>
      item.symbol === point.symbol &&
      (point.modulePath === undefined ||
        point.modulePath === item.path)).length > 1)) return
    const matches = suite.files.flatMap(file => {
      const importedTarget = file.localImports.find(item => item.symbol === point.symbol && (!point.modulePath || point.modulePath === item.path))
      if (!importedTarget) return []
      return file.cases.filter(({ actual, expected }) => {
        if (expected === undefined || !Object.is(point.expected, expected)) return false
        if (point.property) {
          return point.args.length === 0 && actual?.type === 'Identifier' && actual.name === importedTarget.binding
        }
        return actual?.type === 'CallExpression' &&
          calledName(actual) === importedTarget.binding && actual.arguments.length === point.args.length &&
          point.args.every((value, index) => sameLiteralValue(value, literalNodeValue(actual.arguments[index])))
      }).map(({ name, arithmetic }) => ({ file, name, arithmetic, modulePath: importedTarget.path }))
    })
    // The literal-only resolver could freeze one direct case beside arithmetic
    // assertions. Only settlement can reuse that exact target. A const body
    // was never admissible in those suites, even as a sibling.
    const viaConst = suite.files.some(item => item.cases.some(test => test.viaConst))
    const eligible = frozenTarget && matches.length > 1 && !viaConst
      ? matches.filter(match => !match.arithmetic) : matches
    if (eligible.length !== 1) return
    const { file, name, arithmetic, modulePath } = eligible[0]!
    // New shapes use the same enumerable suite restrictions as multi-file proofs.
    // Existing single-file numeric literal cases retain their original admission rules.
    // Even an old numeric case must not settle with an untrusted helper:
    // importing a sibling can mutate the shared node:assert/strict object.
    const strict = frozenTarget || suite.suiteDigest || arithmetic || viaConst || Boolean(point.property) ||
      typeof point.expected !== 'number' || point.args.some(arg => typeof arg !== 'number')
    if (strict && !suite.files.every(testFile => supportedPointSuiteFile(testFile, modulePath))) return
    if (point.modulePath
      ? modulePath !== point.modulePath
      : !uniquelyNamedTarget(projectRoot, testPaths, modulePath, point.symbol, fs)) return
    const evidence = !frozenTarget && fs.readFile ? {} : pointSourceEvidence(projectRoot, modulePath, point, !!frozenTarget)
    if (!evidence) return
    const suiteDigest = suite.suiteDigest ?? sha256Canonical(file.content)
    const checkDigest = evidence.diagnosticDigest ? sha256Canonical([suiteDigest, evidence.diagnosticDigest]) : suiteDigest
    const testCase = { entry: suite.entry, testPath: file.path, test: name, checkDigest }
    const recordedPoint = journalPoint(point)
    const target = pointTargetForJournalPoint(testCase, modulePath, recordedPoint)
    if (frozenTarget !== undefined && target !== frozenTarget) return
    return {
      target, case: testCase, modulePath,
      point: recordedPoint, entry: suite.entry, npmScript: command !== suite.entry, testNames: suite.testNames,
    }
  } catch { return }
}

/**
 * Bind exactly one supported literal assertion in a fixed, pre-existing Node test
 * invocation. The governed receipt still decides what actually ran and passed.
 */
export function pointVerifierWitness(
  projectRoot: string,
  command: string,
  point: TaskBehaviorPoint & { modulePath?: string },
  fs: VerifierCommandInputOverrides,
): PointVerifierWitness | undefined {
  const suite = readPointSuite(projectRoot, command, fs)
  if (suite) return witnessForSuite(projectRoot, command, suite, point, fs)
}

/** Recheck a previously bound case at settlement without admitting a new target. */
export function revalidatePointVerifierWitness(
  projectRoot: string,
  command: string,
  point: TaskBehaviorPoint & { modulePath?: string },
  frozenTarget: string,
): PointVerifierWitness | undefined {
  const suite = readPointSuite(projectRoot, command, {})
  if (suite) return witnessForSuite(projectRoot, command, suite, point, {}, frozenTarget)
}

/** Reconcile the complete runner report with the frozen registration, not an isolated stdout marker. */
export function nodePointExecuted(stdout: string, witness: Pick<PointVerifierWitness, 'entry' | 'npmScript' | 'testNames'>): boolean {
  const report = nodePointReport(stdout, witness.npmScript ? witness.entry : undefined)
  return report !== undefined && report.length === witness.testNames.length &&
    witness.testNames.every(name => report.includes(name))
}

/** Read only a complete passing runner report, retaining no arbitrary stdout. */
export function nodePointReport(stdout: string, npmEntry?: string): string[] | undefined {
  const lines = stdout.trim().split(/\r?\n/).filter(line => line.trim() !== '')
  if (npmEntry !== undefined) {
    if (!lines[0]?.startsWith('> ') || lines[1] !== `> ${npmEntry}`) return
    lines.splice(0, 2)
  }
  const isTap = lines[0] === 'TAP version 13'
  const prefix = isTap ? '#' : 'ℹ'
  const plan = lines.at(-8)
  const count = Number(new RegExp(`^${prefix} tests (\\d+)$`).exec(plan ?? '')?.[1])
  if (!Number.isSafeInteger(count) || count < 1 || count > 1024) return
  const footer = [
    ...(isTap ? [`1..${count}`] : []),
    `${prefix} tests ${count}`, `${prefix} suites 0`, `${prefix} pass ${count}`,
    ...['fail', 'cancelled', 'skipped', 'todo'].map(label => `${prefix} ${label} 0`),
  ]
  if (!/^(?:#|ℹ) duration_ms \d+(?:\.\d+)?$/.test(lines.at(-1) ?? '') ||
      !lines.at(-1)?.startsWith(prefix)) return
  const summary = lines.slice(-footer.length - 1, -1)
  if (summary.length !== footer.length || summary.some((line, index) => line !== footer[index])) return

  const caseRows = lines.slice(isTap ? 1 : 0, -footer.length - 1)
  const results = caseRows.flatMap(line => {
    if (isTap) return /^ok \d+ - (.+)$/.exec(line)?.[1] ?? []
    return /^✔ (.+) \(\d+(?:\.\d+)?ms\)$/.exec(line)?.[1] ?? []
  })
  // A second reporter or plan in the body is ambiguous, even if its rows look green.
  if (caseRows.some(line => /^(?:not ok\b|✖|Bail out!|TAP version )|^\d+\.\.\d+|^(?:#|ℹ) (?:tests|pass|fail) \d+/.test(line))) return
  if (results.length === count && new Set(results).size === count) return results
}

/** Hash passing case names at the independent physical tool settlement boundary. */
export function settledNodePointReport(stdout: string): string[] | undefined {
  const lines = stdout.trim().split(/\r?\n/).filter(line => line.trim() !== '')
  const entry = lines[0]?.startsWith('> ') && lines[1]?.startsWith('> ') ? lines[1].slice(2) : undefined
  const npmEntry = entry && (DEFAULT_NODE_TEST_ENTRY.test(entry) || nodeTestPaths(entry)) ? entry : undefined
  return nodePointReport(stdout, npmEntry)?.map(name => sha256Canonical(name))
}

/** A later same-scope run without this case must not inherit an earlier case result. */
export function retainCurrentPointReceipts(receipts: readonly BoundChatVerifierReceipt[]): BoundChatVerifierReceipt[] {
  const currentReceipts = receipts.filter(receipt => {
    if (isLegacyPointTarget(receipt.target)) return false
    if (!receipt.target?.startsWith(POINT_TARGET_PREFIX)) return true
    const order = receipt.order
    const command = verifierExecutionFingerprint(receipt.command)
    if (!order || !command) return false
    return !receipts.some(other =>
      other.order?.sessionId === order.sessionId && other.order.seq > order.seq &&
      other.working_directory === receipt.working_directory && other.environment_policy === receipt.environment_policy &&
      other.executionContext?.environmentFingerprint === receipt.executionContext?.environmentFingerprint &&
      verifierExecutionFingerprint(other.command) === command,
    )
  })
  return currentReceipts.flatMap(receipt => {
    if (!receipt.target?.startsWith(POINT_TARGET_PREFIX) ||
        !Array.isArray(receipt.additionalPointTargets) || receipt.exit_code !== 0) return [receipt]
    // Only project cases after selecting the current physical attempt. The
    // event, disposition, execution context and revision remain the same.
    const targets = new Set(receipt.additionalPointTargets.filter(target =>
      typeof target === 'string' && target.startsWith(POINT_TARGET_PREFIX) &&
      /^[a-f0-9]{64}$/.test(target.slice(POINT_TARGET_PREFIX.length)),
    ))
    targets.delete(receipt.target)
    return [receipt, ...[...targets].map(target => ({ ...receipt, target }))]
  })
}
