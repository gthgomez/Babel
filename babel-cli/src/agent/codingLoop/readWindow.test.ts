import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { formatFileReadContent } from '../../services/readDelivery.js'
import { matchesRequestedLiteral, observeLiteral } from './inspectionLiteral.js'

import {
  decideReadInjection,
  evaluateReadRequest,
  formatReadFailureObservation,
  formatReadObservation,
  formatReadWindowBanner,
  invalidateReadCacheForPath,
  makeReadInjectionKey,
  projectFileRead,
  selectReadWindow,
  readFileWindow,
  type ReadInjectionCache,
} from './readWindow.js'

function fixtureLines(count: number): string {
  const lines: string[] = []
  for (let i = 1; i <= count; i++) {
    lines.push(`LINE_${String(i).padStart(4, '0')} content for fixture row ${i}`)
  }
  return lines.join('\n')
}

describe('streaming read range windows', () => {
  test('preserves CRLF and UTF-8 lines across small stream chunks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'babel-read-window-'))
    const path = join(dir, 'chunked.txt')
    try {
      writeFileSync(path, 'one\r\ntwø\r\nthree')
      const result = await readFileWindow(path, { kind: 'range', startLine: 2, endLine: 2 }, { chunkBytes: 3 })
      assert.deepEqual(result.window.lines, ['twø'])
      assert.equal(result.window.totalLines, 3)
      assert.equal(result.window.byteTruncated, false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('caps an overlong selected line and marks the read byte-truncated', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'babel-read-window-'))
    const path = join(dir, 'long.txt')
    try {
      writeFileSync(path, `${'x'.repeat(5000)}\nnext`)
      const result = await readFileWindow(path, { kind: 'range', startLine: 1, endLine: 2 }, {
        maxLineBytes: 1024,
        chunkBytes: 128,
      })
      assert.equal(result.window.totalLines, 2)
      assert.equal(result.window.byteTruncated, true)
      assert.match(result.window.numberedText, /line clipped/)
      assert.doesNotMatch(formatReadObservation('read_range', 'long.txt', result.window), /complete file/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('caps total selected bytes on line boundaries and reports the retained range', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'babel-read-window-'))
    const path = join(dir, 'many-lines.txt')
    try {
      writeFileSync(path, 'first\nsecond\nthird\nfourth')
      const result = await readFileWindow(path, { kind: 'range', startLine: 1, endLine: 4 }, {
        maxBytes: 13,
        chunkBytes: 4,
      })
      assert.deepEqual(result.window.lines, ['first'])
      assert.equal(result.window.endLine, 1)
      assert.equal(result.window.remainingAfter, 3)
      assert.equal(result.window.byteTruncated, true)
      const observation = formatReadObservation('read_range', 'many-lines.txt', result.window)
      assert.match(observation, /retained selected content: \d+ bytes; total source scanned: \d+ bytes/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('rejects a cancelled read before opening the file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'babel-read-window-'))
    const path = join(dir, 'cancel.txt')
    const controller = new AbortController()
    controller.abort()
    try {
      writeFileSync(path, 'line')
      await assert.rejects(readFileWindow(path, { kind: 'range', startLine: 1, endLine: 1 }, { signal: controller.signal }))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('clips a range beyond EOF and supports parallel bounded reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'babel-read-window-'))
    try {
      const paths = Array.from({ length: 3 }, (_, index) => {
        const path = join(dir, `parallel-${index}.txt`)
        writeFileSync(path, `a${index}\nb${index}`)
        return path
      })
      const results = await Promise.all(paths.map((path) =>
        readFileWindow(path, { kind: 'range', startLine: 2, endLine: 10 }, { chunkBytes: 2 }),
      ))
      assert.deepEqual(results.map((result) => result.window.lines[0]), ['b0', 'b1', 'b2'])
      assert.ok(results.every((result) => result.window.truncated && result.window.totalLines === 2))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('read window + injection keys (shipped)', () => {
  test('bounded first read returns only its window and names what remains', () => {
    const content = fixtureLines(420)
    const window = selectReadWindow(content, { kind: 'full' }, { maxLines: 80 })
    assert.equal(window.startLine, 1)
    assert.equal(window.endLine, 80)
    assert.equal(window.totalLines, 420)
    assert.equal(window.truncated, true)
    assert.equal(window.remainingAfter, 340)
    assert.ok(window.numberedText.startsWith('1:LINE_0001'))
    assert.ok(!window.numberedText.includes('LINE_0200'))
    const obs = formatReadObservation('read_file', 'big.ts', window)
    assert.match(obs, /returned lines 1-80 of 420/)
    assert.match(obs, /340 lines after remain/)
  })

  test('range 200-250 returns those lines even when a prior full read hashed equal', () => {
    const content = fixtureLines(420)
    const hash = 'abc123'
    const cache: ReadInjectionCache = new Map()
    const pathKey = 'src/big.ts'
    const first = evaluateReadRequest({
      pathKey,
      fileHash: hash,
      content,
      request: { kind: 'full' },
      cache,
      maxLines: 80,
    })
    assert.equal(first.decision.skip, false)
    assert.equal(first.window.endLine, 80)

    const sameHashRange = decideReadInjection({
      pathKey,
      fileHash: hash,
      request: { kind: 'range', startLine: 200, endLine: 250 },
      cache,
    })
    assert.equal(sameHashRange.skip, false, 'range must not skip because path hash matches a full read')
    assert.notEqual(sameHashRange.cacheKey, makeReadInjectionKey(pathKey, { kind: 'full' }))

    const served = evaluateReadRequest({
      pathKey,
      fileHash: hash,
      content,
      request: { kind: 'range', startLine: 200, endLine: 250 },
      cache,
    })
    assert.equal(served.decision.skip, false)
    assert.equal(served.window.startLine, 200)
    assert.equal(served.window.endLine, 250)
    assert.equal(served.window.lines.length, 51, '200-250 inclusive is 51 lines, not a 200-line default cap')
    assert.equal(
      served.window.truncated,
      false,
      'a fully served range is not a truncated window',
    )
    assert.match(served.window.numberedText, /^200:LINE_0200 content for fixture row 200\n/)
    assert.match(served.window.numberedText, /\n250:LINE_0250 content for fixture row 250$/)
    for (let n = 200; n <= 250; n++) {
      const tag = `LINE_${String(n).padStart(4, '0')}`
      assert.ok(served.window.numberedText.includes(`${n}:${tag}`), `missing ${n}:${tag}`)
    }
    assert.ok(!served.window.numberedText.includes('LINE_0080'))
    const obs = formatReadObservation('read_range', 'src/big.ts', served.window)
    assert.match(obs, /returned requested lines 200-250 of 420 in full/)
    assert.match(obs, /^200:LINE_0200 content for fixture row 200$/m)
    assert.match(obs, /^250:LINE_0250 content for fixture row 250$/m)
    assert.equal((obs.match(/^2[0-4]\d:LINE_/gm) ?? []).length + (obs.match(/^250:LINE_/gm) ?? []).length, 51)
  })

  test('explicit 1-1000 is full when available; 1-1001 is capped; beyond EOF clips', () => {
    const content = fixtureLines(1500)
    const fullCap = selectReadWindow(content, { kind: 'range', startLine: 1, endLine: 1000 })
    assert.equal(fullCap.lines.length, 1000)
    assert.equal(fullCap.truncated, false)
    const capped = selectReadWindow(content, { kind: 'range', startLine: 1, endLine: 1001 })
    assert.equal(capped.lines.length, 1000)
    assert.equal(capped.truncated, true)
    assert.equal(capped.requestedEndLine, 1001)
    assert.equal(capped.nextSuggestedStartLine, 1001)
    const banner = formatReadWindowBanner('huge.ts', capped)
    assert.match(banner, /requested range 1-1001/)
    assert.match(banner, /returned range 1-1000/)
    const pastEof = selectReadWindow(content, { kind: 'range', startLine: 1490, endLine: 2000 })
    assert.equal(pastEof.endLine, 1500)
    assert.equal(pastEof.truncated, true)
    assert.equal(pastEof.lines.length, 11)
  })

  test('repeated identical full read may skip only after that same full request was served', () => {
    const content = fixtureLines(50)
    const cache: ReadInjectionCache = new Map()
    const first = evaluateReadRequest({
      pathKey: 'src/small.ts',
      fileHash: 'h1',
      content,
      request: { kind: 'full' },
      cache,
    })
    assert.equal(first.decision.skip, false)
    const second = evaluateReadRequest({
      pathKey: 'src/small.ts',
      fileHash: 'h1',
      content,
      request: { kind: 'full' },
      cache,
    })
    assert.equal(second.decision.skip, true)
    assert.equal(second.decision.reason, 'identical_full_served')
  })

  test('mutation invalidates stale read-cache state so a later read is fresh', () => {
    const before = fixtureLines(40)
    const cache: ReadInjectionCache = new Map()
    evaluateReadRequest({
      pathKey: 'src/a.ts',
      fileHash: 'old',
      content: before,
      request: { kind: 'range', startLine: 1, endLine: 10 },
      cache,
    })
    invalidateReadCacheForPath(cache, 'src/a.ts')
    const after = before.replace('LINE_0005', 'LINE_0005 patched')
    const again = evaluateReadRequest({
      pathKey: 'src/a.ts',
      fileHash: 'new',
      content: after,
      request: { kind: 'range', startLine: 1, endLine: 10 },
      cache,
    })
    assert.equal(again.decision.skip, false)
    assert.match(again.window.numberedText, /LINE_0005 patched/)
  })

  test('range requests never skip merely because file bytes are unchanged after a different range', () => {
    const content = fixtureLines(300)
    const cache: ReadInjectionCache = new Map()
    evaluateReadRequest({
      pathKey: 'x.ts',
      fileHash: 'same',
      content,
      request: { kind: 'range', startLine: 1, endLine: 20 },
      cache,
    })
    const other = decideReadInjection({
      pathKey: 'x.ts',
      fileHash: 'same',
      request: { kind: 'range', startLine: 80, endLine: 90 },
      cache,
    })
    assert.equal(other.skip, false)
  })

  test('failed reads render failure evidence with the true exit status', () => {
    const obs = formatReadFailureObservation({
      tool: 'read_file',
      target: 'missing.ts',
      exitCode: 1,
      stdout: '',
      stderr: 'ENOENT: no such file or directory',
      toolCallId: 'call-read-1',
    })
    assert.match(obs, /exit_code: 1/)
    assert.match(obs, /ENOENT/)
    assert.doesNotMatch(obs, /exit_code: 0/)
  })

  test('a new context epoch cannot reuse an identical prior read', () => {
    const cache: ReadInjectionCache = new Map()
    const input = {
      pathKey: 'src/context.ts',
      fileHash: 'same-bytes',
      request: { kind: 'full' as const },
      cache,
    }
    assert.equal(decideReadInjection({ ...input, contextEpoch: 0 }).skip, false)
    cache.set(makeReadInjectionKey('src/context.ts', { kind: 'full' }, 0), {
      hash: 'same-bytes',
      timestamp: Date.now(),
      requestKey: makeReadInjectionKey('src/context.ts', { kind: 'full' }, 0),
    })
    assert.equal(decideReadInjection({ ...input, contextEpoch: 1 }).skip, false)
  })
})

test('line windows count delivered lines consistently for terminal newlines and empty files', () => {
  for (const content of ['a\nb\n', 'a\r\nb\r\n']) {
    const window = selectReadWindow(content, { kind: 'full' })
    assert.equal(window.totalLines, 2)
    assert.equal(window.endLine, 2)
    assert.deepEqual(window.lines, ['a', 'b'])
  }
  const empty = selectReadWindow('', { kind: 'full' })
  assert.equal(empty.totalLines, 0)
  assert.equal(empty.endLine, 0)
  assert.deepEqual(empty.lines, [])
})

describe('model-visible file boundaries', () => {
  test('line caps expose a short suffix and retain the exact contiguous recovery window', () => {
    const result = formatFileReadContent(fixtureLines(800), { raw: true })
    const view = projectFileRead('many.txt', result)
    assert.deepEqual(view.window, {
      startLine: 1, endLine: 200, totalLines: 800, completeFile: false, byteTruncated: false,
    })
    assert.match(view.observation, /1:LINE_0001/)
    assert.match(view.observation, /800:LINE_0800/)
    assert.doesNotMatch(view.observation, /LINE_0300|complete file/)
    assert.equal(view.coverage.tailStartLine, 777)
    assert.equal(view.coverage.reachesEnd, true)
  })

  test('one giant Unicode line keeps a labelled suffix from the checked bytes', () => {
    const result = formatFileReadContent('🌍'.repeat(40000) + 'end-of-record', { raw: true })
    const view = projectFileRead('record.txt', result)
    assert.match(view.observation, /earlier bytes omitted/)
    assert.match(view.observation, /end-of-record/)
    assert.doesNotMatch(view.observation, /�|complete file/)
    assert.equal(view.coverage.completeFile, false)
    assert.equal(view.coverage.reachesEnd, true)
    assert.ok(!JSON.stringify(result).includes('end-of-record'), 'preview is not copied into serialized tool results')
    const prefix = projectFileRead('record.txt', JSON.parse(JSON.stringify(result)))
    assert.equal(prefix.coverage.reachesEnd, false, 'a prefix alone cannot attest the actual end')
    assert.doesNotMatch(prefix.observation, /end-of-record|complete file/)
  })

  test('short CRLF files remain a single complete observation', () => {
    const result = formatFileReadContent('one\r\ntwo\r\n', { raw: true })
    const view = projectFileRead('short.txt', result)
    assert.equal(view.coverage.completeFile, true)
    assert.equal(view.coverage.reachesEnd, true)
    assert.match(view.observation, /1:one\n2:two/)
    assert.doesNotMatch(view.observation, /End of file/)
  })
})

describe('ordered literal inspection evidence', () => {
  const task = 'Report the latest failure ID from the build log.'
  const head = 'FAIL ABC-102\n'
  const filler = 'progress\n'.repeat(22000)

  test('only the requested observed identifier can support an answer', () => {
    const result = formatFileReadContent(head + filler + 'FAIL DEF-209\ncleanup complete\n', { raw: true })
    const reads = [{ readCoverage: projectFileRead('build.log', result, task).coverage }]
    assert.ok(matchesRequestedLiteral(task, 'The final case was DEF-209.', reads))
    for (const answer of ['ABC-102', 'DEF-299', 'ABC-102 or DEF-209', 'It is not DEF-209.', 'The last test failed.']) {
      assert.equal(matchesRequestedLiteral(task, answer, reads), false, answer)
    }
    assert.equal(matchesRequestedLiteral(task, 'DEF-209', []), false)
    assert.equal(matchesRequestedLiteral(task, 'DEF-209', structuredClone(reads)), false)
    assert.ok(matchesRequestedLiteral('Summarize the latest failure in build.log.', 'The test failed.', reads))
  })

  test('the omitted middle may contain a later error, so a head match does not prove the last row', () => {
    const result = formatFileReadContent(head + filler + 'FAIL DEF-209\n' + filler, { raw: true })
    const reads = [{ readCoverage: projectFileRead('build.log', result, task).coverage }]
    assert.equal(matchesRequestedLiteral(task, 'ABC-102', reads), false)
    const earliest = 'Which identifier appears on the first failure in build.log?'
    const first = [{ readCoverage: projectFileRead('build.log', result, earliest).coverage }]
    assert.ok(matchesRequestedLiteral(earliest, 'ABC-102', first))
    assert.equal(matchesRequestedLiteral(earliest, 'DEF-209', first), false)
  })

  test('a checked final range qualifies, while a prefix of the same file does not', () => {
    const partial = { startLine: 1, endLine: 1, totalLines: 5, completeFile: false, byteTruncated: false, reachesEnd: false }
    observeLiteral(task, partial, ['FAIL ABC-102'])
    assert.equal(matchesRequestedLiteral(task, 'ABC-102', [{ readCoverage: partial }]), false)
    const end = { ...partial, startLine: 4, endLine: 5, reachesEnd: true }
    observeLiteral(task, end, ['FAIL DEF-209', 'done'])
    const first = 'Report the first failed case ID from this log.'
    const cut = { ...partial, byteTruncated: true }
    observeLiteral(first, cut, ['FAIL ABC-10'])
    assert.equal(matchesRequestedLiteral(first, 'ABC-10', [{ readCoverage: cut }]), false)
    assert.ok(matchesRequestedLiteral(task, 'DEF-209', [{ readCoverage: partial }, { readCoverage: end }]))
    assert.equal(matchesRequestedLiteral(task, 'ABC-102', [{ readCoverage: partial }, { readCoverage: end }]), false)
  })
})

describe('literal exported values in named file inspections', () => {
  const task = 'What does src/score.mjs export?'
  function match(content: string, answer: string, question = task): boolean {
    const { coverage } = projectFileRead('src/score.mjs', formatFileReadContent(content, { raw: true }), question)
    return matchesRequestedLiteral(question, answer, [{ readCoverage: coverage }])
  }

  test('matches the binding and signed value while ignoring filenames, line citations and commented decoys', () => {
    const source = '// export const score = 4\nexport const score = -1.25;\n'
    assert.ok(match(source, 'src/score.mjs:2 exports the numeric constant `score = -1.25`.'))
    for (const answer of ['src/score.mjs exports size = -1.25.', 'score = 4', 'score = 1.25',
      'score = "-1.25"', 'score is -1.25 or 4', 'score = -1.25 or 2', 'score is not -1.25', 'A number.']) {
      assert.equal(match(source, answer), false, answer)
    }
    assert.equal(match('export const count = 1', 'count is 1 + 1.'), false)
    assert.equal(match('export const count = null', 'count is 1e800.'), false)
    assert.ok(match('export const ok = false', 'ok is false.'))
    assert.equal(match('export const ok = false', 'ok is true.'), false)
    assert.ok(match('export const shape = "cube"', 'shape is "cube".'))
    assert.equal(match('export const shape = "cube"', 'shape is "cone".'), false)
  })

  test('does not treat partial reads as complete export evidence or evaluate arbitrary expressions', () => {
    assert.equal(match('export const count = 1\n' + '\n'.repeat(400), 'count = 1'), false)
    assert.ok(match('export const data = loadData()', 'data is assigned the result of loadData().'))
    assert.ok(match('export const x = 3', 'x', 'What does src/score.mjs export? Names only.'))
  })

  test('requested type must be explicit and consistent with both the answer and the binding', () => {
    const question = task + ' Give its value and type.'
    const source = 'export const score = 3.5'
    assert.ok(match(source, 'The numeric constant score is 3.5.', question))
    assert.ok(match(source, 'score = 3.5 (number).', question))
    for (const answer of ['score = 3.5', 'score = 3.5 as a string', 'score = 3.5 as a number or string', 'score = 3.5 (integer)']) {
      assert.equal(match(source, answer, question), false, answer)
    }
    assert.equal(match(source, 'score is a string with value 3.5'), false)
    assert.ok(match('export const score = "number"', 'score is the string "number".', question))
    assert.equal(match('export const enabled = true', 'enabled is the number true.', question), false)
    assert.ok(match('export const enabled = true', 'enabled is a boolean, true.', question))
  })

  test('a named question binds its answer to the exported name, including local aliases', () => {
    const question = 'What is the value of the exported count in src/score.mjs?'
    for (const source of [
      'export const value = 2\nexport const count = 6',
      'const count = 6; export { count }',
      'export { local as count }; const local = 6',
      'const local = 6; export const count = local, value = 2',
      'export const count = 6; export function run() {}',
    ]) {
      assert.ok(match(source, 'The count is 6.', question), source)
      assert.equal(match(source, 'The count is 999.', question), false, source)
      assert.equal(match(source, 'value = 2.', question), false, source)
      assert.equal(match(source, 'local = 6.', question), false, source)
      assert.equal(match(source, 'count = 6 and missing = 6.', question), false, source)
    }
    assert.ok(match('export const count = 6', 'count is a number.', 'What is the type of the exported count in src/score.mjs?'))
    assert.equal(match('export const count = 6', 'count is a string.', 'What is the type of the exported count in src/score.mjs?'), false)
  })

  test('all exported values and types must match their own names, regardless of answer order', () => {
    const question = task + ' Give the value and type of each export.'
    const source = 'export const value = 2, count = 6; const active = true; export { active as enabled }'
    assert.ok(match(source, 'count = 6 (number), enabled = true (boolean), value = 2 (number).', question))
    assert.ok(match('export const label = "count", count = 6', 'label = "count" (string), count = 6 (number).', question))
    for (const answer of [
      'value = 9 as a string.',
      'value = 2 (number).',
      'value = 6 (number), count = 2 (number), enabled = true (boolean).',
      'value = 2 (number), count = 6, enabled = true (boolean).',
      'value = 2 (number), count = 6 (boolean), enabled = true (number).',
      'value = 2 (number), count = 6 (number), enabled = false (boolean).',
    ]) assert.equal(match(source, answer, question), false, answer)
  })

  test('names-only inspection checks the full public list and distinguishes constants from other exports', () => {
    const question = 'What constants does src/score.mjs export? Names only.'
    const source = [
      'const local = init(), hidden = 0',
      'export { local as total }',
      'export const count = 6',
      'export function reset() {}',
      'export class Result {}',
    ].join('\n')
    for (const answer of ['total, count', '- `count`\n- `total`', '["count", "total"]']) {
      assert.ok(match(source, answer, question), answer)
    }
    for (const answer of ['fake, fabricated', 'count', 'local, count', 'total, Count', 'total, count, reset',
      'total, count, hidden', 'total, count, fake', 'total = 9, count = 6', 'count, count']) {
      assert.equal(match(source, answer, question), false, answer)
    }
    assert.ok(match(source, 'total, count, reset and Result', 'List all exported names in src/score.mjs.'))
    assert.ok(match(source, 'reset', 'Which functions does src/score.mjs export? Just the names.'))
    assert.ok(match('export * as results from "./data.js"', 'results', task + ' Names only.'))
    assert.equal(match('export * from "./data.js"', 'results', task + ' Names only.'), false)
    assert.equal(match('export const a = 1', 'a', task + ' Include names and values.'), false)
  })

  test('without a path the current module must be unique, observed completely and consistent with the answer', () => {
    const question = 'What does this module export?'
    const source = 'export const value = 2, count = 6'
    function read(target: string, content: string) {
      const { coverage } = projectFileRead(target, formatFileReadContent(content, { raw: true }), question)
      return { target, readCoverage: coverage }
    }
    const reads = [read('package.json', '{}'), read('src/source.js', source), read('./src/source.js', source)]
    for (const answer of ['It exports value = 2 and count = 6.', 'It exports count and value.']) {
      assert.ok(matchesRequestedLiteral(question, answer, reads), answer)
    }
    for (const answer of ['It exports value = 99.', 'It exports count = 2, value = 6.', 'It exports missing.']) {
      assert.equal(matchesRequestedLiteral(question, answer, reads), false, answer)
    }
    const other = read('src/other.js', 'export const missing = 3')
    assert.equal(matchesRequestedLiteral(question, 'missing = 3', [...reads, other]), false)
    assert.equal(matchesRequestedLiteral(question, 'missing = 3', []), false)
    assert.equal(matchesRequestedLiteral(question, 'count and value', structuredClone(reads)), false)
    assert.equal(matchesRequestedLiteral(question, 'count = 6', [read('source.js', source + '\n'.repeat(300))]), false)
    assert.ok(match(source, 'value, count', 'What does it export? Only the names.'))
    assert.equal(match(source, 'value, invented', 'What does it export? Only the names.'), false)
    assert.ok(match(source, 'count, value', 'Name all exports.'))
    assert.equal(match(source, 'fake, fabricated', 'Name all exports.'), false)
    assert.equal(match(source, 'count = 99', 'What is exported?'), false)
    assert.ok(match('export function start() {}', 'It exports the start function.', question))
    assert.equal(match('export function start() {}', 'It exports the reset function.', question), false)
    assert.ok(matchesRequestedLiteral('How do JavaScript exports work?', 'They expose module bindings.', []))
  })

  test('unsupported or missing exports do not authorize invented literal answers', () => {
    const question = 'What is the value of the exported count in src/score.mjs?'
    for (const source of [
      'export let count = 6; count = 7',
      'export const count = readCount()',
      'const count = 6; export { count } from "./other.mjs"',
      'const count = 6; export { count as other }',
      'export * from "./other.mjs"',
      'export const count =',
    ]) {
      assert.equal(match(source, 'count is 6.', question), false, source)
      assert.equal(match(source, 'count is 6.'), false, source)
    }
  })
})
