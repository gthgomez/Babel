import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { collectTextFiles } from '../services/indexer.js'
import { grepContent, globPaths, searchSymbols, handleWorkspaceMapTool } from './repoSearch.js'
import { detectRipgrep, resetRipgrepDetection } from './ripgrep.js'

for (const fallback of [false, true]) {
  test(`task wording does not hide local owners or tests${fallback ? ' without ripgrep' : ''}`, async t => {
    const base = mkdtempSync(join(tmpdir(), 'babel-local-discovery-'))
    const project = join(base, 'project')
    const previousTask = process.env['BABEL_TASK']
    t.after(() => {
      t.mock.restoreAll(); syncBuiltinESMExports()
      if (previousTask === undefined) delete process.env['BABEL_TASK']; else process.env['BABEL_TASK'] = previousTask
      resetRipgrepDetection(); rmSync(base, { recursive: true, force: true })
    })
    mkdirSync(join(project, 'src/billing/domain'), { recursive: true })
    mkdirSync(join(project, 'tests'))
    const source = 'src/billing/domain/invoice.ts', check = 'tests/invoice.test.ts'
    writeFileSync(join(project, source), 'export function calculateInvoice() { return 2 }\n')
    writeFileSync(join(project, check), 'calculateInvoice()\n')
    if (fallback) {
      const spawn = childProcess.spawnSync
      t.mock.method(childProcess, 'spawnSync', ((...args: Parameters<typeof childProcess.spawnSync>) => {
        if (Array.isArray(args[1]) && args[1].includes('--version')) return { status: null, stdout: '', stderr: '', error: new Error('Unavailable test helper') }
        return spawn(...args)
      }) as typeof childProcess.spawnSync)
      syncBuiltinESMExports(); resetRipgrepDetection()
      assert.equal(detectRipgrep(project), false)
    }
    for (const task of ['', 'Fix invoice rounding', 'Fix invoice rounding in src']) {
      process.env['BABEL_TASK'] = task
      assert.deepEqual((await searchSymbols(project, 'calculateInvoice')).matches.map(match => match.path), [source])
      assert.deepEqual((await grepContent(project, 'calculateInvoice')).matches.map(match => match.path).sort(), [source, check])
      assert.deepEqual(await globPaths(project, '**/*.test.ts'), [check])
    }
    const siblings = join(base, 'siblings')
    mkdirSync(join(siblings, 'billing'), { recursive: true })
    mkdirSync(join(siblings, 'unrelated'))
    writeFileSync(join(siblings, 'billing/owner.ts'), 'export const visible = true')
    writeFileSync(join(siblings, 'unrelated/owner.ts'), 'export const excluded = true')
    const files = await collectTextFiles([project, siblings], [], { projectRoot: project, taskTokens: ['billing'] })
    assert.ok(files.includes(join(project, check)))
    assert.ok(files.includes(join(siblings, 'billing/owner.ts')))
    assert.equal(files.includes(join(siblings, 'unrelated/owner.ts')), false, 'approved sibling eligibility stays scoped')
  })

  test(`search preserves context and exact bounds${fallback ? ' without ripgrep' : ''}`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'babel-search-bounds-'))
    const searches: Array<{ executable: string; exit: number | null }> = []
    const launch = childProcess.spawn
    t.mock.method(childProcess, 'spawn', ((...args: Parameters<typeof childProcess.spawn>) => {
      const child = launch(...args)
      child.once('close', exit => searches.push({ executable: args[0], exit }))
      return child
    }) as typeof childProcess.spawn)
    syncBuiltinESMExports()
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); resetRipgrepDetection(); rmSync(root, { recursive: true, force: true }) })
    if (fallback) {
      const spawn = childProcess.spawnSync
      t.mock.method(childProcess, 'spawnSync', ((...args: Parameters<typeof childProcess.spawnSync>) => {
        if (Array.isArray(args[1]) && args[1].includes('--version')) return { status: null, stdout: '', stderr: '', error: new Error('Unavailable test helper') }
        return spawn(...args)
      }) as typeof childProcess.spawnSync)
      syncBuiltinESMExports(); resetRipgrepDetection()
      assert.equal(detectRipgrep(root), false)
    } else assert.equal(detectRipgrep(root), true, 'native context lane requires a protected host rg')
    writeFileSync(join(root, 'owner.ts'), 'before\n  target\nafter\n')
    const exact = await grepContent(root, 'target', { maxMatches: 1, contextLines: 1 })
    if (fallback) assert.deepEqual(searches, [])
    else {
      assert.equal(searches.length, 1, 'the native search must actually run')
      assert.equal(searches[0]!.exit, 0)
      const pinned = process.env['BABEL_CI_RIPGREP']
      if (pinned) assert.equal(realpathSync.native(searches[0]!.executable), realpathSync.native(pinned))
    }
    assert.deepEqual(exact, { matches: [{ path: 'owner.ts', line: 2, text: '  target', contextBefore: ['1:before'], contextAfter: ['3:after'] }], truncated: false })
    const exactMap = JSON.parse((await handleWorkspaceMapTool({ max_depth: 1, max_files: 1, output_format: 'json' }, root)).stdout)
    assert.equal(exactMap.truncated, false)
    assert.doesNotMatch(exactMap.tree, /truncated/)
    writeFileSync(join(root, 'other.ts'), 'target\n')
    mkdirSync(join(root, 'nested'))
    writeFileSync(join(root, 'nested/deeper.ts'), 'target\n')
    const clipped = await grepContent(root, 'target', { maxMatches: 1 })
    assert.equal(clipped.matches.length, 1); assert.equal(clipped.truncated, true)
    const shallow = JSON.parse((await handleWorkspaceMapTool({ max_depth: 1, max_files: 10, output_format: 'json' }, root)).stdout)
    assert.match(shallow.tree, /owner\.ts/); assert.doesNotMatch(shallow.tree, /deeper\.ts/)
    const capped = JSON.parse((await handleWorkspaceMapTool({ max_depth: 3, max_files: 1, output_format: 'json' }, root)).stdout)
    assert.equal(capped.truncated, true); assert.match(capped.tree, /truncated after 1 files/)
  })
}

test('untrusted rg shadows and configuration cannot execute during read-only discovery', async t => {
  const base = mkdtempSync(join(tmpdir(), 'babel-search-host-helper-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'project'), marker = join(base, 'executed'), config = join(base, 'rg-config')
  mkdirSync(root)
  writeFileSync(join(root, 'owner.ts'), 'const target = 1\n')
  const shadow = join(root, process.platform === 'win32' ? 'rg.exe' : 'rg')
  writeFileSync(shadow, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},'unexpected')\n`)
  chmodSync(shadow, 0o755)
  // A Windows executable cannot be a shebang script. Prove the host helper
  // ignores the configuration by making it exclude the sole expected match.
  writeFileSync(config, process.platform === 'win32' ? '--glob=!owner.ts\n' : `--pre=${shadow}\n`)
  const moduleUrl = new URL('./repoSearch.ts', import.meta.url).href
  const loader = new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url).href
  const result = childProcess.execFileSync(process.execPath, ['--import', loader, '--input-type=module', '-e', `
    import childProcess from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    const {grepContent}=await import(${JSON.stringify(moduleUrl)})
    const launches = []
    const launch = childProcess.spawn
    childProcess.spawn = (file, ...args) => {
      const record = { file, exit: null }
      launches.push(record)
      const child = launch(file, ...args)
      child.once('close', exit => { record.exit = exit })
      return child
    }
    syncBuiltinESMExports()
    const result = await grepContent(process.cwd(), 'target')
    console.log(JSON.stringify({ launches, result }))
  `], {
    cwd: root, encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, PATH: `${root}${delimiter}${process.env['PATH'] ?? ''}`, RIPGREP_CONFIG_PATH: config },
  })
  const discovery = JSON.parse(result)
  const pinned = process.env['BABEL_CI_RIPGREP']
  if (pinned || detectRipgrep(root)) {
    assert.equal(discovery.launches.length, 1, 'native search must run despite the project shadow')
    const launch = discovery.launches[0]
    assert.equal(launch.exit, 0)
    assert.notEqual(realpathSync.native(launch.file), realpathSync.native(shadow))
    if (pinned) assert.equal(realpathSync.native(launch.file), realpathSync.native(pinned))
  }
  assert.equal(discovery.result.matches[0].path, 'owner.ts')
  assert.equal(existsSync(marker), false)
})
