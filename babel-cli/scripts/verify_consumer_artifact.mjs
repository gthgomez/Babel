// License: Apache-2.0 — see LICENSE
import assert from 'node:assert/strict'
import { verifyArchivePayload, verifyConsumerArchive, verifyConsumerContents, verifyInstalledBuildIdentity, verifyInstalledPayloadFiles } from './consumer_archive.mjs'
import { parseArgs } from 'node:util'
import { consumerEnvironment } from './consumer_environment.mjs'
import { verifyInstalledSetupPty } from './verify_consumer_setup_pty.mjs'
import { verifyInstalledOpenCodeGoRead } from './verify_consumer_opencode_go_read.mjs'
import { verifyInstalledOpenRouterCutoff } from './verify_consumer_openrouter_cutoff.mjs'
import { verifyInstalledAskTerminal, verifyInstalledCodingLoop, verifyInstalledExplanationScope, verifyInstalledResumeCustody } from './verify_consumer_admission.mjs'
import { verifyInstalledGuidedSetupPty } from './verify_consumer_guided_setup_pty.mjs'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  buildInstallPathComparison,
  installPathClass,
  npmInstallProbe,
  runtimeProjectPathClass,
  validateNpmInstallProxy,
  validateAsciiInstallControlPrefix,
} from './consumer_install_path_qualification.mjs'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const output = resolve(packageRoot, '../artifacts/consumer-package')
const isWin = process.platform === 'win32'
const scratch = mkdtempSync(join(tmpdir(), 'babel consumer é-'))
/** Windows-only: separate ASCII scratch so control full path has no Unicode/space ancestor. */
const scratchAsciiControl = isWin ? mkdtempSync(join(tmpdir(), 'babel-consumer-')) : null
const project = join(scratch, 'project 空 space')
/** Primary qualification: npm production install must succeed at this Unicode path on every platform. */
const prefixUnicode = join(scratch, 'install prefix é')
const prefix = prefixUnicode
/** Windows-only diagnostic control; not a substitute for unicode install-path qualification. */
const prefixAsciiControl = isWin && scratchAsciiControl ? join(scratchAsciiControl, 'install-prefix') : null
if (prefixAsciiControl) validateAsciiInstallControlPrefix(prefixAsciiControl)
const user = join(scratch, 'user space')
for (const dir of [output, project, user]) mkdirSync(dir, { recursive: true })
const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
const guard = resolve(packageRoot, 'scripts/block_consumer_network.mjs')
const npmCli = process.env.npm_execpath
assert.ok(npmCli && existsSync(npmCli), 'Run through npm run test:consumer-artifact')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const env = consumerEnvironment(process.env, scratch)
const npmProxy = validateNpmInstallProxy(process.env.BABEL_CONSUMER_NPM_PROXY)
// A proxy may terminate TLS with an operator-installed CA. This trust anchor
// is admitted only alongside the explicit npm proxy and never enters product
// children or the guarded runtime environment.
const npmCaCert = npmProxy ? process.env.BABEL_CONSUMER_NPM_CA_CERT ?? process.env.NODE_EXTRA_CA_CERTS : undefined
writeFileSync(env.npm_config_userconfig, '')
writeFileSync(env.npm_config_globalconfig, '')
const guardedEnv = { ...env, NODE_OPTIONS: `--import=${pathToFileURL(guard).href}` }
const configuredTuiEnv = { ...guardedEnv, BABEL_STATE_DIR: join(scratch, 'configured TUI state'), OPENAI_API_KEY: 'fixture-only' }
const records = []
function writeCommandFailureDiagnostics(diag) {
  try {
    mkdirSync(output, { recursive: true })
    writeFileSync(join(output, 'command-failure-diagnostics.json'), JSON.stringify(diag, null, 2) + '\n')
  } catch {
    process.stderr.write(`${JSON.stringify(diag)}\n`)
  }
}
function command(binary, args, options = {}) {
  const started = Date.now()
  const { timeout: timeoutMs, codes, diagPhase, cwd: optCwd, env: optEnv, ...spawnRest } = options
  const timeout = timeoutMs ?? 120000
  const result = spawnSync(binary, args, {
    cwd: optCwd ?? project,
    env: optEnv ?? env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    ...spawnRest,
  })
  if (result.error || !(codes ?? [0]).includes(result.status)) {
    const diag = {
      schema: 'consumer-artifact/command-failure/v1',
      phase: diagPhase ?? 'command',
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      elapsed_ms: Date.now() - started,
      timeout_ms: timeout,
      cwd: optCwd ?? project,
      install_prefix: options.installPrefix ?? prefix,
      scratch_root: scratch,
      install_path_class: options.installPathClass ?? 'unicode_install_prefix',
      argv: [binary, ...args].slice(0, 16),
      error: result.error ? { message: result.error.message, code: result.error.code, errno: result.error.errno } : null,
      status: result.status,
      signal: result.signal,
      stdout_tail: String(result.stdout ?? '').slice(-8000),
      stderr_tail: String(result.stderr ?? '').slice(-8000),
    }
    writeCommandFailureDiagnostics(diag)
    assert.fail(
      result.error
        ? `Consumer command error: ${result.error.code ?? result.error.message}\n${JSON.stringify(diag, null, 2)}`
        : `Consumer command exit ${result.status}: ${args.join(' ')}\n${JSON.stringify(diag, null, 2)}`,
    )
  }
  return result
}
function npm(args, options = {}) {
  return command(process.execPath, [npmCli, ...args], { timeout: 300000, diagPhase: 'npm', ...options })
}
function npmProbeInput(installPrefix, artifact, phase) {
  return { installPrefix, artifact, npmCli, project, env, scratch, phase, npmProxy, npmCaCert }
}
function writeInstallPathComparison(comparison) {
  try {
    mkdirSync(output, { recursive: true })
    writeFileSync(join(output, 'install-path-comparison.json'), JSON.stringify(comparison, null, 2) + '\n')
  } catch {
    process.stderr.write(`${JSON.stringify(comparison)}\n`)
  }
}
function installArtifact(artifact) {
  const unicodeProbe = npmInstallProbe(npmProbeInput(prefixUnicode, artifact, 'npm_install_unicode_path'))
  let installPathComparison = null
  if (isWin && prefixAsciiControl) {
    const asciiProbe = npmInstallProbe(
      npmProbeInput(prefixAsciiControl, artifact, 'npm_install_ascii_path_control'),
    )
    installPathComparison = buildInstallPathComparison({
      unicodeProbe,
      asciiProbe,
      baselineEvidence: 'fixtures/consumer-artifact/evidence/windows-ci-42843069423-etimedout-baseline.json',
    })
    writeInstallPathComparison(installPathComparison)
  }
  if (!unicodeProbe.success) {
    const diag = {
      schema: 'consumer-artifact/command-failure/v1',
      phase: 'npm_install_unicode_path',
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      install_path_class: 'unicode_install_prefix',
      root_cause: 'unestablished',
      unicode_install_path_required: true,
      unicode_probe: unicodeProbe,
      install_path_comparison: installPathComparison,
    }
    writeCommandFailureDiagnostics(diag)
    assert.fail(`Unicode install-path qualification failed:\n${JSON.stringify(diag, null, 2)}`)
  }
  assert.doesNotMatch(
    `${unicodeProbe.stdout_tail}\n${unicodeProbe.stderr_tail}`,
    /deprecated node-domexception|install-scripts[^\n]*protobufjs/i,
    'Production installation emitted a retired dependency warning',
  )
  for (const name of ['node-domexception', 'protobufjs']) {
    assert.ok(!existsSync(join(prefixUnicode, 'node_modules', name)), `Unexpected production dependency: ${name}`)
  }
  const installPathQualification = unicodeProbe.success ? 'qualified' : 'unqualified'
  const installRecord = {
    check: 'unicode install-path production npm install',
    qualification: installPathQualification,
    install_prefix: prefixUnicode,
    install_path_class: installPathClass(prefixUnicode),
    not_equivalent_to: ['consumer_environment_unicode_config_only', 'ascii_install_prefix_control'],
    comparison_ref: installPathComparison ? 'artifacts/consumer-package/install-path-comparison.json' : null,
  }
  if (installPathComparison?.ascii_control?.success && !unicodeProbe.success) {
    installRecord.interpretation =
      'ASCII control install succeeded; Unicode install-path qualification remains unqualified (not silently equivalent).'
  }
  records.push(installRecord)
}
const installed = join(prefix, 'node_modules', ...pkg.name.split('/'))
const bin = join(installed, pkg.bin['babel-agent'])
const cli = (args, options = {}) => command(process.execPath, [bin, ...args], { env: guardedEnv, ...options })
const json = (args, options = {}) => JSON.parse(cli(args, { codes: [0, 1], ...options }).stdout)
function treeDigest(dir) {
  const entries = []
  function walk(path, base = '') {
    for (const item of readdirSync(path, { withFileTypes: true })) {
      const rel = base + item.name
      if (item.isDirectory()) walk(join(path, item.name), rel + '/')
      else if (item.isFile()) entries.push([rel, sha(readFileSync(join(path, item.name)))])
    }
  }
  walk(dir)
  return sha(JSON.stringify(entries.sort()))
}
function fixtureSnapshot() {
  const entries = []
  function walk(dir, relative, depth) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name)
      const stat = statSync(path)
      const name = relative + item.name
      entries.push({ path: name, directory: item.isDirectory(), bytes: stat.size, modified: stat.mtimeMs })
      if (item.isDirectory() && depth < 3) walk(path, name + '/', depth + 1)
    }
  }
  for (const entry of readdirSync(project)) if (entry.startsWith('mechanics-')) walk(join(project, entry), entry + '/', 0)
  return entries
}
function readonly(dir, value) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, item.name)
    if (item.isDirectory()) readonly(path, value)
    const executable = item.isDirectory() || (statSync(path).mode & 0o111) !== 0
    chmodSync(path, value ? (executable ? 0o555 : 0o444) : (executable ? 0o755 : 0o644))
  }
  chmodSync(dir, value ? 0o555 : 0o755)
}
async function tui(configured = false, warm = false) {
  const tuiEnv = { ...(configured ? configuredTuiEnv : guardedEnv) }
  if (warm) tuiEnv.BABEL_DAEMON_WARM = '1'
  else delete tuiEnv.BABEL_DAEMON_WARM
  const child = spawn(process.execPath, [bin, 'interactive'], { cwd: project, env: tuiEnv, windowsHide: true })
  let transcript = ''
  let sent = false
  const timer = setTimeout(() => child.kill(), 20000)
  try {
    const code = await new Promise((resolveExit, reject) => {
      child.on('error', reject)
      child.on('exit', resolveExit)
      child.stderr.on('data', data => { transcript += data })
      child.stdout.on('data', data => {
        transcript += data
        if (!sent && /babel[^\r\n]*[>❯]|type.*(?:message|help)|Babel session/i.test(transcript)) {
          sent = true
          child.stdin.write('/doctor\n/exit\n')
        }
      })
    })
    assert.equal(code, 0, transcript)
    assert.ok(sent, 'TUI advertised startup before exit was sent')
    assert.match(transcript, /session ended/i)
    if (configured) assert.match(transcript, /host_native|not an OS sandbox/i)
    assert.doesNotMatch(transcript, /Auto-spawn(?:ing|ed) daemon|\[preamble-budget\]/,
      'Startup diagnostics must not enter the conversation')
    const diagnostics = readFileSync(join(tuiEnv.BABEL_STATE_DIR, 'diagnostics', `interactive-${child.pid}.jsonl`), 'utf8')
      .trim().split(/\r?\n/).map(line => JSON.parse(line))
    const ready = diagnostics.find(entry => entry.channel === 'status' && /Auto-spawned daemon ready\. PID: \d+/.test(entry.message))
    assert.ok(diagnostics.some(entry => entry.channel === 'startup' && entry.message.includes(`Setup state: ${configured ? 'configured_unverified' : 'setup_required'}`)), 'Startup records its actual setup state')
    if (!configured) {
      assert.equal(ready, undefined, 'Fresh setup must not warm up a daemon')
      assert.match(transcript, /SETUP|[Ss]etup required|[Nn]ot configured/)
      records.push({ check: 'fresh TUI setup/doctor/exit without daemon warmup', status: 'pass', transport: 'pipes; PTY qualification separately recorded' })
      return
    }
    if (!warm) {
      assert.equal(ready, undefined, 'Configured startup must not prewarm by default')
      assert.ok(!diagnostics.some(entry => /Auto-spawn|daemon-startup-error/i.test(entry.message + entry.channel)))
      records.push({ check: 'configured TUI doctor before exit without daemon prewarming', status: 'pass', transport: 'pipes' })
      return
    }
    const daemonPid = Number(ready?.message.match(/PID: (\d+)/)?.[1])
    assert.ok(daemonPid > 0, 'Production installed startup recorded its own ready daemon')
    assert.throws(() => process.kill(daemonPid, 0), /ESRCH/, 'Owned daemon exited before successful UI termination')
    records.push({ check: 'TUI start/doctor/exit and owned daemon cleanup', status: 'pass', transport: 'pipes; PTY qualification separately recorded' })
  } finally { clearTimeout(timer); child.kill() }
}
async function verifyConsumer() {
  const { values } = parseArgs({
    options: {
      archive: { type: 'string' },
      manifest: { type: 'string' },
      'expected-sha256': { type: 'string' },
      'expected-source': { type: 'string' },
      'install-only': { type: 'boolean' },
    },
  })
  if (values['install-only']) {
    assert.ok(values.archive && values.manifest && values['expected-sha256'] && values['expected-source'],
      'An install canary requires an independently identified archive')
  }
  let artifact, identity
  if (values.archive) {
    artifact = resolve(values.archive)
    const manifest = JSON.parse(readFileSync(resolve(values.manifest), 'utf8'))
    identity = verifyConsumerArchive({ archive: artifact, manifest, expectedDigest: values['expected-sha256'], expectedSource: values['expected-source'], expectedVersion: pkg.version })
  } else {
    npm(['run', 'package:release', '--', output], { cwd: packageRoot })
    identity = JSON.parse(readFileSync(join(output, 'manifest.json'), 'utf8'))
    artifact = join(output, identity.tarball)
    verifyConsumerArchive({archive: artifact, manifest: identity, expectedDigest: identity.sha256, expectedSource: identity.sourceSha, expectedVersion: pkg.version})
  }
  verifyConsumerContents(identity.manifest)
  const { buildInfoBytes } = verifyArchivePayload({ archive: artifact, files: identity.manifest, binTargets: pkg.bin })
  verifyInstalledBuildIdentity(buildInfoBytes, identity)
  writeFileSync(join(output, 'manifest.json'), JSON.stringify({...identity, consumerNode: process.version, consumerPlatform: process.platform, consumerArch: process.arch}, null, 2) + '\n')
  writeFileSync(join(output, 'SHA256SUMS'), `${identity.sha256}  ${identity.tarball}\n`)
  installArtifact(artifact)
  const payloadCheck = verifyInstalledPayloadFiles({ root: installed, files: identity.manifest, binTargets: pkg.bin })
  const buildInfoPath = join(installed, 'dist', 'cli', 'build-info.json')
  const buildInfo = verifyInstalledBuildIdentity(readFileSync(buildInfoPath), identity)
  if (values['install-only']) {
    verifyConsumerArchive({
      archive: artifact, manifest: JSON.parse(readFileSync(resolve(values.manifest), 'utf8')),
      expectedDigest: values['expected-sha256'], expectedSource: values['expected-source'], expectedVersion: pkg.version,
    })
    console.log(`Production npm install canary passed for ${identity.sourceSha}`)
    return
  }
  records.push({
    check: 'installed build identity and payload match the archive receipt',
    status: 'pass',
    source: buildInfo.sourceCommit,
    buildInfoSha256: identity.buildInfoSha256,
    ...payloadCheck,
  })
  const installedReadme = readFileSync(join(installed, 'README.md'), 'utf8')
  const firstRun = installedReadme.match(/^## First run, connections, and defaults\r?\n([\s\S]*?)^```sh/m)?.[1]
  assert.ok(firstRun, 'Installed README documents the first-run flow')
  assert.match(firstRun, /Choose a provider[\s\S]*masked API key[\s\S]*pick a default model/)
  assert.match(firstRun, /Press Enter to accept Babel’s recommendation/)
  assert.doesNotMatch(firstRun, /budget|per-task cap|exact model ID|token limits/i)
  records.push({ check: 'installed README describes the guided first-run flow', status: 'pass' })
  const claudeSdkPin = join(installed, 'dist/bridge/claude-agent-sdk-pin.json')
  const claudeResolveWorker = join(installed, 'dist/bridge/claudeCodeIsolatedResolveWorker.mjs')
  assert.ok(existsSync(claudeSdkPin), 'Claude SDK pin shipped in consumer tarball')
  assert.ok(existsSync(claudeResolveWorker), 'Claude isolated resolve worker shipped in consumer tarball')
  assert.equal(JSON.parse(readFileSync(claudeSdkPin, 'utf8')).sdkVersion, '0.3.304')
  // toolManifest.ts reads this beside the compiled module. Without it the
  // installed tool_catalog fails and Deep advertises a different schema.
  const installedToolManifest = join(installed, 'dist/tools/tool-manifest.json')
  assert.ok(existsSync(installedToolManifest), 'Executor tool manifest shipped in consumer tarball')
  assert.ok(Array.isArray(JSON.parse(readFileSync(installedToolManifest, 'utf8')).tools), 'Executor tool manifest is readable')
  const bridgePackagingProbe = join(scratch, 'bridge-packaging-probe.mjs')
  writeFileSync(bridgePackagingProbe, `
    import assert from 'node:assert/strict';
    import { mkdtempSync, writeFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { buildClaudeCodePolicyProofChildEnv } from ${JSON.stringify(pathToFileURL(join(installed, 'dist/bridge/claudeCodeChildEnv.js')).href)};
    import { buildClaudeCodeLaunchPolicySpec } from ${JSON.stringify(pathToFileURL(join(installed, 'dist/bridge/claudeCodePolicyEvidence.js')).href)};
    import { resolveSettingsInIsolatedChildEnv } from ${JSON.stringify(pathToFileURL(join(installed, 'dist/bridge/claudeCodeIsolatedResolveSubprocess.js')).href)};
    import { CLAUDE_HARNESS_MANIFEST_FILENAME } from ${JSON.stringify(pathToFileURL(join(installed, 'dist/bridge/claudeCodeHarnessManifest.js')).href)};
    const launchCwd = mkdtempSync(join(tmpdir(), 'babel-consumer-bridge-'));
    const configHome = mkdtempSync(join(tmpdir(), 'babel-consumer-bridge-cfg-'));
    writeFileSync(join(configHome, CLAUDE_HARNESS_MANIFEST_FILENAME), JSON.stringify({ version: 1, credential_refs: {} }));
    const spec = buildClaudeCodeLaunchPolicySpec('command-code-goat');
    const childEnv = buildClaudeCodePolicyProofChildEnv({ configHome, providerProfile: 'command-code-goat', launchSpec: spec });
    const resolved = await resolveSettingsInIsolatedChildEnv({ cwd: launchCwd, projectConfigRoot: launchCwd, childEnv, launchSpec: spec });
    assert.ok(resolved.sources.some((s) => s.source === 'managed'));
  `)
  command(process.execPath, [bridgePackagingProbe], { env: guardedEnv, timeout: 120000 })
  assert.ok(!existsSync(join(prefix, 'node_modules/tsx')), 'No development runner installed')
  const original = treeDigest(installed)
  readonly(installed, true)
  if (process.platform !== 'win32') assert.throws(() => writeFileSync(join(installed, 'write-probe'), 'denied'), { code: 'EACCES' })
  assert.match(cli(['--help']).stdout, /Babel|babel-agent/)
  assert.equal(cli(['--version']).stdout.trim(), pkg.version)
  records.push({
    check: 'runtime project workspace unicode+space cwd',
    qualification: 'qualified',
    project_root: project,
    project_path_class: runtimeProjectPathClass(project),
    note: 'Installed CLI/TUI/mechanics exercise this cwd; distinct from install-path qualification.',
  })
  const shims = Object.keys(pkg.bin).map(alias => ({
    alias,
    path: join(prefix, process.platform === 'win32' ? `node_modules/.bin/${alias}.cmd` : `node_modules/.bin/${alias}`),
  }))
  for (const shim of shims) {
    assert.ok(existsSync(shim.path), `npm installed the ${shim.alias} executable`)
    if (!isWin) assert.equal(realpathSync(shim.path), realpathSync(join(installed, pkg.bin[shim.alias])))
    const shimVersion = process.platform === 'win32'
      ? command(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${shim.path}" --version"`], { env: guardedEnv, windowsVerbatimArguments: true })
      : command(shim.path, ['--version'], { env: guardedEnv })
    assert.equal(shimVersion.stdout.trim(), pkg.version)
    // POSIX npm links keep the invoked alias in argv[1]. Windows .cmd shims
    // invoke bin/babel.js, whose basename strips to the canonical babel alias.
    if (process.platform === 'win32') {
      const help = command(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${shim.path}" --help"`], { env: guardedEnv, windowsVerbatimArguments: true })
      assert.match(help.stdout, /^Usage: babel\b/, `${shim.alias} --help must report the Windows shim alias`)
    } else {
      assert.match(command(shim.path, ['--help'], { env: guardedEnv }).stdout, new RegExp(`^Usage: ${shim.alias}\\b`), `${shim.alias} --help must report the invoked alias`)
    }
  }
  assert.deepEqual(shims.map(shim => shim.alias).sort(), ['babel', 'babel-agent', 'babel-harness'])
  records.push({
    check: 'every installed executable alias under unicode install prefix',
    qualification: shims.every(shim => existsSync(shim.path)) ? 'qualified' : 'unqualified',
    shims: shims.map(shim => ({ alias: shim.alias, path_class: installPathClass(shim.path) })),
    install_prefix: prefixUnicode,
    install_path_class: installPathClass(prefixUnicode),
    not_equivalent_to: ['runtime_project_unicode_cwd_only'],
  })
  const setup = json(['setup', '--json'])
  assert.equal(setup.mutates_workspace, false)
  const doctor = json(['doctor', '--json'])
  const check = (result, id) => result.checks.find(entry => entry.id === id)
  assert.match(check(doctor, 'execution_boundary').message, /host.native.*host_native/i)
  assert.equal(check(doctor, 'docker').status, 'not_required')
  assert.equal(check(doctor, 'sandbox_image').status, 'not_required')
  const safeRepoDoctor = json(['doctor', '--json'], {
    codes: [1],
    env: { ...guardedEnv, BABEL_EXECUTION_PROFILE: 'safe_repo', BABEL_BENCHMARK_DOCKER_IMAGE: '' },
  })
  const safeBoundary = check(safeRepoDoctor, 'execution_boundary')
  assert.equal(safeBoundary.status, 'fail')
  assert.match(safeBoundary.message, /unavailable.*safe_repo.*do not fall back/i)
  assert.equal(check(safeRepoDoctor, 'sandbox_image').status, 'fail')
  assert.ok(doctor.checks.some(check => /provider/i.test(check.id) && check.status !== 'pass'), 'Missing provider diagnosed')
  assert.ok(!doctor.checks.some(check => /powershell|workspace.?map|sibling/i.test(check.id)))
  writeFileSync(join(project, 'README.md'), 'Synthetic installed context, café 空\n')
  const context = json(['context', 'preview', '@file', 'README.md', '--json'])
  assert.match(JSON.stringify(context), /Synthetic installed context/)
  // BL-14: installed status/recovery surfaces must bind to the newest durable
  // turn. Seed real journals with a completed T1 and a newer T2 that either
  // never settled or failed, then read them only through the installed binary.
  const durableSession = await import(pathToFileURL(join(installed, 'dist/agent/sessionEvents.js')).href)
  const durableThread = await import(pathToFileURL(join(installed, 'dist/agent/threadEventLog.js')).href)
  const durableRuns = join(scratch, 'durable truth runs')
  const durableTurnInput = task => ({
    task, model: 'fixture-model', provider: 'fixture-provider',
    projectRoot: project, policyPreset: 'workspace_write',
  })
  async function seedDurableTruthRun(name, secondOutcome) {
    const runDir = join(durableRuns, name)
    mkdirSync(runDir, { recursive: true })
    const thread = durableThread.createThreadEventLog(`thread-${name}`)
    const session = durableSession.createSessionEventLog(`session-${name}`)
    const first = durableThread.startTurn(thread, durableTurnInput('first task'))
    durableThread.endTurn(thread, first, 'VERIFIED_COMPLETE', 'completed')
    durableSession.recordUserSubmitted(session, {
      turn_id: first, task: 'first task', model: 'fixture-model',
      provider: 'fixture-provider', projectRoot: project,
    })
    durableSession.recordTurnEnded(session, {
      turn_id: first, outcome: 'VERIFIED_COMPLETE', status: 'completed',
    })
    const second = durableThread.startTurn(thread, durableTurnInput('second task'))
    if (secondOutcome) durableThread.endTurn(thread, second, secondOutcome.outcome, secondOutcome.status)
    durableSession.recordUserSubmitted(session, {
      turn_id: second, task: 'second task', model: 'fixture-model',
      provider: 'fixture-provider', projectRoot: project,
    })
    if (secondOutcome) {
      durableSession.recordTurnEnded(session, {
        turn_id: second, outcome: secondOutcome.outcome, status: secondOutcome.status,
      })
    }
    durableSession.rewriteSessionEventLog(runDir, session)
    await durableThread.persistThreadEventLog(runDir, thread)
    // Older telemetry must not close the newer turn.
    writeFileSync(join(runDir, '06_runtime_telemetry.json'),
      JSON.stringify({ pipeline_mode: 'chat', final_outcome: 'COMPLETE' }) + '\n')
    writeFileSync(join(durableRuns, '.latest.json'),
      JSON.stringify({ run_dir: runDir, project: 'durable-fixture' }) + '\n')
    return { runDir, second }
  }
  const truthEnv = { ...guardedEnv, BABEL_RUNS_DIR: durableRuns }
  const unfinished = await seedDurableTruthRun('unfinished-turn')
  const latestTruth = json(['session', 'latest', '--json'], { env: truthEnv })
  assert.equal(latestTruth.session.status, 'INTERRUPTED', JSON.stringify(latestTruth))
  assert.equal(latestTruth.session.terminal_outcome, null)
  assert.equal(latestTruth.session.exit_code, null)
  assert.notEqual(latestTruth.session.user_status, 'success')
  const continueTruth = json(['continue', 'latest', '--inspect-only', '--json'],
    { env: truthEnv, codes: [0, 1] })
  assert.equal(continueTruth.recovery.terminal_outcome, null, JSON.stringify(continueTruth))
  assert.equal(continueTruth.recovery.exit_code, null)
  assert.notEqual(continueTruth.recovery.user_status, 'success')
  assert.match(continueTruth.recovery.reason, /interrupted|no terminal record/i)
  const unfinishedOutcome = cli(['inspect', 'outcome', unfinished.runDir], { env: truthEnv }).stdout
  assert.match(unfinishedOutcome, /Outcome\s+not_verified/i)
  assert.match(unfinishedOutcome, /Human Review\s+true/i)
  assert.doesNotMatch(unfinishedOutcome, /Outcome\s+success/i)
  const newestFailure = await seedDurableTruthRun('failed-newest-turn',
    { outcome: 'AGENT_FAILURE', status: 'failed' })
  const failedTruth = json(['session', 'latest', '--json'], { env: truthEnv })
  assert.equal(failedTruth.session.terminal_outcome, 'AGENT_FAILURE', JSON.stringify(failedTruth))
  assert.equal(failedTruth.session.status, 'failed')
  assert.equal(failedTruth.session.user_status, 'failed')
  const failedContinue = json(['continue', 'latest', '--inspect-only', '--json'],
    { env: truthEnv, codes: [0, 1] })
  assert.equal(failedContinue.recovery.terminal_outcome, 'AGENT_FAILURE')
  assert.equal(failedContinue.recovery.user_status, 'failed')
  const failedOutcome = cli(['inspect', 'outcome', newestFailure.runDir], { env: truthEnv }).stdout
  assert.match(failedOutcome, /Outcome\s+failed/i)
  records.push({
    check: 'durable turn truth through installed inspect/session/continue',
    status: 'pass',
    turns: 3,
  })
  const stack = json(['resolve', '--task-category', 'backend', '--project', 'global', '--json'])
  assert.ok(!stack.error, JSON.stringify(stack))
  const mcp = json(['mcp', 'add', 'consumer-fixture', 'node', '--json'])
  assert.equal(mcp.status, 'ok')
  assert.equal(mcp.config_path, join(env.BABEL_CONFIG_DIR, 'mcp_servers.json'))
  assert.equal(json(['mcp', 'remove', 'consumer-fixture', '--json']).status, 'ok')
  assert.equal(json(['plugins', 'disable', 'consumer-fixture', '--json']).status, 'ok')
  assert.ok(existsSync(join(env.BABEL_CONFIG_DIR, 'plugins.json')))
  // Built-in operations are scripted; no provider or child inference is involved.
  const spec = join(scratch, 'agent-team.json')
  writeFileSync(spec, JSON.stringify({ schema_version: 1, id: 'consumer-team', project_root: project,
    isolation: 'copy', agents: [{ id: 'reviewer', role: 'reviewer', task: 'Record a fixture note',
      allowed_tools: ['file_read'], disallowed_tools: ['file_write'], write_scope: [],
      merge_strategy: 'review_only', operations: [{ type: 'note', note: 'No write needed.' }] }] }))
  const team = json(['agents', 'run', spec, '--json'])
  assert.equal(team.status, 'no_changes', JSON.stringify(team))
  assert.ok(team.agents.every(agent => agent.status === 'success' && agent.changed_files.length === 0))
  assert.ok(existsSync(join(env.BABEL_STATE_DIR, 'runs/agents')))
  // MCP stdio is newline-delimited JSON; send the same shape real SDK clients send.
  const mcpRequest = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'babel_catalog_inspect', arguments: {} } })
  const mcpOutput = cli(['mcp', 'serve'], { input: `${mcpRequest}\n` }).stdout
  const mcpLines = mcpOutput.split(/\r?\n/).filter(line => line.trim() !== '')
  assert.ok(mcpLines.length > 0, `mcp serve emitted no frame: ${mcpOutput.slice(0, 200)}`)
  assert.doesNotMatch(mcpOutput, /^Content-Length:/m, 'mcp serve must emit newline-delimited JSON')
  const catalogReply = JSON.parse(mcpLines.at(-1))
  assert.equal(catalogReply.jsonrpc, '2.0')
  assert.ok(catalogReply.result && !catalogReply.result.isError, JSON.stringify(catalogReply))
  const missing = cli(['run', '--mode', 'chat-headless', 'Explain this synthetic project', '--json'], { codes: [1] })
  assert.match(missing.stdout + missing.stderr, /credential|API.key|provider|model/i)
  assert.doesNotMatch(missing.stdout + missing.stderr, /Add it to babel-cli\/\.env/)
  cli(['skill', 'create', 'preview-fixture'], { codes: [1] })
  assert.match(cli(['run', '--benchmark', 'fixture'], { codes: [1] }).stderr, /contributor checkout/)
  cli(['dry', 'on', '--json'])
  assert.ok(existsSync(join(env.BABEL_CONFIG_DIR, 'runtime-flags.json')))
  await tui()
  const profileProbe = join(scratch, 'configured-profile.mjs')
  writeFileSync(profileProbe, `import {updateUserSettings} from ${JSON.stringify(pathToFileURL(join(installed, 'dist/config/userSettings.js')).href)};\nupdateUserSettings({connections:{fixture:{id:'fixture',provider:'openai',model:'fixture-model'}},defaults:{connection:'fixture',model:'fixture-model',budgetUsd:'unlimited'},setup:{completed:true}});\n`)
  command(process.execPath, [profileProbe], { env: configuredTuiEnv })
  await tui(true)
  await tui(true, true)
  const stateProbe = join(scratch, 'state-probe.mjs')
  const installedModule = relativePath => JSON.stringify(pathToFileURL(join(installed, relativePath)).href)
  writeFileSync(stateProbe, `
    import assert from 'node:assert/strict';

    import {saveSessionState,loadSessionState} from ${installedModule('dist/interactive/session.js')};
    import {resolveTokenDbPath,TokenHistoryDb} from ${installedModule('dist/services/tokenHistoryDb.js')};
    import {resolveMemoryRoot} from ${installedModule('dist/services/memory/memoryStore.js')};
    saveSessionState({state:{mode:'chat'},turnCounter:0});
    assert.equal(loadSessionState()?.mode,'chat');
    assert.equal(resolveTokenDbPath(), ${JSON.stringify(join(env.BABEL_STATE_DIR, 'token_history.db'))});
    const db = new TokenHistoryDb();
    db.recordTurn('consumer-fixture',Date.now(),1,1,0,'scripted',${JSON.stringify(project)});
    db.close();
    assert.ok(resolveMemoryRoot(${JSON.stringify(project)})?.startsWith(${JSON.stringify(join(env.BABEL_STATE_DIR, 'projects'))}));
  `)
  command(process.execPath, [stateProbe], { env: guardedEnv })
  assert.ok(existsSync(join(env.BABEL_STATE_DIR, 'session.json')))
  assert.ok(existsSync(join(env.BABEL_STATE_DIR, 'token-history.json')))
  assert.ok(existsSync(join(env.BABEL_STATE_DIR, 'token_history.db')))
  assert.ok(!existsSync(join(user, '.babel')), 'State override was genuinely distinct from HOME')
  records.push({ check: 'installed resumed verifier custody', status: 'pass',
    evidence: verifyInstalledResumeCustody(bin, join(scratch, 'resume verifier custody')) })
  // Separate child avoids source-package resolution and installs the guard before any runtime import.
  const runner = join(scratch, 'journey.mjs')
  writeFileSync(runner, `import {runInstalledMechanics} from ${JSON.stringify(pathToFileURL(join(packageRoot,'scripts/installed_mechanics.mjs')).href)};\nconsole.log('MECHANICS_RESULT '+JSON.stringify(await runInstalledMechanics(${JSON.stringify(installed)},${JSON.stringify(project)})));\n`)
  const mechanics = command(process.execPath, [runner], { env: guardedEnv })
  const evidence = JSON.parse(mechanics.stdout.match(/MECHANICS_RESULT (.+)/)?.[1] ?? 'null')
  assert.ok(evidence, mechanics.stdout)
  const fixtureBeforeCleanup = fixtureSnapshot()
  // One owner removes the exact fixture after the child exits and releases its handles.
  assert.equal(dirname(evidence.fixtureRoot), realpathSync(project), 'Fixture belongs to this private target')
  assert.ok(basename(evidence.fixtureRoot).startsWith('mechanics-'))
  assert.ok(existsSync(evidence.fixtureRoot), 'Child retains its fixture for parent-owned cleanup')
  rmSync(evidence.fixtureRoot, { recursive: true, maxRetries: 5, retryDelay: 100 })
  assert.ok(!readdirSync(project).some(entry => entry.startsWith('mechanics-')), JSON.stringify({ phase: 'immediate fixture cleanup', fixtureBeforeCleanup, remaining: fixtureSnapshot() }))
  records.push({ check: 'scripted installed mechanics', status: 'pass', evidence })
  const installedCoding = command(process.execPath, [
    join(packageRoot, 'scripts/replay_consumer_verification.mjs'), bin, 'headless-add',
  ], { env: guardedEnv, timeout: 90_000 })
  records.push({ check: 'mocked coding task through installed CLI', status: 'pass',
    evidence: JSON.parse(installedCoding.stdout.trim()) })
  records.push({ check: 'installed explanation scope and explicit repair', status: 'pass',
    evidence: verifyInstalledExplanationScope(bin, join(scratch, 'admission scope')) })

  if (process.platform === 'linux') {
    records.push({ check: 'installed checkout pricing repair and negative control', status: 'pass',
      evidence: verifyInstalledCodingLoop(bin, join(scratch, 'coding loop')) })
    records.push({ check: 'installed Ask approvals and clean one-shot terminal exit', status: 'pass',
      evidence: verifyInstalledAskTerminal(bin, join(scratch, 'ask terminal')) })
  }

  records.push({ check: 'mocked OpenCode Go task grants through installed CLI', status: 'pass',
    evidence: verifyInstalledOpenCodeGoRead(bin, join(scratch, 'OpenCode Go read controls')) })
  records.push({ check: 'mocked OpenRouter SSE cutoff through installed CLI', status: 'pass',
    evidence: verifyInstalledOpenRouterCutoff(bin, join(scratch, 'OpenRouter cutoff controls')) })
  if (isWin) records.push({ check: 'OpenRouter cutoff with a pending background shell', status: 'not qualified',
    reason: 'Babel denies background shell execution on Windows before spawning the process.' })

  const setupPty = 'installed interactive setup in a real terminal'
  if (process.platform === 'linux') {
    records.push({ check: setupPty, status: 'pass',
      evidence: verifyInstalledSetupPty(bin, join(output, 'setup-pty')) })
    records.push({ check: 'installed guided setup from a clean profile', status: 'pass',
      evidence: verifyInstalledGuidedSetupPty(bin, join(output, 'setup-pty', 'guided')) })
  } else {
    records.push({ check: setupPty, status: 'not qualified',
      reason: 'This runner has the Linux PTY driver only. Windows ConPTY requires a native driver and separate evidence.' })
  }

  if (isWin) {
    const ownershipRoot = join(scratch, 'Windows ownership controls')
    mkdirSync(ownershipRoot)
    const ownershipProbe = join(scratch, 'windows-ownership.mjs')
    writeFileSync(ownershipProbe, `import {runInstalledWindowsOwnership} from ${JSON.stringify(pathToFileURL(join(packageRoot,'scripts/windows_owned_process_controls.mjs')).href)};\nconsole.log(JSON.stringify(await runInstalledWindowsOwnership(${JSON.stringify(installed)},${JSON.stringify(ownershipRoot)})));\n`)
    const ownership = command(process.execPath, [ownershipProbe], { env: guardedEnv, timeout: 260_000 })
    records.push({ check: 'installed Windows Stop and timeout job ownership', status: 'pass', evidence: JSON.parse(ownership.stdout) })
  }
  assert.equal(treeDigest(installed), original, 'Installation remained immutable')
  assert.ok(!existsSync(env.BABEL_ROOT), 'Installed operation ignored the source-root override for state')
  readonly(installed, false)
  const saved = readFileSync(join(env.BABEL_CONFIG_DIR, 'runtime-flags.json'), 'utf8')
  npm(['uninstall', '--prefix', prefix, '--no-audit', '--no-fund', pkg.name])
  assert.ok(!existsSync(installed))
  assert.equal(readFileSync(join(env.BABEL_CONFIG_DIR, 'runtime-flags.json'), 'utf8'), saved)
  installArtifact(artifact)
  verifyInstalledPayloadFiles({ root: installed, files: identity.manifest, binTargets: pkg.bin })
  verifyInstalledBuildIdentity(readFileSync(buildInfoPath), identity)
  assert.equal(cli(['--version']).stdout.trim(), pkg.version)
  assert.equal(readFileSync(join(env.BABEL_CONFIG_DIR, 'runtime-flags.json'), 'utf8'), saved)
  assert.deepEqual(readdirSync(project).sort(), ['.babel_history', 'README.md'].filter(path => existsSync(join(project, path))).sort(), JSON.stringify({ phase: 'after reinstall', fixtureBeforeCleanup, remaining: fixtureSnapshot() }))
  records.push({ check: 'consumer commands, immutable install, isolated state, uninstall/reinstall', status: 'pass' },
    { check: 'read-only installation enforcement', status: process.platform === 'win32' ? 'not qualified' : 'pass', reason: process.platform === 'win32' ? 'chmod does not establish Windows ACL restrictions; immutable digest checked' : 'OS denied write probe' },
    { check: 'live-model quality', status: 'not run', reason: 'Scored provider route/credentials/protocol pending; scripted mechanics only' },
    { check: 'native vectors', status: 'optional', reason: 'sqlite-vec availability depends on OS/architecture' })
  writeFileSync(join(output, 'verification.json'), JSON.stringify({ ...identity, checks: records, doctor }, null, 2) + '\n')
  console.log(JSON.stringify({ tarball: identity.tarball, sha256: identity.sha256, sourceSha: identity.sourceSha, checks: records }, null, 2))
}
try {
  await verifyConsumer()
} finally {
  if (existsSync(installed)) readonly(installed, false)
  rmSync(scratch, { recursive: true, force: true })
  if (scratchAsciiControl) rmSync(scratchAsciiControl, { recursive: true, force: true })
}
