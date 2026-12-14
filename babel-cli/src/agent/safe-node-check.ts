import { parse, type AnyNode } from 'acorn'
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { checkedFileBytes } from '../utils/checkedFileRead.js'
import { redactSecrets } from '../utils/redaction.js'
import { isCredentialTargetPath } from '../authority/protectedPath.js'
import { discoveredPointInputs } from './pointVerifierWitness.js'
import { hashVerifierTrackedContent } from './verifierIntegrity.js'

/**
 * A package script is executable project code. Host scheduling is limited to
 * self-contained data transformations and Node assertions. This positive list
 * is intentionally smaller than the set of commands an operator can authorize.
 */
function dataOnly(node: AnyNode, names: Set<string>): boolean {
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
          'filter', 'map', 'join', 'includes', 'slice', 'trim', 'toLowerCase', 'toUpperCase'].includes(target.property.name))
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

function checkedText(root: string, name: string): string | undefined {
  if (isCredentialTargetPath(name)) return
  const path = join(root, name)
  const bytes = checkedFileBytes(path, 64_000, () => realpathSync.native(path) === path)
  if (!bytes) return
  const text = bytes.toString()
  return bytes.equals(Buffer.from(text)) && redactSecrets(text) === text ? text : undefined
}

const localModule = /^(?:[\w-]+\/)*[\w-][\w.-]*\.m?js$/

/** Capture exact bytes for all admitted tests and every statically reachable local source. */
export function readLocalNodeCheck(root: string, command: string, options?: { pathLimited: boolean }): {
  files: Map<string, string>
  tests: string[]
} | undefined {
  try {
    const exists = (name: string) => lstatSync(join(root, name), { throwIfNoEntry: false }) !== undefined
    if (exists('.npmrc') || exists('node_modules/.bin/node')) return
    const files = new Map<string, string>()
    const manifest = exists('package.json') ? checkedText(root, 'package.json') : undefined
    let entry = command
    if (manifest !== undefined) {
      const pkg = JSON.parse(manifest)
      if (pkg.type !== 'module' || pkg.workspaces || pkg.config || pkg.devEngines) return
      files.set('package.json', manifest)
      const script = command === 'npm test' ? 'test' : /^npm run (test(?::[\w-]+)*)$/.exec(command)?.[1]
      if (script) {
        if (typeof pkg.scripts?.[script] !== 'string' || Object.hasOwn(pkg.scripts, 'pre' + script) ||
            Object.hasOwn(pkg.scripts, 'post' + script)) return
        entry = pkg.scripts[script]
      }
    } else if (exists('package.json')) return
    // A path-limited task cannot run an opaque process against the real
    // project. Allow the default npm suite only with a complete inventory
    // whose members pass the same static checks as explicitly named files.
    const discovered = options?.pathLimited && command === 'npm test' && entry === 'node --test'
      ? discoveredPointInputs(root, command) : undefined
    if (!discovered?.size && !entry.startsWith('node --test ')) return
    const tests = discovered ? [...discovered.keys()].sort()
      : entry.slice('node --test '.length).split(' ').map(path => path.replace(/^\.\//, ''))
    if (new Set(tests).size !== tests.length || tests.length > 16 || tests.some(path => path.startsWith('-'))) return
    const visit = (name: string): boolean => {
      if (files.has(name)) return name !== 'package.json'
      if (files.size >= 32 || !localModule.test(name) || name.includes('node_modules') ||
          (!manifest && !name.endsWith('.mjs'))) return false
      for (let dir = dirname(name); dir !== '.'; dir = dirname(dir)) if (exists(join(dir, 'package.json'))) return false
      const text = checkedText(root, name)
      if (!text || (discovered?.has(name) && discovered.get(name) !== hashVerifierTrackedContent(name, text))) return false
      files.set(name, text)
      const names = new Set(['Math', 'Number', 'String', 'Boolean', 'undefined'])
      // Keep the runner object entirely out of expression scope. Even a
      // reference such as const start = test.run would admit another process.
      let testName: string | undefined
      let hasTest = false
      for (const node of parse(text, { ecmaVersion: 'latest', sourceType: 'module' }).body) {
        if (node.type !== 'ImportDeclaration') {
          if (!tests.includes(name)) {
            if (!dataOnly(node, names)) return false
            continue
          }
          if (node.type === 'EmptyStatement') continue
          if (node.type !== 'ExpressionStatement' || node.expression.type !== 'CallExpression') return false
          const call = node.expression
          const [label, body] = call.arguments
          if (call.callee.type !== 'Identifier' || call.callee.name !== testName || call.arguments.length !== 2 ||
              label?.type !== 'Literal' || typeof label.value !== 'string' ||
              body?.type !== 'ArrowFunctionExpression' || body.params.length || !dataOnly(body, names)) return false
          hasTest = true
          continue
        }
        const target = node.source.value
        if (typeof target !== 'string' || node.attributes.length) return false
        const builtin = target === 'node:test' || target === 'node:assert/strict' || target === 'node:assert'
        if (builtin) {
          if (!tests.includes(name)) return false
        } else {
          // Validate before normalization: ESM resolves URLs, including escaped
          // dot segments, query strings and fragments, unlike path.join.
          if (!/^(?:\.\/|(?:\.\.\/)+)(?:[\w-]+\/)*[\w-][\w.-]*\.m?js$/.test(target)) return false
          const imported = posix.join(posix.dirname(name), target)
          if (tests.includes(imported) || !visit(imported)) return false
        }
        for (const specifier of node.specifiers) {
          if (builtin && specifier.type !== 'ImportDefaultSpecifier' && !(specifier.type === 'ImportSpecifier' &&
            specifier.imported.type === 'Identifier' && specifier.imported.name === (target === 'node:test' ? 'test' : 'strict'))) return false
          if (target === 'node:test') {
            if (testName || names.has(specifier.local.name)) return false
            testName = specifier.local.name
          } else names.add(specifier.local.name)
        }
      }
      return !tests.includes(name) || hasTest
    }
    if (tests.every(visit)) return { files, tests }
  } catch { /* A missing, malformed or unreadable closure cannot authorize scheduling. */ }
  return
}
