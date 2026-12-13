// License: Apache-2.0 - see LICENSE
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'

const root = new URL('../../', import.meta.url)
const source = readFileSync(new URL('.github/workflows/typecheck.yml', root), 'utf8')
const { load } = createRequire(new URL('babel-cli/package.json', root))('js-yaml')
const workflow = load(source)
const requiredJobs = ['security', 'consumer-candidate', 'harness']
const gate = workflow.jobs['babel-ci']

test('Babel CI is the sole uniquely named, always evaluated result', () => {
  assert.equal(Object.values(workflow.jobs).filter(job => job.name === 'Babel CI').length, 1)
  assert.equal(gate.name, 'Babel CI')
  assert.equal(gate.if, '${{ always() }}')
  assert.deepEqual(gate.needs, requiredJobs)
  assert.equal(gate['continue-on-error'], undefined)
  assert.deepEqual(workflow.on, { pull_request: null, push: { branches: ['main'] } })
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  assert.doesNotMatch(source, /pull_request_target|\bsecrets\.|\bRequireSupplementalPolicy\b|\bGITHUB_TOKEN\b/)
  for (const id of [...requiredJobs, 'babel-ci']) {
    const job = workflow.jobs[id]
    if (id !== 'babel-ci') assert.equal(job.if, undefined)
    assert.equal(job['continue-on-error'], undefined)
    for (const step of job.steps) {
      const windowsPython = id === 'harness' && step.uses?.startsWith('actions/setup-python@')
      const privateNode = id === 'harness' && step.name === 'Install private Linux test toolchain'
      const linuxPtyEvidence = id === 'harness' && step.name === 'Retain Linux PTY setup evidence'
      const expectedCondition = windowsPython ? "runner.os == 'Windows'"
        : privateNode ? "runner.os == 'Linux'"
        : linuxPtyEvidence ? "${{ always() && runner.os == 'Linux' }}" : undefined
      assert.equal(step.if, expectedCondition)
      assert.equal(step['continue-on-error'], undefined)
    }
  }
})

test('Linux checks use the same pinned Node version with verified, privately staged npm', () => {
  const steps = workflow.jobs.harness.steps
  const setup = steps.find(step => step.uses?.startsWith('actions/setup-node@'))
  const privateNode = steps.find(step => step.name === 'Install private Linux test toolchain')
  assert.ok(steps.indexOf(privateNode) > steps.indexOf(setup))
  assert.ok(steps.indexOf(privateNode) < steps.findIndex(step => step.run === 'npm ci --ignore-scripts'))
  const version = setup.with['node-version']
  assert.ok(privateNode.run.includes('https://nodejs.org/dist/v' + version + '/node-v' + version + '-linux-x64.tar.xz'))
  assert.match(privateNode.run, /umask 077/)
  assert.match(privateNode.run, /[0-9a-f]{64}  node\.tar\.xz' \| sha256sum --check -\s+tar -xJf node\.tar\.xz/)
  assert.ok(privateNode.run.includes('echo "$prefix/bin" >> "$GITHUB_PATH"'))
})

test('both platforms provision the native search tool before exercising discovery', () => {
  const steps = workflow.jobs.harness.steps
  const index = steps.findIndex(step => step.run?.includes('install-ci-ripgrep.ps1'))
  assert.ok(index >= 0 && index < steps.findIndex(step => step.run?.includes('test:harness-runtime')))
  const install = steps[index]
  assert.equal(install.if, undefined)
  assert.equal(install.shell, 'pwsh')
  assert.match(install.run, /LOCALAPPDATA 'Programs'.*\$HOME/)
  const script = readFileSync(new URL('tools/install-ci-ripgrep.ps1', root), 'utf8')
  assert.match(script, /Get-FileHash.*SHA256.*-ne \$expected.*throw/)
  assert.match(script, /Add-Content -LiteralPath \$env:GITHUB_PATH -Value \$directory/)
  assert.match(script, /Add-Content -LiteralPath \$env:GITHUB_ENV -Value "BABEL_CI_RIPGREP=\$binary"/)
})

test('mandatory job commands cover product, artifact and security contracts', () => {
  assert.deepEqual(workflow.jobs.harness.strategy.matrix.os, ['ubuntu-latest', 'windows-latest'])
  assert.equal(workflow.jobs.harness.strategy['fail-fast'], false)
  const commands = id => workflow.jobs[id].steps.map(step => step.run).filter(Boolean).join('\n')
  for (const command of ['check-public-content-policy.ps1', 'run-public-secret-scan.ps1', '-RequireExternalScanner']) {
    assert.ok(commands('security').includes(command), command)
  }
  for (const command of ['npm run typecheck', 'npm run package:release']) {
    assert.ok(commands('consumer-candidate').includes(command), command)
  }
  assert.equal(workflow.jobs.harness.steps.find(step => step.uses?.startsWith('actions/setup-python@')).with['python-version'], '3.12')
  for (const command of ['--test src/sandbox.test.ts', 'npm run test:harness-runtime', 'npm run test:chat-truth',
    '--test src/ui/shell/shellHost.test.ts', 'npm run test:consumer-artifact']) {
    assert.ok(commands('harness').includes(command), command)
  }
})

const expectedEnv = {
  SECURITY_RESULT: 'success',
  CANDIDATE_RESULT: 'success',
  HARNESS_RESULT: 'success',
}
function runGate(overrides) {
  assert.equal(gate.steps.length, 1)
  const step = gate.steps[0]
  assert.equal(step.shell, 'bash')
  assert.deepEqual(step.env, {
    SECURITY_RESULT: '${{ needs.security.result }}',
    CANDIDATE_RESULT: '${{ needs.consumer-candidate.result }}',
    HARNESS_RESULT: '${{ needs.harness.result }}',
  })
  const result = spawnSync('bash', ['-e', '-c', step.run], {
    env: { ...process.env, ...expectedEnv, ...overrides },
    encoding: 'utf8',
  })
  assert.ifError(result.error)
  return result
}

test('aggregate passes when every mandatory job passed', () => {
  const result = runGate({})
  assert.equal(result.status, 0, result.stderr)
})

for (const key of Object.keys(expectedEnv)) {
  for (const value of ['failure', 'cancelled', 'skipped', '']) {
    test(`aggregate rejects ${key}=${JSON.stringify(value)}`, () => {
      const result = runGate({ [key]: value })
      assert.notEqual(result.status, 0)
    })
  }
}
