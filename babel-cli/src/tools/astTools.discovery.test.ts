import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { handleFindCodeDefinition, handleFindCodeReferences, handleGetCodeOutline } from './astTools.js'
import { searchSymbols } from './repoSearch.js'

test('lexical discovery excludes examples and retains destructured bodies, methods, async Python and literal aliases', async t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-code-discovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'a-example.ts'), '// export function calculateInvoice() { return 0 }\nconst sample = "function calculateInvoice() {}";\n')
  const source = [
    'export function calculateInvoice({ subtotal, rate }: { subtotal: number; rate: number }): { total: number } {',
    '  return { total: subtotal + rate };',
    '}',
    'export class Invoice {',
    '  async calculate({ subtotal }: { subtotal: number }) {',
    '    return subtotal + 1;',
    '  }',
    '}',
    'export function $price() { return /[{}]/.test("{") ? 2 : 0; }',
    'const used = $price();',
    '// $price();',
    'const ignored = "$price()";',
  ].join('\n')
  writeFileSync(join(root, 'src/invoice.ts'), source)
  writeFileSync(join(root, 'src/caller.ts'), 'import { calculateInvoice as total } from "./invoice";\nconst result = total({ subtotal: 2, rate: 1 });\n')
  writeFileSync(join(root, 'source.py'), '"""async def example(): pass"""\nasync def calculate_async(value):\n    return value + 1\n\ndef next_function():\n    pass\n')
  const definition = await handleFindCodeDefinition('calculateInvoice', root)
  assert.match(definition.stdout, /src[/\\]invoice\.ts/)
  assert.match(definition.stdout, /return \{ total: subtotal \+ rate \}/)
  assert.doesNotMatch(definition.stdout, /class Invoice/)
  const method = await handleFindCodeDefinition('calculate', root)
  assert.match(method.stdout, /return subtotal \+ 1/)
  assert.doesNotMatch(method.stdout, /function \$price/)
  const python = await handleFindCodeDefinition('calculate_async', root)
  assert.match(python.stdout, /return value \+ 1/)
  assert.doesNotMatch(python.stdout, /next_function/)
  const price = await handleFindCodeReferences('$price', root)
  assert.match(price.stdout, /invoice\.ts:10: const used = \$price\(\)/)
  assert.doesNotMatch(price.stdout, /invoice\.ts:11|invoice\.ts:12/)
  const alias = await handleFindCodeReferences('calculateInvoice', root)
  assert.match(alias.stdout, /caller\.ts:2: const result = total/)
  assert.match(alias.stdout, /bindings are not resolved/)
  const outline = await handleGetCodeOutline('src/invoice.ts', root)
  assert.match(outline.stdout, /\[method\] calculate/)
  assert.deepEqual((await searchSymbols(root, 'calculateInvoice')).matches.map(match => match.path), ['src/invoice.ts'])
})
