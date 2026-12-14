import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { runGitCommand } from '../../utils/gitExec.js'
import { buildFileGraph, buildRepoMapGraphDetailed } from './graph.js'
import { shutdownRepoMapWorker } from './graphWorkerClient.js'

after(() => shutdownRepoMapWorker())

test('mentioned or nonexistent file seeds never erase repository orientation', async t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-map-seeds-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'owner.ts'), 'export function calculateInvoice() { return 1 }\n')
  writeFileSync(join(root, 'helper.ts'), 'export function unrelated() { return 0 }\n')
  for (const seed of ['owner.ts', 'retired.ts']) {
    const result = await buildRepoMapGraphDetailed(root, { seedFiles: [join(root, seed)] })
    assert.equal(result.status, 'ok')
    if (result.status !== 'ok') continue
    assert.match(result.result.map, /owner\.ts/)
    assert.match(result.result.map, /calculateInvoice/)
    assert.ok(result.result.tokens <= 1000)
  }
})

test('hundreds of independent same-named local functions do not invent cross-file edges', async t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-map-local-symbols-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const files: string[] = []
  for (let n = 0; n < 501; n++) {
    const file = join(root, `module${n}.ts`)
    writeFileSync(file, 'export function initialize() { return initialize() }\n')
    files.push(file)
  }
  const graph = await buildFileGraph(files, { projectRoot: root, maxEdges: 501 })
  assert.equal(graph.graph.edges.length, 501)
  assert.ok(graph.graph.edges.every(edge => edge.src === edge.dst))
  const result = await buildRepoMapGraphDetailed(root, { maxDurationMs: 15_000 })
  assert.equal(result.status, 'ok')
  if (result.status === 'ok') {
    assert.match(result.result.map, /initialize/)
    assert.equal(result.result.filesConsidered, 501)
  }
})

test('ignored oversized generated source cannot poison otherwise useful repository discovery', async t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-map-ignore-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.equal(runGitCommand(['init', '-q'], root).status, 0)
  writeFileSync(join(root, 'owner.ts'), 'export function calculateInvoice() { return 1 }\n')
  writeFileSync(join(root, '.gitignore'), 'generated/\n')
  mkdirSync(join(root, 'generated'))
  writeFileSync(join(root, 'generated/large.ts'), `//${'x'.repeat(524_288)}`)
  const result = await buildRepoMapGraphDetailed(root)
  assert.equal(result.status, 'ok')
  if (result.status === 'ok') {
    assert.match(result.result.map, /calculateInvoice/)
    assert.doesNotMatch(result.result.map, /large\.ts/)
    assert.equal(result.result.filesConsidered, 1)
  }
  // An explicitly tracked source is a real input even if its name is ignored.
  assert.equal(runGitCommand(['add', '-f', 'generated/large.ts'], root).status, 0)
  const tracked = await buildRepoMapGraphDetailed(root)
  assert.equal(tracked.status, 'limited')
  if (tracked.status === 'limited') assert.equal(tracked.reason, 'file_size_limit')
})
