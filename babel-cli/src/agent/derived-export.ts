import { parse, type AnyNode } from 'acorn'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isCredentialTargetPath } from '../authority/protectedPath.js'
import { checkedFileBytes } from '../utils/checkedFileRead.js'
import { pointRequestBody, type TaskBehaviorPoint } from './taskBehaviorPoint.js'
import { soleNumericObservation } from './pointVerifierWitness.js'
import type { VerifierCommandInputOverrides } from './verifierCommandInputs.js'

// Names that specify a unique arithmetic relation on one numeric export.
// An arbitrary new export needs its own independent behavioral specification.
const factors = new Map([['double', 2], ['doubled', 2], ['twice', 2], ['triple', 3],
  ['tripled', 3], ['quadrupled', 4], ['half', 0.5], ['halved', 0.5], ['negated', -1]])

function literal(node: AnyNode): number | undefined {
  const sign = node.type === 'UnaryExpression' && node.operator === '-'
  const operand = sign ? node.argument : node
  if (operand.type !== 'Literal' || typeof operand.value !== 'number' || !Number.isFinite(operand.value)) return
  return sign ? -operand.value : operand.value
}

function derives(node: AnyNode, source: string, factor: number): boolean {
  const reference = (arg: AnyNode) => arg.type === 'Identifier' && arg.name === source
  if (node.type === 'UnaryExpression') return node.operator === '-' && factor === -1 && reference(node.argument)
  if (node.type !== 'BinaryExpression') return false
  if (node.operator === '+') return factor === 2 && reference(node.left) && reference(node.right)
  if (node.operator === '/') return factor === 0.5 && reference(node.left) && literal(node.right) === 2
  return node.operator === '*' && ((reference(node.left) && literal(node.right) === factor) ||
    (reference(node.right) && literal(node.left) === factor))
}

const operations = new Map([['sum', '+'], ['add', '+'], ['difference', '-'], ['subtract', '-'],
  ['product', '*'], ['multiply', '*'], ['quotient', '/'], ['divide', '/']])
const arithmetic = /^(?:fix|repair|correct|update) (?:the )?`?([\w$]+)`?(?: parser| function| helper)?(?:[.!] (?:preserve|support|keep) (?:negative numbers|negatives|decimals|fractions)(?: and (?:negative numbers|negatives|decimals|fractions))?)?[.!]?$/i
const addition = /^add (?:an? |the )?`?([\w$]+)`? export(?: (?:to|in) `?((?:[\w-]+\/)*[\w-][\w.-]*\.m?js)`?)?(?:[.!] (?:preserve|keep) `?([\w$]+)`?(?: unchanged)?)?[.!]?$/i

/** Keep the complete behavioral text, including any preservation condition. */
export function isDerivedGoal(text: string): boolean {
  const goal = pointRequestBody(text)
  const binding = addition.exec(goal)
  if (binding) return factors.has(binding[1]!)
  const name = arithmetic.exec(goal)?.[1]
  return !!name && operations.has(name)
}

// A point never proves a general arithmetic claim by itself. The only certified
// implementation here is a direct operation on the two numeric inputs. There
// can be no guards, coercion, rounding, defaults, overloads or reassignment.
function directOperation(node: AnyNode, symbol: string, operator: string): boolean {
  if (node.type !== 'ExportNamedDeclaration') return false
  const declaration = node.declaration
  const variable = declaration?.type === 'VariableDeclaration' && declaration.kind === 'const' &&
    declaration.declarations.length === 1 ? declaration.declarations[0] : undefined
  const fn = variable?.init ?? declaration
  if (fn?.type !== 'FunctionDeclaration' && fn?.type !== 'ArrowFunctionExpression') return false
  const id = variable?.id ?? (fn.type === 'FunctionDeclaration' ? fn.id : undefined)
  if (id?.type !== 'Identifier' || id.name !== symbol || fn.async || fn.generator || fn.params.length !== 2) return false
  const [left, right] = fn.params
  if (left?.type !== 'Identifier' || right?.type !== 'Identifier') return false
  const expression = fn.body.type === 'BlockStatement'
    ? fn.body.body.length === 1 && fn.body.body[0]?.type === 'ReturnStatement' ? fn.body.body[0].argument : undefined
    : fn.body
  return expression?.type === 'BinaryExpression' && expression.operator === operator &&
    expression.left.type === 'Identifier' && expression.left.name === left.name &&
    expression.right.type === 'Identifier' && expression.right.name === right.name
}

/**
 * Freeze a point on the original export. At settlement the same executed
 * assertion must still pass, and the only additional statement must derive
 * exactly the requested binding. Never import project code during admission.
 */
export function derivedExportPoint(
  root: string, text: string, phase: 'admission' | 'settlement', command?: string, fs: VerifierCommandInputOverrides = {},
): (TaskBehaviorPoint & { modulePath: string }) | undefined {
  const body = pointRequestBody(text)
  const check = /(?:[.!] | and | then )(?:run|execute) (?:the )?(?:current|focused|existing) test[.!]?$/i.exec(body)
  const goal = check ? body.slice(0, check.index) : body
  if (!isDerivedGoal(goal)) return
  const [, name, pathHint, preserve] = addition.exec(goal) ?? []
  try {
    const sample = command && (!pathHint || check) ? soleNumericObservation(root, command, fs) : undefined
    if (check && !sample) return
    const modulePath = pathHint ?? sample?.modulePath
    if (!modulePath || isCredentialTargetPath(modulePath)) return
    const path = join(realpathSync.native(root), modulePath)
    const bytes = checkedFileBytes(path, 64_000, () => realpathSync.native(path) === path)
    if (!bytes) return
    const ast = parse(bytes.toString(), { ecmaVersion: 'latest', sourceType: 'module' })
    if (!name) {
      const symbol = arithmetic.exec(goal)?.[1]
      const operator = symbol && operations.get(symbol)
      if (!operator || !sample || sample.property || sample.symbol !== symbol || sample.args.length !== 2) return
      const [a, b] = sample.args as [number, number]
      const expected = operator === '+' ? a + b : operator === '-' ? a - b : operator === '*' ? a * b : a / b
      if (!Object.is(expected, sample.expected) || ast.body.length !== 1) return
      if (phase === 'settlement' && !directOperation(ast.body[0]!, symbol, operator)) return
      return { ...sample, arithmeticOperator: operator }
    }
    const factor = factors.get(name)
    if (!factor) return
    const exports = new Map<string, AnyNode>()
    for (const statement of ast.body) {
      if (statement.type !== 'ExportNamedDeclaration') return
      const declaration = statement.declaration
      if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const' || declaration.declarations.length !== 1) return
      const binding = declaration.declarations[0]!
      if (binding.id.type !== 'Identifier' || !binding.init) return
      exports.set(binding.id.name, binding.init)
    }
    const [source, initializer] = [...exports][0] ?? []
    if (!source || !initializer || source === name || (preserve && preserve !== source)) return
    const expected = literal(initializer)
    if (expected === undefined || !Number.isFinite(expected * factor)) return
    if (phase === 'admission') {
      if (exports.size !== 1) return
    } else {
      const added = exports.get(name!)
      if (exports.size !== 2 || !added || !derives(added, source, factor)) return
    }
    return { modulePath, symbol: source, args: [], property: true, expected, derivedExport: name! }
  } catch { return }
}
