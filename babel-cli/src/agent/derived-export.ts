import { parse, type AnyNode } from 'acorn'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isCredentialTargetPath } from '../authority/protectedPath.js'
import { checkedFileBytes } from '../utils/checkedFileRead.js'
import type { TaskBehaviorPoint } from './taskBehaviorPoint.js'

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

/**
 * Freeze a point on the original export. At settlement the same executed
 * assertion must still pass, and the only additional statement must derive
 * exactly the requested binding. Never import project code during admission.
 */
export function derivedExportPoint(root: string, text: string, phase: 'admission' | 'settlement'):
    (TaskBehaviorPoint & { modulePath: string }) | undefined {
  const request = /^(?:please )?add (?:an? |the )?`?([\w$]+)`? export (?:to|in) `?((?:[\w-]+\/)*[\w-][\w.-]*\.m?js)`?[.!]?$/i.exec(text.trim())
  if (!request) return
  const [, name, modulePath] = request
  const factor = factors.get(name!)
  if (!factor || !modulePath || isCredentialTargetPath(modulePath)) return
  try {
    const path = join(realpathSync.native(root), modulePath)
    const bytes = checkedFileBytes(path, 64_000, () => realpathSync.native(path) === path)
    if (!bytes) return
    const ast = parse(bytes.toString(), { ecmaVersion: 'latest', sourceType: 'module' })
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
    if (!source || !initializer || source === name) return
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
