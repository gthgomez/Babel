import type { AnyNode } from 'acorn'

/**
 * A package script is executable project code. Host scheduling is limited to
 * self-contained data transformations and Node assertions. This positive list
 * is intentionally smaller than the set of commands an operator can authorize.
 */
export function dataOnly(node: AnyNode, names: Set<string>): boolean {
  const ok = (child: AnyNode | null | undefined): boolean => !!child && dataOnly(child, names)
  switch (node.type) {
    case 'Literal': return node.value === null || ['string', 'number', 'boolean'].includes(typeof node.value)
    case 'Identifier': return names.has(node.name)
    case 'ArrayExpression': return node.elements.every(ok)
    case 'ObjectExpression': return node.properties.every(property => property.type === 'Property' &&
      property.kind === 'init' && !property.computed && property.key.type === 'Identifier' &&
      property.key.name !== '__proto__' && ok(property.value))
    case 'BinaryExpression':
    case 'LogicalExpression': return ok(node.left) && ok(node.right)
    case 'UnaryExpression': return node.operator !== 'delete' && ok(node.argument)
    case 'ConditionalExpression': return ok(node.test) && ok(node.consequent) && ok(node.alternate)
    case 'TemplateLiteral': return node.expressions.every(ok)
    case 'MemberExpression': return !node.computed && node.property.type === 'Identifier' &&
      !['constructor', 'prototype', '__proto__', 'caller', 'arguments'].includes(node.property.name) && ok(node.object)
    case 'CallExpression': {
      const target = node.callee
      if (!ok(target) || !node.arguments.every(ok)) return false
      return target.type === 'Identifier' || (target.type === 'MemberExpression' && target.property.type === 'Identifier' &&
        ['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual', 'ok', 'abs', 'max', 'min', 'floor', 'ceil', 'round',
          'filter', 'map', 'reduce', 'join', 'includes', 'slice', 'trim', 'toLowerCase', 'toUpperCase'].includes(target.property.name))
    }
    case 'ExportNamedDeclaration': return ok(node.declaration)
    case 'FunctionDeclaration':
    case 'ArrowFunctionExpression': {
      const local = new Set(names)
      if (node.async || node.generator) return false
      for (const param of node.params) {
        if (param.type !== 'Identifier') return false
        local.add(param.name)
      }
      if (node.type === 'FunctionDeclaration' && node.id) names.add(node.id.name)
      return dataOnly(node.body, local)
    }
    case 'ExpressionStatement': return ok(node.expression)
    case 'BlockStatement': {
      const local = new Set(names)
      return node.body.every(child => dataOnly(child, local))
    }
    case 'IfStatement': return ok(node.test) && ok(node.consequent) && (!node.alternate || ok(node.alternate))
    case 'ReturnStatement': return ok(node.argument)
    case 'VariableDeclaration':
      return node.kind === 'const' && node.declarations.every(binding => {
        if (binding.id.type !== 'Identifier' || !ok(binding.init)) return false
        names.add(binding.id.name)
        return true
      })
    case 'ForOfStatement': {
      const binding = node.left.type === 'VariableDeclaration' && node.left.kind === 'const' ? node.left.declarations[0]?.id : undefined
      if (binding?.type !== 'ArrayPattern' || node.right.type !== 'ArrayExpression' || !ok(node.right)) return false
      const local = new Set(names)
      for (const param of binding.elements) {
        if (param?.type !== 'Identifier') return false
        local.add(param.name)
      }
      return dataOnly(node.body, local)
    }
    case 'EmptyStatement': return true
    default: return false
  }
}
