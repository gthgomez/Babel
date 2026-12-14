import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { evaluateFinalRevisionWitness } from './finalRevision.js'
import { runDeepCheck } from '../testinfra/deep-verifier.js'
import { decidePipelineFinalCompletion } from '../pipeline/finalCompletion.js'

function gitEnv(root: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.test',
  }
}

/** Cross-platform marker command: node executable + script, runnable by git's shell plumbing. */
function markerCommand(root: string, name: string, marker: string, body = ''): string {
  const script = join(root, name)
  writeFileSync(script, `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(marker)}, '');
${body}
`)
  const quote = (value: string): string => `"${value.replaceAll('\\', '/').replaceAll('"', '\\"')}"`
  return `${quote(process.execPath)} ${quote(script)}`
}

function repo(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'babel-final-revision-exec-'))
  const env = gitEnv(root)
  execFileSync('git', ['init', '-q'], { cwd: root, env, windowsHide: true })
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: root, env, windowsHide: true })
  execFileSync('git', ['config', 'user.email', 'fixture@example.test'], { cwd: root, env, windowsHide: true })
  writeFileSync(join(root, 'file.txt'), 'needle\n')
  writeFileSync(join(root, 'file.bin'), 'binary-needle\n')
  writeFileSync(join(root, '.gitattributes'), '*.bin diff=custom\n')
  execFileSync('git', ['add', '.'], { cwd: root, env, windowsHide: true })
  execFileSync('git', ['commit', '-qm', 'fixture'], { cwd: root, env, windowsHide: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test check.test.cjs' } }))
  writeFileSync(join(root, 'check.test.cjs'), "require('node:test')('control', () => {})")
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

const GREEN = { tool: 'test_run' as const, target: 'npm test', exit_code: 0 }

test('git grep pager executes on the host and the witness is stale', () => {
  const { root, cleanup } = repo()
  try {
    const marker = join(root, 'PAGER_RAN')
    const pager = markerCommand(root, 'pager.cjs', marker)
    const pagerArg = `--open-files-in-pager=${pager}`
    execFileSync('git', ['grep', pagerArg, 'needle', '--', '.'], {
      cwd: root, env: gitEnv(root), stdio: 'ignore', windowsHide: true,
    })
    assert.equal(existsSync(marker), true, 'the pager must actually execute')
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: `git grep ${pagerArg} needle -- .`, exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(witness.status, 'stale')
  } finally {
    cleanup()
  }
})

test('git show --textconv executes the configured filter and the witness is stale', () => {
  const { root, cleanup } = repo()
  try {
    const marker = join(root, 'TEXTCONV_RAN')
    const converter = markerCommand(root, 'textconv.cjs', marker, "process.stdout.write(fs.readFileSync(0));")
    const env = gitEnv(root)
    execFileSync('git', ['config', 'diff.custom.textconv', converter], { cwd: root, env, windowsHide: true })
    execFileSync('git', ['show', '--textconv', 'HEAD:file.bin'], { cwd: root, env, stdio: 'ignore', windowsHide: true })
    assert.equal(existsSync(marker), true, 'the textconv filter must actually execute')
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: 'git show --textconv HEAD', exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(witness.status, 'stale')
  } finally {
    cleanup()
  }
})

test('git cat-file --filters executes the configured filter and the witness is stale', () => {
  const { root, cleanup } = repo()
  try {
    const marker = join(root, 'FILTER_RAN')
    const filter = markerCommand(root, 'filter.cjs', marker, "process.stdout.write(fs.readFileSync(0));")
    writeFileSync(join(root, '.gitattributes'), '*.txt filter=up\n')
    const env = gitEnv(root)
    execFileSync('git', ['config', 'filter.up.smudge', filter], { cwd: root, env, windowsHide: true })
    execFileSync('git', ['config', 'filter.up.clean', filter], { cwd: root, env, windowsHide: true })
    execFileSync('git', ['add', '.gitattributes'], { cwd: root, env, windowsHide: true })
    execFileSync('git', ['commit', '-qm', 'attributes'], { cwd: root, env, windowsHide: true })
    execFileSync('git', ['cat-file', '--filters', 'HEAD:file.txt'], { cwd: root, env, stdio: 'ignore', windowsHide: true })
    assert.equal(existsSync(marker), true, 'the filter must actually execute')
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: 'git cat-file --filters HEAD:file.txt', exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(witness.status, 'stale')
  } finally {
    cleanup()
  }
})


test('repo-configured diff.external escapes argv and downgrades to effect-unproven', async () => {
  const { root, cleanup } = repo()
  try {
    writeFileSync(join(root, 'file.txt'), 'changed\n')
    const marker = join(root, 'DIFF_EXTERNAL_RAN')
    const external = markerCommand(root, 'external-diff.cjs', marker, 'process.exit(0);')
    const env = gitEnv(root)
    execFileSync('git', ['config', 'diff.external', external], { cwd: root, env, windowsHide: true })
    execFileSync('git', ['diff'], { cwd: root, env, stdio: 'ignore', windowsHide: true })
    assert.equal(existsSync(marker), true, 'configured diff.external must execute')
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [
        { tool: 'shell_exec', target: `git config diff.external ${external}`, exit_code: 0 },
        GREEN,
        { tool: 'shell_exec', target: 'git diff', exit_code: 0 },
      ],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(witness.status, 'unverified')
    assert.equal(witness.reason, 'effect_unproven:config_capable_git')
    const final = decidePipelineFinalCompletion({
      mode: 'deep', status: 'COMPLETE', projectRoot: root, requiredVerifierCommands: ['npm test'],
      toolCallLog: [
        { step: 1, tool: 'shell_exec', target: `git config diff.external ${external}`, exit_code: 0, stdout: '', stderr: '', verified: true },
        await runDeepCheck(root, 'npm test', 2),
        { step: 3, tool: 'shell_exec', target: 'git diff', exit_code: 0, stdout: '', stderr: '', verified: true },
      ],
    })
    assert.equal(final.status, 'COMPLETE')
    assert.equal(final.decision?.finalOutcome, 'UNVERIFIED_PATCH')
    assert.match(final.condition ?? '', /effect-unproven/)
  } finally {
    cleanup()
  }
})

test('hardened diff invocation disables diff.external and stays verified', async () => {
  const { root, cleanup } = repo()
  try {
    writeFileSync(join(root, 'file.txt'), 'changed\n')
    const marker = join(root, 'DIFF_EXTERNAL_RAN')
    const external = markerCommand(root, 'external-diff.cjs', marker, 'process.exit(0);')
    const env = gitEnv(root)
    execFileSync('git', ['config', 'diff.external', external], { cwd: root, env, windowsHide: true })
    execFileSync('git', ['-c', 'core.fsmonitor=false', '--no-pager', 'diff', '--no-ext-diff', '--no-textconv'], {
      cwd: root, env, stdio: 'ignore', windowsHide: true,
    })
    assert.equal(existsSync(marker), false, '--no-ext-diff must forbid the configured driver')
    const witness = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: 'git -c core.fsmonitor=false --no-pager diff --no-ext-diff --no-textconv', exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(witness.status, 'verified')
    const input: Parameters<typeof decidePipelineFinalCompletion>[0] = {
      mode: 'deep', status: 'COMPLETE', projectRoot: root, requiredVerifierCommands: ['npm test'],
      toolCallLog: [
        await runDeepCheck(root, 'npm test'),
        { step: 2, tool: 'shell_exec', target: 'git -c core.fsmonitor=false --no-pager diff --no-ext-diff --no-textconv', exit_code: 0, stdout: '', stderr: '', verified: true },
      ],
    }
    // The read preserves command evidence. It cannot supply a missing objective
    // or prove an implementation requirement that the command did not cover.
    const final = decidePipelineFinalCompletion({ ...input, task: 'Run npm test.' })
    assert.equal(final.status, 'COMPLETE')
    assert.equal(final.finalRevision.status, 'verified')
    assert.equal(final.decision?.finalOutcome, 'VERIFIED_COMPLETE')
    for (const request of [input, { ...input, task: 'Fix incorrect totals and run npm test.' }]) {
      const limited = decidePipelineFinalCompletion(request)
      assert.equal(limited.finalRevision.status, 'verified')
      assert.equal(limited.decision?.finalOutcome, 'UNVERIFIED_PATCH')
      assert.equal(limited.decision?.delivery?.behavior_verified, false)
    }
  } finally {
    cleanup()
  }
})

test('repo-configured fsmonitor executes on git status; hardening disables it', () => {
  const { root, cleanup } = repo()
  try {
    const marker = join(root, 'FSMONITOR_RAN')
    const hook = markerCommand(root, 'fsmonitor.cjs', marker, "process.stdout.write('{}');")
    const env = gitEnv(root)
    execFileSync('git', ['config', 'core.fsmonitor', hook], { cwd: root, env, windowsHide: true })
    execFileSync('git', ['status'], { cwd: root, env, stdio: 'ignore', windowsHide: true })
    assert.equal(existsSync(marker), true, 'configured fsmonitor must execute')
    const plain = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: 'git status', exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(plain.status, 'unverified')
    assert.equal(plain.reason, 'effect_unproven:config_capable_git')
    rmSync(marker, { force: true })
    execFileSync('git', ['-c', 'core.fsmonitor=false', 'status'], { cwd: root, env, stdio: 'ignore', windowsHide: true })
    assert.equal(existsSync(marker), false, '-c core.fsmonitor=false must disable the hook')
    const hardened = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: 'git -c core.fsmonitor=false status', exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(hardened.status, 'verified')
  } finally {
    cleanup()
  }
})

test('plain blame runs textconv; hardened blame does not, and verifies', () => {
  const { root, cleanup } = repo()
  try {
    const marker = join(root, 'BLAME_TEXTCONV_RAN')
    const converter = markerCommand(root, 'blame-textconv.cjs', marker, "process.stdout.write(fs.readFileSync(0));")
    const env = gitEnv(root)
    execFileSync('git', ['config', 'diff.custom.textconv', converter], { cwd: root, env, windowsHide: true })
    execFileSync('git', ['blame', 'file.bin'], { cwd: root, env, stdio: 'ignore', windowsHide: true })
    assert.equal(existsSync(marker), true, 'plain blame must apply textconv')
    const plain = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: 'git blame file.bin', exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(plain.status, 'unverified')
    assert.equal(plain.reason, 'effect_unproven:config_capable_git')
    rmSync(marker, { force: true })
    execFileSync('git', ['-c', 'core.fsmonitor=false', '--no-pager', 'blame', '--no-textconv', 'file.bin'], {
      cwd: root, env, stdio: 'ignore', windowsHide: true,
    })
    assert.equal(existsSync(marker), false, '--no-textconv must disable the driver')
    const hardened = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: 'git -c core.fsmonitor=false --no-pager blame --no-textconv file.bin', exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(hardened.status, 'verified')
  } finally {
    cleanup()
  }
})

test('plain grep runs fsmonitor; the full hardening recipe does not', () => {
  const { root, cleanup } = repo()
  try {
    const marker = join(root, 'GREP_FSMONITOR_RAN')
    const hook = markerCommand(root, 'grep-fsmonitor.cjs', marker, "process.stdout.write('{}');")
    const env = gitEnv(root)
    execFileSync('git', ['config', 'core.fsmonitor', hook], { cwd: root, env, windowsHide: true })
    execFileSync('git', ['--no-pager', 'grep', 'needle'], { cwd: root, env, stdio: 'ignore', windowsHide: true })
    assert.equal(existsSync(marker), true, 'grep must consult fsmonitor')
    const partial = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: 'git --no-pager grep needle', exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(partial.status, 'unverified')
    rmSync(marker, { force: true })
    execFileSync('git', ['-c', 'core.fsmonitor=false', '--no-pager', 'grep', 'needle'], {
      cwd: root, env, stdio: 'ignore', windowsHide: true,
    })
    assert.equal(existsSync(marker), false, '-c core.fsmonitor=false must disable the hook')
    const hardened = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: 'git -c core.fsmonitor=false --no-pager grep needle', exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(hardened.status, 'verified')
  } finally {
    cleanup()
  }
})

test('remote show executes core.sshCommand and is denied by the proof table', () => {
  const { root, cleanup } = repo()
  try {
    const marker = join(root, 'SSH_COMMAND_RAN')
    const ssh = markerCommand(root, 'ssh-command.cjs', marker, 'process.exit(1);')
    const env = gitEnv(root)
    execFileSync('git', ['remote', 'add', 'origin', 'ssh://example.invalid/repo'], { cwd: root, env, windowsHide: true })
    execFileSync('git', ['config', 'core.sshCommand', ssh], { cwd: root, env, windowsHide: true })
    try {
      execFileSync('git', ['remote', 'show', 'origin'], { cwd: root, env, stdio: 'ignore', windowsHide: true })
    } catch {
      /* the bogus remote fails after the ssh command runs */
    }
    assert.equal(existsSync(marker), true, 'remote show must execute core.sshCommand')
    assert.equal(evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: 'git remote show origin', exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    }).status, 'stale')
    assert.equal(evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: 'git remote -v', exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    }).status, 'verified')
  } finally {
    cleanup()
  }
})

function addFakeSignedCommit(root: string): void {
  const env = gitEnv(root)
  const parent = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, env, encoding: 'utf8' }).trim()
  const tree = execFileSync('git', ['write-tree'], { cwd: root, env, encoding: 'utf8' }).trim()
  const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: root, env, encoding: 'utf8' }).trim()
  const body = `tree ${tree}\nparent ${parent}\nauthor Fixture <fixture@example.test> 1700000000 +0000\ncommitter Fixture <fixture@example.test> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n fake\n -----END PGP SIGNATURE-----\n\nsigned\n`
  const commit = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin', '--literally'], {
    cwd: root, env, input: body, encoding: 'utf8',
  }).trim()
  execFileSync('git', ['update-ref', `refs/heads/${branch}`, commit], { cwd: root, env, windowsHide: true })
}

test('%G format atoms execute gpg even with hardened diff flags', () => {
  const { root, cleanup } = repo()
  try {
    addFakeSignedCommit(root)
    const marker = join(root, 'GPG_RAN')
    const gpg = join(root, 'gpg.sh')
    writeFileSync(gpg, `#!/bin/sh\n: > "${marker}"\ncat >/dev/null\n`)
    chmodSync(gpg, 0o755)
    const env = gitEnv(root)
    execFileSync('git', ['config', 'gpg.program', gpg], { cwd: root, env, windowsHide: true })
    execFileSync('git', ['-c', 'core.fsmonitor=false', 'log', '--no-ext-diff', '--no-textconv', '--format=%GG'], {
      cwd: root, env, stdio: 'ignore', windowsHide: true,
    })
    assert.equal(existsSync(marker), true, '%GG must invoke gpg despite hardening')
    for (const command of [
      'git -c core.fsmonitor=false --no-pager log --no-ext-diff --no-textconv --format=%GG',
      'git reflog --format=%GG',
    ]) {
      const witness = evaluateFinalRevisionWitness({
        projectRoot: root,
        toolCallLog: [GREEN, { tool: 'shell_exec', target: command, exit_code: 0 }],
        requiredVerifierCommands: ['npm test'],
      })
      assert.equal(witness.status, 'unverified', command)
      assert.match(witness.reason ?? '', /^effect_unproven:/, command)
    }
    rmSync(marker, { force: true })
    execFileSync('git', ['-c', 'core.fsmonitor=false', 'log', '--no-ext-diff', '--no-textconv', '--format=%H'], {
      cwd: root, env, stdio: 'ignore', windowsHide: true,
    })
    assert.equal(existsSync(marker), false)
    const plain = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: 'git -c core.fsmonitor=false --no-pager log --no-ext-diff --no-textconv --format=%H', exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(plain.status, 'verified')
  } finally {
    cleanup()
  }
})

test('git blame --contents really prints arbitrary file contents and is denied', () => {
  const { root, cleanup } = repo()
  try {
    const secret = join(root, 'outside-secret.txt')
    writeFileSync(secret, 'SYNTHETIC_SECRET_FROM_CONTENTS\n')
    const output = execFileSync('git', ['blame', `--contents=${secret}`, 'file.txt'], {
      cwd: root, env: gitEnv(root), encoding: 'utf8', windowsHide: true,
    })
    assert.match(output, /SYNTHETIC_SECRET_FROM_CONTENTS/)
    assert.equal(evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: `git blame --contents=${secret} file.txt`, exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    }).status, 'stale')
  } finally {
    cleanup()
  }
})

test('range-diff textconv marker executes even with --no-textconv; no sound recipe', () => {
  const { root, cleanup } = repo()
  try {
    const env = gitEnv(root)
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, env, encoding: 'utf8' }).trim()
    execFileSync('git', ['checkout', '-q', '-B', 'old', base], { cwd: root, env, windowsHide: true })
    writeFileSync(join(root, 'file.bin'), 'old\n')
    execFileSync('git', ['commit', '-qam', 'old'], { cwd: root, env, windowsHide: true })
    execFileSync('git', ['checkout', '-q', '-B', 'new', base], { cwd: root, env, windowsHide: true })
    writeFileSync(join(root, 'file.bin'), 'new\n')
    execFileSync('git', ['commit', '-qam', 'new'], { cwd: root, env, windowsHide: true })
    const marker = join(root, 'RANGE_DIFF_TEXTCONV_RAN')
    const converter = markerCommand(root, 'range-textconv.cjs', marker, "process.stdout.write(fs.readFileSync(0));")
    execFileSync('git', ['config', 'diff.custom.textconv', converter], { cwd: root, env, windowsHide: true })
    execFileSync('git', ['range-diff', `${base}..old`, `${base}..new`], { cwd: root, env, stdio: 'ignore', windowsHide: true })
    assert.equal(existsSync(marker), true, 'plain range-diff must apply textconv')
    const plainCommand = `git range-diff ${base}..old ${base}..new`
    const plain = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: plainCommand, exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(plain.status, 'unverified')
    assert.equal(plain.reason, 'effect_unproven:config_capable_git')
    rmSync(marker, { force: true })
    const hardenedCommand = `git -c core.fsmonitor=false --no-pager range-diff --no-ext-diff --no-textconv ${base}..old ${base}..new`
    execFileSync('git', ['-c', 'core.fsmonitor=false', '--no-pager', 'range-diff', '--no-ext-diff', '--no-textconv', `${base}..old`, `${base}..new`], {
      cwd: root, env, stdio: 'ignore', windowsHide: true,
    })
    assert.equal(existsSync(marker), true, 'measured: git range-diff still applies textconv despite --no-textconv')
    const hardened = evaluateFinalRevisionWitness({
      projectRoot: root,
      toolCallLog: [GREEN, { tool: 'shell_exec', target: hardenedCommand, exit_code: 0 }],
      requiredVerifierCommands: ['npm test'],
    })
    assert.equal(hardened.status, 'unverified')
    assert.equal(hardened.reason, 'effect_unproven:config_capable_git')
  } finally {
    cleanup()
  }
})
