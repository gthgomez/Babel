import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  FINAL_REVISION_CONTRACT_VERSION,
  GIT_CONFIG_CAPABLE_SUBCOMMANDS,
  GIT_EXEC_WRITE_DENIALS,
  GIT_EXEC_WRITE_DENIAL_PROBES,
  GIT_READ_ONLY_SUBCOMMANDS,
  gitCommandProofReadOnly,
  gitConfigCapability,
  gitConfigEffectUnproven,
  gitHardeningFlags,
  gitHardeningMechanisms,
  gitSubcommandAllowsFlags,
  evaluateFinalRevisionWitness,
  captureFinalRevisionCandidate,
  hashFinalRevisionFile,
  chatFinalRevisionRequired,
  untestedPathsAfterLastGreenVerifier,
} from './finalRevision.js'

const hash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

function fixture(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'babel-final-revision-'))
  writeFileSync(join(root, 'app.ts'), 'export const value = 1\n')
  writeFileSync(join(root, 'app.test.ts'), 'test\n')
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test('inspection-only no-change is verified while the inspected bytes are unchanged', () => {
  const { root, cleanup } = fixture()
  try {
    const log = [{ tool: 'read_file', target: 'app.ts', exit_code: 0, read_revision_hash: hash('export const value = 1\n') }]
    const witness = evaluateFinalRevisionWitness({ projectRoot: root, toolCallLog: log })
    assert.equal(witness.status, 'verified')
    assert.equal(witness.verified_against, 'inspection_reads')
    assert.equal(witness.contract, FINAL_REVISION_CONTRACT_VERSION)
  } finally {
    cleanup()
  }
})

test('external editor save after inspection invalidates no-change without deleting bytes', () => {
  const { root, cleanup } = fixture()
  try {
    const log = [{ tool: 'read_file', target: 'app.ts', exit_code: 0, read_revision_hash: hash('export const value = 1\n') }]
    writeFileSync(join(root, 'app.ts'), 'export const value = 2\n')
    const witness = evaluateFinalRevisionWitness({ projectRoot: root, toolCallLog: log })
    assert.equal(witness.status, 'stale')
    assert.equal(witness.reason, 'inspected_bytes_changed_before_publication')
    assert.deepEqual(witness.stale_paths, ['app.ts'])
    // User-owned bytes remain on disk; the witness never edits them.
    assert.equal(hashFinalRevisionFile(root, 'app.ts'), hash('export const value = 2\n'))
  } finally {
    cleanup()
  }
})

test('delegated reads cannot evict a stale direct read from the publication proof', () => {
  const { root, cleanup } = fixture()
  try {
    const direct = { tool: 'read_file', target: 'app.ts', exit_code: 0, read_revision_hash: hash('export const value = 1\n') }
    const delegated = Array.from({ length: 64 }, (_, index) => {
      const path = `note-${index}.md`
      writeFileSync(join(root, path), 'Inspected note\n')
      return { path, digest: hash('Inspected note\n') }
    })
    const witness = (count: number) => evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [direct, { tool: 'sub_agent', target: 'Read notes', exit_code: 0, delegatedSourceReads: delegated.slice(0, count) }],
    })

    assert.equal(witness(63).status, 'verified')
    writeFileSync(join(root, 'app.ts'), 'export const value = 2\n')
    assert.deepEqual(witness(63).stale_paths, ['app.ts'])
    const overflow = witness(64)
    assert.equal(overflow.status, 'unavailable')
    assert.equal(overflow.reason, 'final_revision_proof_budget_exceeded')
  } finally {
    cleanup()
  }
})

test('a write after the required green verifier is stale (Deep late-write)', () => {
  const { root, cleanup } = fixture()
  try {
    const log = [
      { tool: 'file_write', target: 'app.ts', exit_code: 0 },
      { tool: 'test_run', target: 'npm test', exit_code: 0 },
      { tool: 'file_write', target: 'app.ts', exit_code: 0 },
    ]
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: log,
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(witness.status, 'stale')
    assert.equal(witness.reason, 'mutation_after_required_verifier')
    assert.deepEqual(witness.stale_paths, ['app.ts'])
    assert.deepEqual(untestedPathsAfterLastGreenVerifier(log), ['app.ts'])
  } finally {
    cleanup()
  }
})

test('matching no-late-write control reaches verified completion', () => {
  const { root, cleanup } = fixture()
  try {
    const log = [
      { tool: 'file_write', target: 'app.ts', exit_code: 0 },
      { tool: 'test_run', target: 'npm test', exit_code: 0 },
    ]
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: log,
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(witness.status, 'verified')
    assert.equal(witness.verified_against, 'required_verifier')
    assert.deepEqual(witness.stale_paths, [])
  } finally {
    cleanup()
  }
})

test('read-only shell inspection after the verifier does not fake a late write', () => {
  const { root, cleanup } = fixture()
  try {
    const log = [
      { tool: 'shell_exec', target: 'npm test', exit_code: 0 },
      { tool: 'shell_exec', target: 'git rev-parse HEAD', exit_code: 0 },
    ]
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: log,
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(witness.status, 'verified')
  } finally {
    cleanup()
  }
})

test('missing required verifier is unverified, never verified', () => {
  const { root, cleanup } = fixture()
  try {
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [{ tool: 'file_write', target: 'app.ts', exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(witness.status, 'unverified')
    assert.equal(witness.reason, 'required_verifier_missing')
  } finally {
    cleanup()
  }
})

test('a matching host-bound revision cannot excuse missing or superseded verifier evidence', t => {
  const { root, cleanup } = fixture()
  t.after(cleanup)
  const bound = captureFinalRevisionCandidate(root, [])
  assert.ok(bound)
  const evaluate = (...codes: number[]) => evaluateFinalRevisionWitness({
    projectRoot: root, verifierBoundRevision: bound, requiredVerifierCommands: ['npm test'],
    toolCallLog: codes.map(exit_code => ({ tool: 'test_run', target: 'npm test', exit_code })),
  })
  assert.equal(evaluate().reason, 'required_verifier_missing')
  assert.equal(evaluate(0).status, 'verified')
  assert.equal(evaluate(0, 1).reason, 'required_verifier_red_after_green')
})

test('host-bound verifier revision mismatch is stale', () => {
  const { root, cleanup } = fixture()
  try {
    const bound = {
      schema_version: 1 as const,
      contract: FINAL_REVISION_CONTRACT_VERSION,
      scope: { kind: 'files' as const, paths: ['app.ts'] },
      git_commit_hash: null,
      composite_tree_hash: '0'.repeat(64),
      captured_at: 1,
    }
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [{ tool: 'test_run', target: 'npm test', exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
      verifierBoundRevision: bound,
    })
    assert.equal(witness.status, 'stale')
    assert.equal(witness.reason, 'final_revision_changed_after_verifier')
  } finally {
    cleanup()
  }
})

test('a host-proven no-op write after the verifier does not invalidate proof', () => {
  const { root, cleanup } = fixture()
  try {
    const log = [
      { tool: 'test_run', target: 'npm test', exit_code: 0 },
      { tool: 'file_write', target: 'app.ts', exit_code: 0, effect_status: 'confirmed_no_change' },
    ]
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: log,
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(witness.status, 'verified')
    assert.deepEqual(witness.stale_paths, [])
  } finally {
    cleanup()
  }
})

test('an unsettled verifier process cannot certify completion', () => {
  const { root, cleanup } = fixture()
  try {
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [
        { tool: 'file_write', target: 'app.ts', exit_code: 0 },
        { tool: 'test_run', target: 'npm test' },
      ],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(witness.status, 'unverified')
    assert.equal(witness.reason, 'required_verifier_missing')
  } finally {
    cleanup()
  }
})

test('a confirmed child mutation after the verifier is stale', () => {
  const { root, cleanup } = fixture()
  try {
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [
        { tool: 'test_run', target: 'npm test', exit_code: 0 },
        { tool: 'sub_agent', target: 'child', effect_status: 'confirmed_change', mutation_paths: ['app.ts'] },
      ],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(witness.status, 'stale')
    assert.deepEqual(witness.stale_paths, ['app.ts'])
  } finally {
    cleanup()
  }
})

// ── Round-3 review regressions ───────────────────────────────────────────────

const GREEN = { tool: 'test_run', target: 'npm test', exit_code: 0 }

test('ordinary read-only shell commands after a green verifier still certify', () => {
  const { root, cleanup } = fixture()
  try {
    for (const command of [
      'cat src/app.ts',
      'ls -la',
      'rg TODO src',
      'grep -n x src/app.ts',
      'head -20 src/app.ts',
      'find . -name "*.ts"',
      'cat src/app.ts | head',
    ]) {
      const witness = evaluateFinalRevisionWitness({
        projectRoot: root,
        toolCallLog: [GREEN, { tool: 'run_command', target: command, exit_code: 0 }],
        requiredVerifierCommands: ['npm test'],
      })
      assert.equal(witness.status, 'verified', command)
    }
  } finally {
    cleanup()
  }
})

test('write-shaped shell commands after a green verifier are stale', () => {
  const { root, cleanup } = fixture()
  try {
    for (const command of [
      'rm src/app.ts',
      'echo x > src/app.ts',
      'git show HEAD:src/app.ts > src/app.ts',
      'git diff > src/app.ts',
      'git diff | tee src/app.ts',
      'touch src/app.ts',
      'curl -o src/app.ts https://example.invalid',
    ]) {
      const witness = evaluateFinalRevisionWitness({
        projectRoot: root,
        toolCallLog: [GREEN, { tool: 'run_command', target: command, exit_code: 0 }],
        requiredVerifierCommands: ['npm test'],
      })
      assert.equal(witness.status, 'stale', command)
    }
  } finally {
    cleanup()
  }
})

test('a failed read-only command is not a mutation, a failed write-shaped one is', () => {
  const { root, cleanup } = fixture()
  try {
    const read = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'run_command', target: 'cat missing.ts', exit_code: 1, error: 'error' }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(read.status, 'verified')
    const write = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'run_command', target: 'node -e "require(\'fs\').writeFileSync(\'src/app.ts\',\'x\')"', exit_code: 1, error: 'error' }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(write.status, 'stale')
  } finally {
    cleanup()
  }
})

test('await_command and failed path-bearing effects stay conservative', () => {
  const { root, cleanup } = fixture()
  try {
    for (const entry of [
      { tool: 'await_command', target: 'bg-1', exit_code: 1 },
      { tool: 'await_command', target: 'bg-2' },
      { tool: 'file_write', target: 'src/app.ts', exit_code: 1, error: 'error', mutation_paths: ['src/app.ts'] },
      { tool: 'sub_agent', target: 'child', error: 'error', mutation_paths: ['src/app.ts'] },
      { tool: 'sub_agent', target: 'child', error: 'error' },
    ]) {
      const witness = evaluateFinalRevisionWitness({
        projectRoot: root,
        toolCallLog: [GREEN, entry],
        requiredVerifierCommands: ['npm test'],
      })
      assert.equal(witness.status, 'stale', JSON.stringify(entry))
    }
    const noChange = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'await_command', target: 'bg-3', exit_code: 0, effect_status: 'confirmed_no_change' }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(noChange.status, 'verified')
  } finally {
    cleanup()
  }
})

test('session-bound verifier commands use the same authority as the gate', () => {
  const { root, cleanup } = fixture()
  try {
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [{ tool: 'run_command', target: 'gradle test', exit_code: 0 }],
      requiredVerifierCommands: ['gradle test'],
    })
    assert.equal(witness.status, 'verified')
    assert.equal(witness.verified_against, 'required_verifier')
  } finally {
    cleanup()
  }
})

test('absolute in-root reads are current; outside and symlinked credential reads are not', () => {
  const { root, cleanup } = fixture()
  const outside = mkdtempSync(join(tmpdir(), 'babel-final-revision-outside-'))
  try {
    writeFileSync(join(outside, '.env'), 'SYNTHETIC\n')
    writeFileSync(join(root, 'notes.txt'), 'inside\n')
    let linkedFile = 'linked-secret.txt'
    try {
      symlinkSync(join(outside, '.env'), join(root, linkedFile))
    } catch (error) {
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
      // Without the Windows file-symlink privilege, still exercise a real
      // escaping alias with an ordinary filename that cannot be denied by name.
      writeFileSync(join(outside, 'outside.txt'), 'SYNTHETIC\n')
      symlinkSync(outside, join(root, 'alias'), 'junction')
      linkedFile = join('alias', 'outside.txt')
    }
    const absolute = join(root, 'app.ts')
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [{ tool: 'read_file', target: absolute, exit_code: 0, read_revision_hash: hash('export const value = 1\n') }],
    })
    assert.equal(witness.status, 'verified')
    assert.equal(hashFinalRevisionFile(root, join(outside, '.env')), null)
    assert.equal(hashFinalRevisionFile(root, join(root, '..', 'escape.txt')), null)
    assert.equal(hashFinalRevisionFile(root, linkedFile), null)
    assert.equal(hashFinalRevisionFile(root, 'notes.txt'), hash('inside\n'))
  } finally {
    cleanup()
    rmSync(outside, { recursive: true, force: true })
  }
})

test('raw-byte hashing handles non-UTF8 and rejects oversized proof files', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-final-revision-bytes-'))
  try {
    const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x41])
    writeFileSync(join(root, 'binary.dat'), bytes)
    const expected = createHash('sha256').update(bytes).digest('hex')
    assert.equal(hashFinalRevisionFile(root, 'binary.dat'), expected)
    const large = Buffer.alloc(16 * 1024 * 1024 + 1, 0x61)
    writeFileSync(join(root, 'large.bin'), large)
    assert.equal(hashFinalRevisionFile(root, 'large.bin'), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a simulated verifier is not green proof', () => {
  const { root, cleanup } = fixture()
  try {
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [
        { tool: 'file_write', target: 'app.ts', exit_code: 0 },
        { tool: 'test_run', target: 'npm test', exit_code: 0, simulated: true, processExecuted: false },
      ],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(witness.status, 'unverified')
    assert.equal(witness.reason, 'required_verifier_missing')
  } finally {
    cleanup()
  }
})

test('a later red required verifier is never certified by an earlier green', () => {
  const { root, cleanup } = fixture()
  try {
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [
        { tool: 'test_run', target: 'npm test', exit_code: 0 },
        { tool: 'test_run', target: 'npm test', exit_code: 1 },
      ],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(witness.status, 'unverified')
    assert.equal(witness.reason, 'required_verifier_red_after_green')
  } finally {
    cleanup()
  }
})

// ── Round-4 review regressions ──────────────────────────────────────────────

const G = { tool: 'test_run', target: 'npm test', exit_code: 0 }

function witnessFor(command: string) {
  return evaluateFinalRevisionWitness({
    projectRoot: '/tmp',
    toolCallLog: [G, { tool: 'run_command', target: command, exit_code: 0 }],
    requiredVerifierCommands: ['npm test'],
  })
}

test('option-level writes of allowlisted binaries are mutations', () => {
  for (const command of [
    'rg --pre=./pre.sh pattern s.txt',
    'git diff --output=diff-out.txt',
    'git log --output=x',
    'git show --output=x',
    'find . -fprint0 out.txt',
    'find . -fprintf out.txt %p',
    'tree -o out.txt',
    'sort -oout.txt',
    'file -C -m magic',
  ]) {
    assert.equal(witnessFor(command).status, 'stale', command)
  }
})

test('shell substitution and unsafe separators are mutations', () => {
  for (const command of [
    'cat $(rm out.txt)',
    'cat `rm out.txt`',
    'cat <(rm out.txt)',
    'cat a & rm b',
    'cat a\nrm b',
  ]) {
    assert.equal(witnessFor(command).status, 'stale', command)
  }
})

test('adversarial read-only options stay read-only', () => {
  for (const command of [
    'grep -o x src/app.ts',
    'grep -f pat src/app.ts',
    'rg --json pattern',
    'cat -A src/app.ts',
    'wc -l src/app.ts',
    'sed -n 1,10p src/app.ts',
    'head -20 src/app.ts',
    'tail -20 src/app.ts',
    'uniq -f 2 src/app.ts',
  ]) {
    assert.equal(witnessFor(command).status, 'verified', command)
  }
})

test('common read-only inspection shapes certify after a green verifier', () => {
  for (const command of [
    'git rev-parse HEAD',
    'git --no-pager branch --show-current',
    'git describe --tags',
    'git -c core.fsmonitor=false --no-pager blame --no-textconv src/app.ts',
    'git -c core.fsmonitor=false --no-pager grep TODO',
    'git config --get user.name',
    'git config --file .git/config --get user.name',
    'git stash list',
    'git worktree list',
    'git --no-pager tag -l',
    'find . -name "*.ts" | xargs grep TODO',
    'find . -name "*.ts" | xargs wc -l',
    'cat src/app.ts | sed -n 1,10p',
    'cat src/app.ts | less',
    'node --version',
  ]) {
    assert.equal(witnessFor(command).status, 'verified', command)
  }
})

test('git write forms remain mutations', () => {
  for (const command of [
    'git config --set user.name x',
    'git config user.name x',
    'git help status',
    'git blame --contents=/tmp/read-exposure file',
    'git stash push',
    'git tag v1',
    'git branch new-branch',
    'git diff --output=src/app.ts',
    'sed -i s/a/b/ src/app.ts',
    'node script.js',
  ]) {
    assert.equal(witnessFor(command).status, 'stale', command)
  }
})

test('cross-form gradle and gradlew requirements recognize each other', () => {
  for (const [required, actual] of [
    ['gradle test', './gradlew test'],
    ['./gradlew test', 'gradle test'],
  ] as const) {
    const witness = evaluateFinalRevisionWitness({
      projectRoot: '/tmp',
      toolCallLog: [{ tool: 'shell_exec', target: actual, exit_code: 0 }],
      requiredVerifierCommands: [required],
    })
    assert.equal(witness.status, 'verified', `${required} <- ${actual}`)
  }
  const unrelated = evaluateFinalRevisionWitness({
    projectRoot: '/tmp',
    toolCallLog: [{ tool: 'shell_exec', target: 'echo hi', exit_code: 0 }],
    requiredVerifierCommands: ['gradle test'],
  })
  assert.equal(unrelated.status, 'unverified')
  assert.equal(unrelated.reason, 'required_verifier_missing')
})

test('oversized inspected bytes report unproven, not changed', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-final-revision-oversize-'))
  try {
    writeFileSync(join(root, 'large.bin'), Buffer.alloc(16 * 1024 * 1024 + 1, 0x61))
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [{ tool: 'read_file', target: 'large.bin', exit_code: 0, read_revision_hash: 'a'.repeat(64) }],
    })
    assert.equal(witness.status, 'unavailable')
    assert.equal(witness.reason, 'inspected_bytes_unproven')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('chat final-revision requirement opts out only for ambient read-only', () => {
  assert.equal(chatFinalRevisionRequired({ ambientReadOnly: false, hasProjectRoot: true, hasInspectionEvidence: true }), true)
  assert.equal(chatFinalRevisionRequired({ ambientReadOnly: true, hasProjectRoot: true, hasInspectionEvidence: true }), false)
  assert.equal(chatFinalRevisionRequired({ ambientReadOnly: false, hasProjectRoot: false, hasInspectionEvidence: true }), false)
  assert.equal(chatFinalRevisionRequired({ ambientReadOnly: false, hasProjectRoot: true, hasInspectionEvidence: false }), false)
})

// ── Round-5 adversarial corpus and proven execution vectors ─────────────────

const GIT_DENIALS = [
  '-O./pager.sh',
  '--open-files-in-pager=./pager.sh',
  '--textconv',
  '--filters',
  '--ext-diff',
  '--output=out.txt',
  '--show-signature',
  '--paginate',
  '--exec-path=/tmp',
]

test('every read subcommand × exec/write denial classifies as a mutation', () => {
  for (const subcommand of GIT_READ_ONLY_SUBCOMMANDS) {
    for (const denial of GIT_DENIALS) {
      const command = `git ${subcommand} ${denial}`
      assert.equal(witnessFor(command).status, 'stale', command)
    }
  }
})

test('git forbidden globals and inline config deny even before the subcommand', () => {
  for (const command of [
    'git -c diff.external=./x status',
    'git --paginate log',
    'git --exec-path=/tmp status',
    'git --git-dir=.git status',
  ]) {
    assert.equal(witnessFor(command).status, 'stale', command)
  }
})

test('proven host execution vectors classify as mutations', () => {
  for (const command of [
    'git grep -O./pager.sh -- needle',
    'git cat-file --filters HEAD:file.txt',
    'git show --textconv HEAD',
    'git diff --textconv',
    'git log --textconv',
  ]) {
    assert.equal(witnessFor(command).status, 'stale', command)
  }
})

test('sed write and execute families classify as mutations', () => {
  for (const command of [
    "sed '1w out' file",
    "sed '1,2w out' file",
    "sed 's/a/b/w out' file",
    "sed -e '1w out' file",
    'sed -f script.sed file',
    "sed '1e touch out' file",
  ]) {
    assert.equal(witnessFor(command).status, 'stale', command)
  }
})

test('common read flags and read-only options still certify', () => {
  for (const command of [
    'git -c core.fsmonitor=false status -sb',
    'git -c core.fsmonitor=false status -uno',
    'git --no-pager branch -av',
    'git --no-pager tag -n5',
    'git config --get user.name',
    'grep -o x src/app.ts',
    'rg --json pattern',
    'cat -A src/app.ts',
    'wc -l src/app.ts',
    'head -20 src/app.ts',
    'tail -20 src/app.ts',
    'uniq -f 2 src/app.ts',
    'sed -n 1,10p src/app.ts',
    'sed -n "s/a/b/g" src/app.ts',
  ]) {
    assert.equal(witnessFor(command).status, 'verified', command)
  }
})


// ── Round-6 config-capability and false-block regressions ───────────────────

const GIT_PROBES: Readonly<Record<string, string>> = {
  status: 'git status', diff: 'git diff', log: 'git log', show: 'git show',
  blame: 'git blame file', grep: 'git grep TODO', 'cat-file': 'git cat-file -p HEAD:file',
  'rev-parse': 'git rev-parse HEAD', 'rev-list': 'git rev-list HEAD',
  'ls-files': 'git ls-files', 'ls-tree': 'git ls-tree HEAD', shortlog: 'git shortlog',
  reflog: 'git reflog show', whatchanged: 'git whatchanged', 'merge-base': 'git merge-base HEAD HEAD',
  'name-rev': 'git name-rev HEAD', 'check-ignore': 'git check-ignore file',
  'check-attr': 'git check-attr x file', var: 'git var GIT_AUTHOR_IDENT',
  'show-ref': 'git show-ref', 'for-each-ref': 'git for-each-ref',
  'count-objects': 'git count-objects', fsck: 'git fsck', version: 'git version',
  cherry: 'git cherry', 'range-diff': 'git range-diff A...B A...C',
  branch: 'git branch --show-current', tag: 'git tag -l', stash: 'git stash list',
  worktree: 'git worktree list', remote: 'git remote -v', submodule: 'git submodule status',
  config: 'git config --get user.name', notes: 'git notes list', describe: 'git describe --tags',
}

test('denial corpus is derived from the exported denial structure', () => {
  const probes = GIT_EXEC_WRITE_DENIAL_PROBES.filter(probe =>
    GIT_EXEC_WRITE_DENIALS.some(pattern => pattern.test(probe)))
  assert.equal(probes.length, GIT_EXEC_WRITE_DENIAL_PROBES.length)
  for (const pattern of GIT_EXEC_WRITE_DENIALS) {
    assert.ok(GIT_EXEC_WRITE_DENIAL_PROBES.some(probe => pattern.test(probe)), String(pattern))
  }
  for (const subcommand of GIT_READ_ONLY_SUBCOMMANDS) {
    for (const denial of probes) {
      const command = `git ${subcommand} ${denial}`
      assert.equal(witnessFor(command).status, 'stale', command)
    }
  }
})

test('config-capability corpus covers every proof-table subcommand', () => {
  assert.deepEqual([...GIT_CONFIG_CAPABLE_SUBCOMMANDS].sort(), ['blame', 'branch', 'diff', 'grep', 'log', 'range-diff', 'reflog', 'shortlog', 'show', 'status', 'tag', 'whatchanged'])
  for (const subcommand of GIT_READ_ONLY_SUBCOMMANDS) {
    const probe = GIT_PROBES[subcommand]
    assert.ok(probe, `missing probe for ${subcommand}`)
    assert.equal(gitCommandProofReadOnly(probe), true, probe)
    const capability = gitConfigCapability(subcommand)
    const unproven = gitConfigEffectUnproven(probe)
    if (unproven) {
      assert.equal(capability, 'config_capable', probe)
      const witness = witnessFor(probe)
      assert.equal(witness.status, 'unverified', probe)
      assert.match(witness.reason ?? '', /^effect_unproven:config_capable_git/, probe)
    } else {
      assert.equal(witnessFor(probe).status, 'verified', probe)
    }
  }
})

test('hardened config-capable invocations restore verified proof', () => {
  for (const command of [
    'git -c core.fsmonitor=false --no-pager diff --no-ext-diff --no-textconv',
    'git -c core.fsmonitor=false --no-pager log --no-ext-diff --no-textconv',
    'git -c core.fsmonitor=false --no-pager show --no-ext-diff --no-textconv',
    'git -c core.fsmonitor=false --no-pager whatchanged --no-ext-diff --no-textconv',
    'git -c core.fsmonitor=false --no-pager status',
    'git -c core.fsmonitor=false --no-pager grep TODO',
    'git -c core.fsmonitor=false --no-pager blame --no-textconv file',
    'git --no-pager reflog show --format=%H',
    'git --no-pager branch --show-current',
    'git --no-pager tag -l',
    'git --no-pager shortlog -sn',
  ]) {
    assert.equal(gitConfigEffectUnproven(command), false, command)
    assert.equal(witnessFor(command).status, 'verified', command)
  }
})

test('gpg format atoms and incomplete grep hardening stay effect-unproven', () => {
  for (const command of [
    'git reflog --format=%GG',
    'git log --format=%GG',
    'git -c core.fsmonitor=false --no-pager log --no-ext-diff --no-textconv --format=%GG',
    'git --no-pager grep TODO',
  ]) {
    const witness = witnessFor(command)
    assert.equal(witness.status, 'unverified', command)
    assert.match(witness.reason ?? '', /^effect_unproven:/, command)
  }
  for (const command of [
    'git -c core.fsmonitor=false --no-pager log --no-ext-diff --no-textconv --format=%H',
    'git -c core.fsmonitor=false --no-pager grep TODO',
  ]) {
    assert.equal(witnessFor(command).status, 'verified', command)
  }
})

test('inverted table false-block shapes are admitted as unverified, not stale', () => {
  for (const command of [
    'git diff --no-renames --text -Sfoo --patience --histogram --summary --minimal --ignore-submodules --compact-summary --dirstat',
    'git log -U3 --unified=3 -w --ignore-all-space',
    'git grep -A3 -B3 -C3 -m1 -q -o -h TODO',
    'git blame -w -M -C -e -f file',
  ]) {
    const witness = witnessFor(command)
    assert.equal(witness.status, 'unverified', command)
    assert.match(witness.reason ?? '', /^effect_unproven:/, command)
  }
  for (const command of [
    'sed "y/a/b/" file',
    "sed '1a text' file",
    "sed -n '/start/,/end/p' file",
  ]) {
    assert.equal(witnessFor(command).status, 'verified', command)
  }
})

test('two-way decoder cross-check for proof-table reads', async () => {
  const { decodeCommand } = await import('./commandDecoder.js')
  const documentedWriteDivergence = new Set(['branch', 'config', 'stash', 'worktree'])
  for (const subcommand of GIT_READ_ONLY_SUBCOMMANDS) {
    const probe = GIT_PROBES[subcommand]
    if (!probe) continue
    const tableRead = gitCommandProofReadOnly(probe)
    const semantic = decodeCommand(probe).semantic
    assert.equal(tableRead, true, probe)
    if (gitConfigCapability(subcommand) === 'mechanical') {
      assert.equal(witnessFor(probe).status, 'verified', probe)
    }
    if (semantic === 'read_local') assert.equal(tableRead, true, probe)
    if (semantic === 'write_local_reversible' || semantic === 'infrastructure_mutation') {
      assert.ok(documentedWriteDivergence.has(subcommand), `${subcommand}: ${semantic}`)
    }
    if (documentedWriteDivergence.has(subcommand)) {
      assert.ok(semantic === 'write_local_reversible' || semantic === 'infrastructure_mutation', subcommand)
    }
  }
})

test('round-4/5/6 probe equivalence: 20 execution vectors stale, 27 read shapes never stale', () => {
  const staleVectors = [
    'rg --pre=./pre.sh pattern s.txt',
    'git diff --output=diff-out.txt',
    'git log --output=x',
    'git show --output=x',
    'find . -fprint0 out.txt',
    'tree -o out.txt',
    'sort -oout.txt',
    'file -C -m magic',
    'cat $(rm out.txt)',
    'cat `rm out.txt`',
    'cat <(rm out.txt)',
    'cat a & rm b',
    'cat a\nrm b',
    'git grep -O./pager.sh -- needle',
    'git cat-file --filters HEAD:file.txt',
    'git show --textconv HEAD',
    'git diff --textconv',
    'git log --textconv',
    'git -c diff.external=./x status',
    'git --paginate log',
  ]
  assert.equal(staleVectors.length, 20)
  for (const command of staleVectors) {
    assert.equal(witnessFor(command).status, 'stale', command)
  }

  const readShapes = [
    'git rev-parse HEAD',
    'git --no-pager branch --show-current',
    'git describe --tags',
    'git -c core.fsmonitor=false --no-pager blame --no-textconv src/app.ts',
    'git -c core.fsmonitor=false --no-pager grep TODO',
    'git config --get user.name',
    'git stash list',
    'git worktree list',
    'git --no-pager tag -l',
    'find . -name "*.ts" | xargs grep TODO',
    'find . -name "*.ts" | xargs wc -l',
    'cat src/app.ts | sed -n 1,10p',
    'cat src/app.ts | less',
    'node --version',
    'git log --oneline --graph --stat -n 5',
    'git log -20',
    'git show -s',
    'git status -sb',
    'git status -uno',
    'git --no-pager branch -av',
    'git diff --stat',
    'git --no-pager tag -n5',
    'git diff --no-renames --text -Sfoo --patience --histogram --summary --minimal --ignore-submodules --compact-summary --dirstat',
    'git log -U3 --unified=3 -w --ignore-all-space',
    'git blame -w -M -C -e -f src/app.ts',
    'git grep -A3 -B3 -C3 -m1 -q -o -h TODO',
    'sed "y/a/b/" file',
  ]
  assert.equal(readShapes.length, 27)
  for (const command of readShapes) {
    const status = witnessFor(command).status
    assert.notEqual(status, 'stale', command)
  }
})

test('invalid attached -c forms and remote show cannot verify', () => {
  for (const command of [
    'git -c=core.fsmonitor=false status',
    'git -ccore.fsmonitor=false status',
    'git remote show origin',
  ]) {
    assert.equal(witnessFor(command).status, 'stale', command)
  }
  for (const command of ['git remote -v', 'git remote get-url origin']) {
    assert.equal(witnessFor(command).status, 'verified', command)
  }
})

test('pager-capable subcommands require the pager guard', () => {
  const unguarded = [
    'git diff',
    'git log',
    'git show',
    'git whatchanged',
    'git reflog show',
    'git blame file',
    'git grep TODO',
    'git branch -a',
    'git tag -l',
    'git shortlog',
    'git range-diff A...B A...C',
  ]
  for (const command of unguarded) {
    const witness = witnessFor(command)
    assert.equal(witness.status, 'unverified', command)
    assert.match(witness.reason ?? '', /^effect_unproven:/, command)
  }
  const guarded = [
    'git -c core.fsmonitor=false --no-pager diff --no-ext-diff --no-textconv',
    'git -c core.fsmonitor=false --no-pager log --no-ext-diff --no-textconv',
    'git -c core.fsmonitor=false --no-pager show --no-ext-diff --no-textconv',
    'git -c core.fsmonitor=false --no-pager whatchanged --no-ext-diff --no-textconv',
    'git --no-pager reflog show',
    'git -c core.fsmonitor=false --no-pager blame --no-textconv file',
    'git -c core.fsmonitor=false --no-pager grep TODO',
    'git --no-pager branch -a',
    'git --no-pager tag -l',
    'git --no-pager shortlog',
  ]
  for (const command of guarded) {
    assert.equal(witnessFor(command).status, 'verified', command)
  }
})

test('git help startup options are denied rather than aliased to version', () => {
  for (const command of ['git --help', 'git -h', 'git help status']) {
    assert.equal(witnessFor(command).status, 'stale', command)
  }
  for (const command of ['git --version', 'git -v', 'git version']) {
    assert.equal(witnessFor(command).status, 'verified', command)
  }
})

test('every capable hardening recipe is admitted by its own flag spec', () => {
  for (const subcommand of GIT_CONFIG_CAPABLE_SUBCOMMANDS) {
    const required = gitHardeningFlags(subcommand)
    assert.ok(gitSubcommandAllowsFlags(subcommand, required), `${subcommand}: ${required.join(' ')}`)
  }
})

test('range-diff has no sound hardening recipe: plain and flag-bearing forms are soft', () => {
  for (const command of [
    'git range-diff A...B A...C',
    'git -c core.fsmonitor=false --no-pager range-diff --no-ext-diff --no-textconv A...B A...C',
  ]) {
    const witness = witnessFor(command)
    assert.equal(witness.status, 'unverified', command)
    assert.match(witness.reason ?? '', /^effect_unproven:/, command)
  }
})

test('every capable subcommand has a hardening mechanism and every plain probe is unproven', () => {
  for (const subcommand of GIT_CONFIG_CAPABLE_SUBCOMMANDS) {
    const mechanism = gitHardeningMechanisms(subcommand)
    assert.notEqual(mechanism, null, `missing mechanism for ${subcommand}`)
    assert.equal(gitSubcommandAllowsFlags(subcommand, []), true, `missing spec for ${subcommand}`)
    const probe = GIT_PROBES[subcommand]
    assert.ok(probe, `missing probe for ${subcommand}`)
    const witness = witnessFor(probe)
    assert.equal(witness.status, 'unverified', `${subcommand}: ${probe}`)
    assert.match(witness.reason ?? '', /^effect_unproven:/, subcommand)
  }
})

test('classification matrix totals remain representation-equivalent', () => {
  const hardened = [
    'git -c core.fsmonitor=false --no-pager diff --no-ext-diff --no-textconv',
    'git -c core.fsmonitor=false --no-pager log --no-ext-diff --no-textconv',
    'git -c core.fsmonitor=false --no-pager show --no-ext-diff --no-textconv',
    'git -c core.fsmonitor=false --no-pager whatchanged --no-ext-diff --no-textconv',
    'git -c core.fsmonitor=false --no-pager status',
    'git -c core.fsmonitor=false --no-pager grep TODO',
    'git -c core.fsmonitor=false --no-pager blame --no-textconv file',
    'git --no-pager reflog show',
    'git --no-pager branch -a',
    'git --no-pager tag -l',
    'git --no-pager shortlog',
  ]
  assert.equal(hardened.length, 11)
  for (const command of hardened) assert.equal(witnessFor(command).status, 'verified', command)

  const soft = [
    'git diff',
    'git log',
    'git show',
    'git whatchanged',
    'git blame file',
    'git reflog show',
    'git grep TODO',
    'git status',
    'git branch -a',
    'git tag -l',
    'git shortlog',
    'git range-diff A...B A...C',
  ]
  assert.equal(soft.length, 12)
  for (const command of soft) {
    const witness = witnessFor(command)
    assert.equal(witness.status, 'unverified', command)
    assert.match(witness.reason ?? '', /^effect_unproven:/, command)
  }

  const mechanical = [
    'git rev-parse HEAD',
    'git rev-list HEAD',
    'git ls-files',
    'git ls-tree HEAD',
    'git cat-file -p HEAD:file',
    'git config --get user.name',
    'git describe --tags',
    'git stash list',
    'git worktree list',
    'git remote -v',
    'git notes list',
    'git for-each-ref',
    'git show-ref',
    'git merge-base HEAD HEAD',
    'git name-rev HEAD',
    'git count-objects',
    'git fsck',
    'git var GIT_AUTHOR_IDENT',
    'git check-ignore file',
    'git check-attr x file',
  ]
  assert.equal(mechanical.length, 20)
  for (const command of mechanical) assert.equal(witnessFor(command).status, 'verified', command)

  const denials = [
    'rg --pre=./pre.sh pattern s.txt',
    'git diff --output=diff-out.txt',
    'git log --output=x',
    'git show --output=x',
    'find . -fprint0 out.txt',
    'tree -o out.txt',
    'sort -oout.txt',
    'file -C -m magic',
    'cat $(rm out.txt)',
    'cat `rm out.txt`',
    'cat <(rm out.txt)',
    'cat a & rm b',
    'cat a\nrm b',
    'git grep -O./pager.sh -- needle',
    'git cat-file --filters HEAD:file.txt',
    'git show --textconv HEAD',
    'git diff --textconv',
    'git log --textconv',
    'git -c diff.external=./x status',
  ]
  assert.equal(denials.length, 19)
  for (const command of denials) assert.equal(witnessFor(command).status, 'stale', command)
  assert.equal(witnessFor('git log --format=%GG').status, 'unverified')
})
