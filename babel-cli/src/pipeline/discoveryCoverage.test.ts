import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { discoverProjectGuarded, formatDiscoveryForPlanner } from './prePlanningDiscovery.js'
import { formatRepoMapPromptSection } from '../services/liteProjectContext.js'
import type { RepoMap } from '../services/indexer.js'

test('planner and Lite disclose omitted deep or display-limited owners and permit discovery', async t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-discovery-coverage-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src/billing/domain'), { recursive: true })
  writeFileSync(join(root, 'src/billing/domain/invoice.ts'), 'export function calculateInvoice() { return 1 }\n')
  const inventory = await discoverProjectGuarded(root)
  assert.ok(inventory)
  assert.equal(inventory.truncated, true)
  const text = formatDiscoveryForPlanner(inventory).join('\n')
  assert.match(text, /Discovery is partial/)
  assert.match(text, /locate owners and tests/)
  assert.doesNotMatch(text, /Do not invent file names that are not listed|\$\{inventory/)
  const map: RepoMap = {
    schema_version: 1, root, generated_at: new Date().toISOString(), files_indexed: 2,
    entries: [{ path: 'a.ts', extension: '.ts', symbols: ['owner'] }, { path: 'tests/check.ts', extension: '.ts', symbols: ['testOwner'] }],
    coverage: { complete: true, truncated: false, depth_limited: false, unreadable_files: 0, unreadable_directories: 0, target_exists: true },
  }
  assert.match(formatRepoMapPromptSection(map, 1), /Coverage: partial; showing 1 of 2/)
  assert.match(formatRepoMapPromptSection(map, 2), /Coverage: complete within the selected index scope/)
  assert.match(formatRepoMapPromptSection({ ...map, entries: [], files_indexed: 0, coverage: { ...map.coverage!, complete: false } }), /Coverage: partial/)
})
