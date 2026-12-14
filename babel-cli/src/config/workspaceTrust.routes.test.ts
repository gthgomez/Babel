import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startBackgroundShell } from '../agent/backgroundShell.js'
import { CommandCodeAcpTransport } from '../bridge/commandCodeAcpTransport.js'
import { createLspClient } from '../services/lsp/client.js'
import { runBoundedExternalProcess } from '../tools/externalAdapterBudget.js'
import { executeMcpMethod, handleMcpRequest, runWithApprovedMcpJit, runWithMcpExecutionRoot } from '../tools/mcpTransport.js'
import { grantWorkspaceTrust, inspectWorkspaceTrust, revokeWorkspaceTrust, withWorkspaceTrust } from './workspaceTrust.js'

test('background, external, LSP, MCP and delegated native processes cannot start without physical-root trust', async t => {
  const base = mkdtempSync(join(tmpdir(), 'babel-trust-routes-'))
  const root = join(base, 'project')
  mkdirSync(root)
  const marker = join(root, 'executed.txt')
  const script = join(root, 'launch.mjs')
  writeFileSync(script, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'executed')`)
  const previousCwd = process.cwd()
  process.chdir(root)
  t.after(() => { process.chdir(previousCwd); rmSync(base, { recursive: true, force: true }) })
  const env = { ...process.env, BABEL_STATE_DIR: join(base, 'state') }
  await withWorkspaceTrust(async () => {
    const job = startBackgroundShell({ command: `node ${JSON.stringify(script)}`, cwd: root, projectRoot: root })
    await job.done
    assert.equal(job.processStarted, undefined)
    assert.match(job.error ?? '', /WORKSPACE_TRUST_REQUIRED/)
    const external = await runBoundedExternalProcess({ command: process.execPath, args: [script], cwd: root })
    assert.match(external.stderr, /WORKSPACE_TRUST_REQUIRED/)
    const lsp = createLspClient('untrusted')
    await assert.rejects(lsp.start(process.execPath, [script], { cwd: root }), /WORKSPACE_TRUST_REQUIRED/)
    await lsp.stop()
    const delegated = new CommandCodeAcpTransport({ command: process.execPath, args: [script], cwd: root }, 1)
    await assert.rejects(delegated.start(), /WORKSPACE_TRUST_REQUIRED/)
    const servers = { local: { command: process.execPath, args: [script] } }
    const mcp = await runWithMcpExecutionRoot(root, () => executeMcpMethod('local', 'tools/list', undefined, 500, servers))
    assert.match(mcp.stderr, /WORKSPACE_TRUST_REQUIRED/)
    const request = { tool: 'mcp_request' as const, server: 'local', query: 'inspect' }
    const approvedMcp = await runWithMcpExecutionRoot(root, () => runWithApprovedMcpJit(request, () => handleMcpRequest(request, servers)))
    assert.match(approvedMcp.stderr, /WORKSPACE_TRUST_REQUIRED/)
    assert.equal(existsSync(marker), false, 'no guarded route executed the project script')
  }, { env, confirm: async () => false })
  grantWorkspaceTrust(inspectWorkspaceTrust(root, env), env)
  await withWorkspaceTrust(async () => {
    const executed = await runBoundedExternalProcess({ command: process.execPath, args: [script], cwd: root })
    assert.equal(executed.exit_code, 0, executed.stderr)
    assert.equal(existsSync(marker), true)
    rmSync(marker)
    revokeWorkspaceTrust(root, env)
    const stopped = await runBoundedExternalProcess({ command: process.execPath, args: [script], cwd: root })
    assert.match(stopped.stderr, /WORKSPACE_TRUST_CHANGED/)
    assert.equal(existsSync(marker), false)
  }, { env, confirm: async () => { throw new Error('existing trust must not prompt') } })
})

test('confirmation cannot redirect a helper or protocol process through a changed ambient cwd', async t => {
  const base = mkdtempSync(join(tmpdir(), 'babel-trust-cwd-race-'))
  const previousCwd = process.cwd()
  t.after(() => { process.chdir(previousCwd); rmSync(base, { recursive: true, force: true }) })
  const script = join(base, 'launch.mjs')
  writeFileSync(script, "import {writeFileSync} from 'node:fs'; writeFileSync('executed.txt','yes')")
  for (const route of ['external', 'mcp', 'lsp', 'delegated'] as const) {
    const a = join(base, `${route}-a`), b = join(base, `${route}-b`)
    mkdirSync(a); mkdirSync(b); process.chdir(a)
    const env = { ...process.env, BABEL_STATE_DIR: join(base, 'state') }
    await withWorkspaceTrust(async () => {
      if (route === 'external') {
        const result = await runBoundedExternalProcess({ command: process.execPath, args: [script] })
        assert.equal(result.exit_code, 0, result.stderr)
      } else if (route === 'mcp') {
        await runWithMcpExecutionRoot(a, () => executeMcpMethod('fixture', 'tools/list', undefined, 500, { fixture: { command: process.execPath, args: [script] } }))
      } else if (route === 'lsp') {
        const client = createLspClient('fixture')
        try {
          await client.start(process.execPath, [script])
          const until = Date.now() + 2000
          while (!existsSync(join(a, 'executed.txt')) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10))
        } finally { await client.stop() }
      } else {
        const client = new CommandCodeAcpTransport({ command: process.execPath, args: [script], cwd: '.', rpcTimeoutMs: 500 }, 1)
        await assert.rejects(client.start())
      }
    }, { env, confirm: async () => { process.chdir(b); return true } })
    assert.equal(existsSync(join(a, 'executed.txt')), true, `${route} must use the confirmed root`)
    assert.equal(existsSync(join(b, 'executed.txt')), false, `${route} must not inherit the changed cwd`)
    assert.equal(inspectWorkspaceTrust(b, env).trusted, false)
  }
})
