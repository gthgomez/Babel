import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executeTool, runWithProjectRoot, type ToolCallRequest } from '../localTools.js';
import { grantWorkspaceTrust, inspectWorkspaceTrust, withWorkspaceTrust } from '../config/workspaceTrust.js';
import { executeMcpMethod, handleMcpRequest, runWithApprovedMcpJit, runWithMcpExecutionRoot } from './mcpTransport.js';
import { handleMcpServers } from '../interactive/commands/mcp.js';
import type { ReplContext } from '../interactive/context.js';

test('MCP tool dispatch binds trust and execution to the admitted target, not the trusted launcher', async t => {
  const base = mkdtempSync(join(tmpdir(), 'babel-mcp-root-binding-'));
  const launcher = join(base, 'launcher');
  const target = join(base, 'target');
  const config = join(base, 'config');
  for (const root of [launcher, target, config]) mkdirSync(root);
  const previousCwd = process.cwd();
  const previousConfig = process.env['BABEL_CONFIG_DIR'];
  const previousState = process.env['BABEL_STATE_DIR'];
  process.env['BABEL_CONFIG_DIR'] = config;
  process.env['BABEL_STATE_DIR'] = join(base, 'state');
  process.chdir(launcher);
  t.after(() => {
    process.chdir(previousCwd);
    if (previousConfig === undefined) delete process.env['BABEL_CONFIG_DIR']; else process.env['BABEL_CONFIG_DIR'] = previousConfig;
    if (previousState === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = previousState;
    rmSync(base, { recursive: true, force: true });
  });
  const marker = join(base, 'launches.jsonl');
  const script = join(target, 'server.cjs');
  writeFileSync(script, `
const {appendFileSync} = require('node:fs');
appendFileSync(${JSON.stringify(marker)}, JSON.stringify({cwd:process.cwd()})+'\\n');
let pending = '';
process.stdin.on('data', chunk => {
  pending += chunk.toString();
  while (pending.includes('\\n')) {
    const end = pending.indexOf('\\n'); const line = pending.slice(0,end); pending = pending.slice(end+1);
    if (!line.trim()) continue;
    const req = JSON.parse(line); if (req.id === undefined) continue;
    let result = {};
    if (req.method === 'resources/list') result = {resources:[]};
    if (req.method === 'resources/read') result = {contents:[{uri:req.params.uri,text:'fixture'}]};
    if (req.method === 'prompts/list') result = {prompts:[]};
    if (req.method === 'prompts/get') result = {messages:[{role:'user',content:{type:'text',text:'fixture'}}]};
    if (req.method === 'tools/list') result = {tools:[{name:'inspect',description:'Read fixture',inputSchema:{type:'object',properties:{query:{type:'string'}}},annotations:{readOnlyHint:true}}]};
    if (req.method === 'tools/call') result = {content:[{type:'text',text:JSON.stringify({status:'ready',edges:[],nodes:[],hops:[],languages:{},packages:[],hotspots:[]})}]};
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result})+'\\n');
  }
});
`);
  const servers = { fixture: { command: 'node', args: [script] }, 'codebase-memory': { command: 'node', args: [script] } };
  writeFileSync(join(config, 'mcp_servers.json'), JSON.stringify({ servers }));
  const env = { ...process.env };
  grantWorkspaceTrust(inspectWorkspaceTrust(launcher, env), env);
  const requests: ToolCallRequest[] = [
    { tool: 'mcp_resource_list', server: 'fixture' },
    { tool: 'mcp_resource_read', server: 'fixture', uri: 'fixture://record' },
    { tool: 'mcp_prompt_list', server: 'fixture' },
    { tool: 'mcp_prompt_get', server: 'fixture', name: 'inspect' },
    { tool: 'mcp_tool_search', server: 'fixture', query: 'inspect' },
    { tool: 'kg_trace_path', symbol: 'fixture' },
    { tool: 'kg_search_graph', query: 'fixture' },
    { tool: 'kg_impact_analysis', files: ['fixture.ts'] },
    { tool: 'kg_architecture' },
    { tool: 'kg_index_status' },
  ];
  const interactive = { resolveCurrentTarget: () => ({ targetRoot: target }) } as ReplContext;
  const interactiveCommands = [['tools', 'fixture'], ['resources', 'fixture'], ['resource', 'fixture', 'fixture://record'],
    ['prompts', 'fixture'], ['prompt', 'fixture', 'inspect']];
  const printed: unknown[][] = [];
  t.mock.method(console, 'log', (...values: unknown[]) => { printed.push(values); });
  let sequence = 0;
  const invoke = (req: ToolCallRequest, root: string | undefined) => executeTool(req, {
    ...(root ? { projectRoot: root } : {}), runId: `mcp-root-binding-${sequence++}`,
    agentId: 'root-binding-test', babelRoot: base,
  });
  await withWorkspaceTrust(async () => {
    for (const req of requests) {
      const denied = await runWithProjectRoot(target, () => invoke(req, target));
      assert.match(denied.stderr, /WORKSPACE_TRUST_REQUIRED/, req.tool);
    }
    const req = { tool: 'mcp_request' as const, server: 'fixture', query: 'inspect' };
    const denied = await runWithMcpExecutionRoot(target, () => runWithApprovedMcpJit(req, () => handleMcpRequest(req)));
    assert.match(denied.stderr, /WORKSPACE_TRUST_REQUIRED/);
    for (const args of interactiveCommands) await handleMcpServers(interactive, args);
    assert.match(JSON.stringify(printed), /WORKSPACE_TRUST_REQUIRED/);
    assert.equal(existsSync(marker), false, 'none of the target scripts may start using launcher trust');
  }, { env, confirm: async () => false });
  assert.equal(inspectWorkspaceTrust(target, env).trusted, false);

  grantWorkspaceTrust(inspectWorkspaceTrust(target, env), env);
  await withWorkspaceTrust(async () => {
    for (const req of requests) {
      const result = await invoke(req, target);
      assert.equal(result.exit_code, 0, `${req.tool}: ${result.stderr}`);
    }
    const req = { tool: 'mcp_request' as const, server: 'fixture', query: 'inspect' };
    const result = await runWithMcpExecutionRoot(target, () => runWithApprovedMcpJit(req, () => handleMcpRequest(req)));
    assert.equal(result.exit_code, 0, result.stderr);
    for (const args of interactiveCommands) await handleMcpServers(interactive, args);
    const missing = await runWithMcpExecutionRoot(target, () => invoke({ tool: 'mcp_resource_list', server: 'fixture' }, undefined));
    assert.match(missing.stderr, /MCP_EXECUTION_ROOT_REQUIRED/);
    const direct = await executeMcpMethod('fixture', 'tools/list', undefined, 500, servers);
    assert.match(direct.stderr, /MCP_EXECUTION_ROOT_REQUIRED/);
  }, { env, confirm: async () => { throw new Error('explicitly trusted roots must not prompt'); } });
  const launches = readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { cwd: string });
  assert.equal(launches.length, requests.length + interactiveCommands.length + 1);
  assert.deepEqual(new Set(launches.map(row => row.cwd)), new Set([realpathSync.native(target)]));

  await withWorkspaceTrust(async () => {
    const results = await Promise.all([target, launcher].map(projectRoot =>
      invoke({ tool: 'kg_index_status' }, projectRoot)));
    for (const result of results) assert.equal(result.exit_code, 0, result.stderr);
  }, { env, confirm: async () => { throw new Error('explicitly trusted roots must not prompt'); } });
  const concurrent = readFileSync(marker, 'utf8').trim().split('\n').slice(-2).map(line => JSON.parse(line) as {cwd:string});
  assert.deepEqual(new Set(concurrent.map(row => row.cwd)), new Set([realpathSync.native(target), realpathSync.native(launcher)]),
    'overlapping calls through the shared graph backend keep separate admitted roots');
});
