/**
 * Strict unified-diff parser + transactional hunk applier with an Aider-style
 * fallback ladder (udiff coder semantics, ported):
 *
 *   1. exact context match
 *   2. whitespace-stripped match (line-trim, then whitespace-normalized)
 *   3. fuzzy anchored apply (drop context lines around the change, port of
 *      Aider's apply_partial_hunk)
 *   4. hunk marked failed — never silently skipped
 *
 * Whole-patch semantics are transactional: any hunk hard-fails and nothing is
 * applied. Callers receive full per-hunk failure diagnostics.
 */

export type MatchStrategy = 'exact' | 'line_trim' | 'whitespace_normalized' | 'fuzzy_anchored' | 'append'

export interface PatchHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  /** Patch body lines without the leading op character. */
  lines: { op: ' ' | '-' | '+'; text: string }[]
  /** Newline markers attached to old and new EOF lines, respectively. */
  oldNoNewlineAtEof: boolean
  newNoNewlineAtEof: boolean
}

export interface PatchFileSection {
  oldPath: string
  newPath: string
  /** True when the section creates a file (/dev/null old path). */
  createsFile: boolean
  hunks: PatchHunk[]
}

export interface ParseSuccess {
  ok: true
  files: PatchFileSection[]
}

export interface ParseFailure {
  ok: false
  reason: 'empty_patch' | 'no_file_header' | 'bad_hunk_header' | 'bad_hunk_body' | 'hunk_count_mismatch' | 'invalid_file_operation'
  message: string
  /** 1-based line number in the patch text where the error was found. */
  lineNo: number
}

export type ParseResult = ParseSuccess | ParseFailure

export interface HunkFailure {
  file: string
  hunkIndex: number
  oldStart: number
  strategy: MatchStrategy
  reason: 'not_found' | 'ambiguous'
  message: string
}

export interface PatchApplySuccess {
  ok: true
  /** new content keyed by the patch's target path (as written in the patch). */
  results: { path: string; content: string; appliedHunks: number; strategies: MatchStrategy[] }[]
}

export interface PatchApplyFailure {
  ok: false
  failures: HunkFailure[]
  /** Diagnostic block listing every failed hunk and the lines it expected. */
  diagnostics: string
}

export type PatchApplyResult = PatchApplySuccess | PatchApplyFailure

// ── Parsing ────────────────────────────────────────────────────────────────

interface HunkHeaderCounts {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
}

export function parseHunkHeader(line: string): HunkHeaderCounts | null {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
  if (!match) return null
  // Unified diff omits ",1" for single-line ranges; a missing count means 1.
  // An explicit ",0" denotes an empty range, including context-free insertions.
  const values = [Number(match[1]), match[2] !== undefined ? Number(match[2]) : 1,
    Number(match[3]), match[4] !== undefined ? Number(match[4]) : 1]
  if (values.some((value) => !Number.isSafeInteger(value))) return null
  return { oldStart: values[0]!, oldLines: values[1]!, newStart: values[2]!, newLines: values[3]! }
}

function stripTimestamp(path: string): string {
  // `--- a/file.ts\t2026-01-01 ...` → `a/file.ts`
  const tab = path.indexOf('\t')
  return tab >= 0 ? path.slice(0, tab) : path
}

function normalizePatchPath(raw: string): string | null {
  let p = stripTimestamp(raw).trim()
  if (p === '/dev/null') return null
  if (p.startsWith('a/')) p = p.slice(2)
  else if (p.startsWith('b/')) p = p.slice(2)
  return p
}

/**
 * Parse a unified diff into per-file sections. Strict: anything that is not a
 * well-formed unified diff is a parse error — never a silent guess.
 */
export function parseUnifiedDiff(patchText: string): ParseResult {
  if (patchText.trim().length === 0) {
    return { ok: false, reason: 'empty_patch', message: 'apply_patch: patch text is empty', lineNo: 1 }
  }
  const rawLines = patchText.split('\n')
  // A trailing newline produces a final empty element; drop it.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop()

  const files: PatchFileSection[] = []
  let current: PatchFileSection | null = null
  let hunk: PatchHunk | null = null
  let seenOld = false
  let seenNew = false
  let lastPath: string | null = null

  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = i + 1
    const line = rawLines[i] ?? ''

    if (hunk !== null) {
      if (line.startsWith('\\')) {
        const previous = hunk.lines[hunk.lines.length - 1]
        if (previous?.op === '-' || previous?.op === ' ') hunk.oldNoNewlineAtEof = true
        if (previous?.op === '+' || previous?.op === ' ') hunk.newNoNewlineAtEof = true
        continue
      }
      // '--- '/'+++ ' lines are ambiguous with '-'/'+' hunk lines. When the
      // hunk's declared counts are already satisfied, a file header ends the
      // hunk; a genuine deletion/addition of a '-- ...' line can only appear
      // while counts are still open.
      if (/^(--- |\+\+\+ )/.test(line)) {
        const oldCount = hunk.lines.filter((l) => l.op === ' ' || l.op === '-').length
        const newCount = hunk.lines.filter((l) => l.op === ' ' || l.op === '+').length
        if (oldCount === hunk.oldLines && newCount === hunk.newLines) {
          hunk = null
          // fall through to header handling below
        }
      }
    }
    if (hunk !== null) {
      const op = line[0]
      if (op === ' ' || op === '-' || op === '+' || line === '') {
        // An entirely empty line inside a hunk is an empty context line
        // (common when trailing whitespace is stripped by transports).
        hunk.lines.push({ op: (op === undefined || line === '' ? ' ' : op) as ' ' | '-' | '+', text: line === '' ? '' : line.slice(1) })
        continue
      }
      // Any other line ends the hunk; validate counts before falling through.
      const countError = validateHunkCounts(hunk, lineNo)
      if (countError) return countError
      hunk = null
    }

    if (line.startsWith('--- ')) {
      // A new '---' header flushes the previous completed section (multi-file
      // patches do not always carry an intervening `diff` line).
      if (current !== null && current.hunks.length > 0) files.push(current)
      const path = normalizePatchPath(line.slice(4))
      if (path === null) {
        seenOld = true
        current = { oldPath: '', newPath: '', createsFile: true, hunks: [] }
      } else {
        seenOld = true
        current = { oldPath: path, newPath: path, createsFile: false, hunks: [] }
      }
      continue
    }
    if (line.startsWith('+++ ')) {
      if (!seenOld || current === null) {
        return {
          ok: false,
          reason: 'no_file_header',
          message: `apply_patch: '+++' header at line ${lineNo} without a preceding '---' header`,
          lineNo,
        }
      }
      const path = normalizePatchPath(line.slice(4))
      if (path === null) return fileOperationFailure(lineNo, 'file deletion is unsupported')
      current.newPath = path
      if (current.oldPath === '') current.oldPath = path
      seenNew = true
      continue
    }
    if (line.startsWith('@@')) {
      const counts = parseHunkHeader(line)
      if (!counts) {
        return {
          ok: false,
          reason: 'bad_hunk_header',
          message: `apply_patch: malformed hunk header at line ${lineNo}: "${line}"`,
          lineNo,
        }
      }
      if (current === null) {
        // Header-only hunks (no ---/+++) carry the previous file's path, like
        // Aider's get_edits: fall back to the last seen path.
        if (lastPath === null) {
          return {
            ok: false,
            reason: 'no_file_header',
            message: `apply_patch: hunk header at line ${lineNo} has no preceding '---'/'+++' file header`,
            lineNo,
          }
        }
        current = { oldPath: lastPath, newPath: lastPath, createsFile: false, hunks: [] }
      }
      current.hunks.push({ ...counts, lines: [], oldNoNewlineAtEof: false, newNoNewlineAtEof: false })
      hunk = current.hunks[current.hunks.length - 1] ?? null
      if (current.oldPath) lastPath = current.oldPath
      continue
    }
    if (line.startsWith('diff ')) {
      // A new `diff` line flushes the previous section.
      if (current !== null && current.hunks.length > 0) files.push(current)
      current = null
      seenOld = false
      seenNew = false
      continue
    }
    if (
      line.startsWith('index ') ||
      line.startsWith('new file mode') ||
      line.startsWith('deleted file mode') ||
      line.startsWith('similarity ') ||
      line.startsWith('rename from') ||
      line.startsWith('rename to') ||
      line.startsWith('Binary files')
    ) {
      if (line.startsWith('deleted file mode') || line.startsWith('rename from') || line.startsWith('rename to')) {
        return fileOperationFailure(lineNo, 'deletion and rename metadata are unsupported')
      }
      continue
    }
    return {
      ok: false,
      reason: 'bad_hunk_body',
      message: `apply_patch: unexpected line ${lineNo} outside hunk context: "${line.slice(0, 80)}"`,
      lineNo,
    }
  }
  if (hunk !== null) {
    const countError = validateHunkCounts(hunk, rawLines.length)
    if (countError) return countError
  }
  if (current !== null && current.hunks.length > 0) files.push(current)

  if (files.length === 0) {
    return {
      ok: false,
      reason: 'no_file_header',
      message: 'apply_patch: no hunks found — patch contains no applicable file sections',
      lineNo: 1,
    }
  }
  const targetPaths = files.map((file) => file.newPath || file.oldPath)
  if (new Set(targetPaths).size !== targetPaths.length) return fileOperationFailure(rawLines.length, 'duplicate target sections are unsupported')
  if (files.some((file) => !file.oldPath || !file.newPath || file.oldPath !== file.newPath)) {
    return fileOperationFailure(rawLines.length, 'path changes are unsupported')
  }
  return { ok: true, files }
}

function fileOperationFailure(lineNo: number, message: string): ParseFailure {
  return { ok: false, reason: 'invalid_file_operation', message: `apply_patch: ${message}`, lineNo }
}

function validateHunkCounts(hunk: PatchHunk, lineNo: number): ParseFailure | null {
  const old = hunk.lines.filter((l) => l.op === ' ' || l.op === '-').length
  const neu = hunk.lines.filter((l) => l.op === ' ' || l.op === '+').length
  if (old !== hunk.oldLines || neu !== hunk.newLines) {
    return {
      ok: false,
      reason: 'hunk_count_mismatch',
      message:
        `apply_patch: hunk at line ${lineNo} declares -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} ` +
        `but body contains ${old} old / ${neu} new lines`,
      lineNo,
    }
  }
  return null
}

// ── Line comparison levels ─────────────────────────────────────────────────

function lineTrim(s: string): string {
  return s.trim()
}

function whitespaceNormalized(s: string): string {
  return s.trim().replace(/\s+/g, ' ')
}

function makeComparator(strategy: 'exact' | 'line_trim' | 'whitespace_normalized'): (a: string, b: string) => boolean {
  if (strategy === 'exact') return (a, b) => a === b
  if (strategy === 'line_trim') return (a, b) => lineTrim(a) === lineTrim(b)
  return (a, b) => whitespaceNormalized(a) === whitespaceNormalized(b)
}

// ── Location ───────────────────────────────────────────────────────────────

interface LocateResult {
  kind: 'found'
  index: number
  strategy: 'exact' | 'line_trim' | 'whitespace_normalized'
}
interface LocateMiss {
  kind: 'not_found'
  strategy: 'exact' | 'line_trim' | 'whitespace_normalized'
}
interface LocateAmbiguous {
  kind: 'ambiguous'
  count: number
  strategy: 'exact' | 'line_trim' | 'whitespace_normalized'
}

function locateSequence(
  contentLines: string[],
  seq: string[],
  strategy: 'exact' | 'line_trim' | 'whitespace_normalized',
  hintIndex: number,
): LocateResult | LocateMiss | LocateAmbiguous {
  // Only the explicit zero-context path in applyHunk can use a coordinate alone.
  if (seq.length === 0) return { kind: 'not_found', strategy }
  const cmp = makeComparator(strategy)
  let firstMatch: number | null = null
  let matchCount = 0
  const maxStart = contentLines.length - seq.length
  const nearestStart = Math.min(maxStart, Math.max(0, Math.trunc(hintIndex)))
  let left = nearestStart
  let right = nearestStart + 1
  while (left >= 0 || right <= maxStart) {
    let start: number
    if (left < 0) start = right++
    else if (right > maxStart) start = left--
    else if (Math.abs(left - hintIndex) <= Math.abs(right - hintIndex)) start = left--
    else start = right++
    let ok = true
    for (let i = 0; i < seq.length; i++) {
      if (!cmp(contentLines[start + i] ?? '', seq[i] ?? '')) {
        ok = false
        break
      }
    }
    if (ok) {
      firstMatch ??= start
      matchCount++
    }
  }
  if (matchCount === 1) return { kind: 'found', index: firstMatch ?? 0, strategy }
  if (matchCount > 1) return { kind: 'ambiguous', count: matchCount, strategy }
  return { kind: 'not_found', strategy }
}

// ── Hunk application ───────────────────────────────────────────────────────

function outerContext(lines: PatchHunk['lines']): { preceding: number; following: number } {
  const preceding = lines.findIndex((l) => l.op !== ' ')
  if (preceding < 0) return { preceding: 0, following: 0 }
  let following = 0
  while (lines[lines.length - 1 - following]?.op === ' ') following++
  return { preceding, following }
}

export interface HunkApplyOutcome {
  ok: true
  content: string
  strategy: MatchStrategy
}
export interface HunkApplyFail {
  ok: false
  reason: 'not_found' | 'ambiguous'
  strategy: MatchStrategy
  message: string
}

export type HunkApplyResult = HunkApplyOutcome | HunkApplyFail

/**
 * Apply one hunk to file content using the fallback ladder. Ported from
 * Aider's udiff coder: directly_apply_hunk (exact → whitespace-flexible) then
 * apply_partial_hunk (progressively drop context lines).
 */
export function applyHunk(content: string, hunk: PatchHunk): HunkApplyResult {
  const lineEnding = content.includes('\r\n') ? '\r\n' : '\n'
  const bom = content.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = bom ? content.slice(1) : content
  if ((content.includes('\r\n') && /(?<!\r)\n/.test(body)) || /\r(?!\n)/.test(body)) {
    return { ok: false, reason: 'not_found', strategy: 'exact', message: 'mixed line endings are unsupported' }
  }
  const trailingNewline = body.endsWith('\n') || body.length === 0
  const contentLines = body.length === 0 ? [] : body.replace(/\r?\n$/, '').split(/\r?\n/)
  const hint = hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1

  // Existing files supply their own line ending. Empty targets take it from
  // the patch, whose body lines still carry the CR of a CRLF terminator.
  const patchLine = (text: string): string => body.length > 0 ? text.replace(/\r$/, '') : text
  const before = hunk.lines.filter((l) => l.op !== '+').map((l) => patchLine(l.text))

  // Copy matched context from the file, including its original indentation
  // when whitespace-tolerant comparisons were needed to locate the hunk.
  const applyAt = (start: number, strategy: MatchStrategy, dropBefore = 0, dropAfter = 0): HunkApplyOutcome => {
    const newLines = contentLines.slice(0, start)
    let end = start
    for (const line of hunk.lines.slice(dropBefore, hunk.lines.length - dropAfter)) {
      if (line.op === '+') newLines.push(patchLine(line.text))
      else {
        if (line.op === ' ') newLines.push(contentLines[end]!)
        end++
      }
    }
    const finalNewline = end === contentLines.length ? eofNewlineState(trailingNewline, hunk) : trailingNewline
    return { ok: true, content: bom + joinLines(newLines.concat(contentLines.slice(end)), lineEnding, finalNewline), strategy }
  }

  // Context-free insertion position is defined by the number of old lines
  // preceding the insertion (oldStart), including zero for prepend.
  if (hunk.oldLines === 0 && before.length === 0) {
    if (hint < 0 || hint > contentLines.length) {
      return { ok: false, reason: 'not_found', strategy: 'append', message: 'insertion position is outside the file' }
    }
    return applyAt(hint, 'append')
  }

  const isInsertion = hunk.lines.some((l) => l.op === '+') && !hunk.lines.some((l) => l.op === '-')
  const hasAnchor = before.some((l) => l.trim() !== '')
  if (isInsertion && !hasAnchor) {
    return {
      ok: false,
      reason: 'not_found',
      strategy: 'exact',
      message: 'Insertion requires nonblank context. Reread the file and include a unique surrounding line.',
    }
  }

  // Ladder levels 1–2: full before-sequence match at decreasing strictness.
  for (const strategy of ['exact', 'line_trim', 'whitespace_normalized'] as const) {
    const located = locateSequence(contentLines, before, strategy, hint)
    if (located.kind === 'found') return applyAt(located.index, strategy)
    if (located.kind === 'ambiguous') {
      return {
        ok: false,
        reason: 'ambiguous',
        strategy,
        message: `hunk @@ -${hunk.oldStart},${hunk.oldLines} matches ${located.count} locations after ${strategy} comparison. Reread the file and add context to disambiguate.`,
      }
    }
  }

  // Level 3: fuzzy anchored apply — drop context lines (Aider
  // apply_partial_hunk). Requires a unique match of the reduced sequence.
  if (hasAnchor) {
    const { preceding, following } = outerContext(hunk.lines)
    // The full sequence was already tried. Equally long reductions on opposite
    // sides of an insertion must agree on the position of the first addition.
    for (let drop = 1; drop <= preceding + following; drop++) {
      let candidate: { start: number; firstChange: number; dropBefore: number } | undefined
      const minBefore = Math.max(0, drop - following)
      const maxBefore = Math.min(preceding, drop)
      for (let dropBefore = minBefore; dropBefore <= maxBefore; dropBefore++) {
        const dropAfter = drop - dropBefore
        const reducedBefore = before.slice(dropBefore, before.length - dropAfter)
        if (!reducedBefore.some((l) => l.trim() !== '')) continue
        for (const strategy of ['exact', 'line_trim'] as const) {
          const located = locateSequence(contentLines, reducedBefore, strategy, hint)
          if (located.kind === 'found') {
            const firstChange = located.index + preceding - dropBefore
            if (candidate && candidate.firstChange !== firstChange) {
              return {
                ok: false,
                reason: 'ambiguous',
                strategy: 'fuzzy_anchored',
                message: 'Insertion anchors disagree. Reread the file and include more context.',
              }
            }
            candidate = { start: located.index, firstChange, dropBefore }
            break
          }
          if (located.kind === 'ambiguous') {
            return {
              ok: false,
              reason: 'ambiguous',
              strategy: 'fuzzy_anchored',
              message: `hunk @@ -${hunk.oldStart},${hunk.oldLines} reduced form matches ${located.count} locations. Reread the file and add context to disambiguate.`,
            }
          }
        }
        if (candidate && !isInsertion) break
      }
      if (candidate) return applyAt(candidate.start, 'fuzzy_anchored', candidate.dropBefore, drop - candidate.dropBefore)
    }
  }

  return {
    ok: false,
    reason: 'not_found',
    strategy: 'fuzzy_anchored',
    message:
      `hunk @@ -${hunk.oldStart},${hunk.oldLines} does not apply. Reread the file for current context. These ` +
      `${before.length} lines are not present (exact, whitespace-stripped, or fuzzy-anchored):\n${before.map((l) => ' ' + l).join('\n')}`,
  }
}

function eofNewlineState(existing: boolean, hunk: PatchHunk): boolean {
  if (hunk.newNoNewlineAtEof) return false
  if (hunk.oldNoNewlineAtEof) return true
  return existing
}

function joinLines(lines: string[], lineEnding: string, trailingNewline: boolean): string {
  const joined = lines.join(lineEnding)
  return trailingNewline && lines.length > 0 ? joined + lineEnding : joined
}

// ── Whole-file / whole-patch application ───────────────────────────────────

export interface PreparedFileContent {
  path: string
  originalContent: string
}

/**
 * Apply a parsed patch to in-memory file contents. Transactional: if any hunk
 * fails, nothing is applied and full diagnostics are returned.
 */
export function applyPatchInMemory(
  files: PatchFileSection[],
  readContent: (path: string) => string,
): PatchApplyResult {
  const failures: HunkFailure[] = []
  const results: { path: string; content: string; appliedHunks: number; strategies: MatchStrategy[] }[] = []

  for (const file of files) {
    const path = file.newPath || file.oldPath
    const content = readContent(path)
    let current = content
    const strategies: MatchStrategy[] = []
    let lineDelta = 0
    for (let h = 0; h < file.hunks.length; h++) {
      const hunk = file.hunks[h]
      if (!hunk) continue
      const outcome = applyHunk(current, { ...hunk, oldStart: hunk.oldStart + lineDelta })
      if (!outcome.ok) {
        failures.push({
          file: path,
          hunkIndex: h,
          oldStart: hunk.oldStart,
          strategy: outcome.strategy,
          reason: outcome.reason,
          message: outcome.message,
        })
        continue
      }
      current = outcome.content
      strategies.push(outcome.strategy)
      lineDelta += hunk.newLines - hunk.oldLines
    }
    results.push({ path, content: current, appliedHunks: strategies.length, strategies })
  }

  if (failures.length > 0) {
    const diagnostics = failures
      .map(
        (f) =>
          `HUNK FAILED (not applied): ${f.file} hunk #${f.hunkIndex + 1} (@@ -${f.oldStart}) via ${f.strategy}: ${f.reason}\n${f.message}`,
      )
      .join('\n\n')
    return { ok: false, failures, diagnostics }
  }
  return { ok: true, results }
}

// ── Reverse patch (for round-trip verification) ────────────────────────────

/** Build the patch that undoes `patchText`: swaps paths and -/+ operations. */
export function reverseParsedPatch(files: PatchFileSection[]): PatchFileSection[] {
  return files.map((file) => ({
    oldPath: file.newPath,
    newPath: file.oldPath,
    createsFile: false,
    hunks: file.hunks.map((hunk) => ({
      oldStart: hunk.newStart,
      oldLines: hunk.newLines,
      newStart: hunk.oldStart,
      newLines: hunk.oldLines,
      oldNoNewlineAtEof: hunk.newNoNewlineAtEof,
      newNoNewlineAtEof: hunk.oldNoNewlineAtEof,
      lines: hunk.lines.map((l) => ({ op: l.op === '-' ? ('+' as const) : l.op === '+' ? ('-' as const) : l.op, text: l.text })),
    })),
  }))
}
