import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Command } from 'commander';
import { registerCoreCommands } from './coreCommands.js';
import { registerWorkflowCommands } from './workflowCommands.js';
import { resolveExecutionPolicyChoice } from '../config/executionPolicySelection.js';

// Captured before the ownership extraction. This binds names, ordering, aliases,
// descriptions, arguments and option flags without machine-specific defaults.
// Consumer packaging deliberately adds --contributor to setup and doctor.
// Generic doctor project examples intentionally update its option description.
// Profile-aware installed doctor adds one separately checked option.
// Budget help distinguishes compiled instruction capacity from cumulative goal usage.
// Project help names workspace-scanner targets instead of maintainer example repos.
type CommandContract = {
  name: string; aliases: string[]; description: string;
  args: Array<{ name: string; required: boolean; variadic: boolean; description: string }>;
  options: Array<{ flags: string; description: string; mandatory: boolean }>;
  children: CommandContract[];
};

function commandTree(command: Command): CommandContract {
  return {
    name: command.name(), aliases: command.aliases(), description: command.description(),
    args: command.registeredArguments.map(arg => ({ name: arg.name(), required: arg.required, variadic: arg.variadic, description: arg.description })),
    options: command.options.map(option => ({ flags: option.flags, description: option.description, mandatory: option.mandatory })),
    children: command.commands.map(commandTree),
  };
}

function withoutIntentionalCommandExtensions(contract: CommandContract): CommandContract {
  return {
    ...contract,
    options: contract.options.filter(option => option.flags !== '--connection <id>'),
    children: contract.children
      .filter(child => !['research', 'provider', 'model', 'settings', 'conversation', 'sandbox'].includes(child.name))
      .map(child => ['exec', 'goal'].includes(child.name)
        ? { ...child, options: child.options
          .filter(option => child.name !== 'exec' || option.flags !== '--effort <level>')
          .map(option => {
            if (option.flags === '--budget <tokens>') return { ...option, description: 'Token budget ceiling' };
            if (child.name === 'exec' && option.flags === '--reasoning-effort <level>') {
              return { ...option, description: 'Model reasoning effort: low | medium | high' };
            }
            return option;
          }) }
        : child.name === 'setup'
        ? { ...child, description: 'Show the read-only first-five-minutes setup checklist' }
        : child.name === 'doctor'
        ? { ...child, options: child.options.filter(option => option.flags !== '--execution-profile <profile>') }
        : child.name === 'interactive'
          ? { ...child, options: child.options.map(option => option.flags === '--mode <mode>'
            ? { ...option, description: 'Default mode for this session' } : option) }
        : child.name === 'evidence'
        ? { ...child, children: child.children.filter(sub => sub.name !== 'replay') }
        : child.name === 'runs'
          ? { ...child, children: child.children.filter(sub => sub.name !== 'review') }
          : child),
  };
}

test('core registration preserves the complete existing command contract', () => {
  const program = new Command();
  registerCoreCommands(program);
  const contract = commandTree(program);
  // Bind the approved help/connection extensions separately; retain the original
  // digest for every unrelated command, argument, option, alias and ordering.
  for (const name of ['provider', 'model', 'settings', 'conversation']) {
    assert.equal(contract.children.filter(child => child.name === name).length, 1);
  }
  assert.deepEqual(contract.options.find(option => option.flags === '--connection <id>'), {
    flags: '--connection <id>', description: 'Use a configured provider connection for this invocation', mandatory: false,
  });
  assert.equal(contract.children.find(child => child.name === 'setup')?.description,
    'Choose a provider, credential and default model without sending inference');
  assert.deepEqual(contract.children.find(child => child.name === 'doctor')?.options.find(option => option.flags === '--execution-profile <profile>'), {
    flags: '--execution-profile <profile>', description: 'Check prerequisites for a specific execution profile (installed diagnostics)', mandatory: false,
  });
  assert.equal(contract.children.find(child => child.name === 'interactive')?.options.find(option => option.flags === '--mode <mode>')?.description,
    'Workflow for this session: work or plan');
  assert.equal(program.commands.find(child => child.name() === 'interactive')?.options.find(option => option.flags === '--mode <mode>')?.defaultValue, undefined);
  assert.deepEqual(contract.children.find(child => child.name === 'exec')?.options.find(option => option.flags === '--budget <tokens>'), {
    flags: '--budget <tokens>', description: 'Compiled instruction-stack token ceiling (not cumulative model usage)', mandatory: false,
  }, 'exec budget help describes instruction admission');
  const exec = contract.children.find(child => child.name === 'exec');
  assert.ok(exec);
  assert.deepEqual(exec.options.filter(option => ['--reasoning-effort <level>', '--effort <level>'].includes(option.flags)), [
    {
      flags: '--reasoning-effort <level>',
      description: 'Model reasoning effort: default | low | medium | high | xhigh | max | none',
      mandatory: false,
    },
    { flags: '--effort <level>', description: 'Alias for --reasoning-effort', mandatory: false },
  ]);
  assert.deepEqual(contract.children.find(child => child.name === 'goal')?.options.find(option => option.flags === '--budget <tokens>'), {
    flags: '--budget <tokens>', description: 'Cumulative model-token budget shared across goal iterations', mandatory: false,
  }, 'goal budget help describes cumulative usage');
  const research = contract.children.filter(child => child.name === 'research');
  assert.equal(research.length, 1);
  assert.equal(contract.children.at(-1)?.name, 'research', 'the intentional new group is appended after the existing contract');
  const evidence = contract.children.find(child => child.name === 'evidence');
  assert.ok(evidence);
  const replay = evidence.children.filter(child => child.name === 'replay');
  assert.equal(replay.length, 1);
  const runs = contract.children.find(child => child.name === 'runs');
  assert.ok(runs);
  assert.deepEqual(runs.children.map(child => child.name), ['inventory', 'review', 'coverage', 'query', 'show', 'failures', 'verify']);
  const runReview = runs.children.filter(child => child.name === 'review');
  assert.equal(runReview.length, 1);
  assert.deepEqual(runReview[0], {
    name: 'review', aliases: [], description: 'Review a local evidence window without replay, execution or network calls',
    args: [],
    options: [
      { flags: '--catalog <path>', description: 'Existing derived SQLite catalog', mandatory: false },
      { flags: '--last-hours <hours>', description: 'Window size, default 24', mandatory: false },
      { flags: '--until <timestamp>', description: 'Window end (ISO timestamp; default now)', mandatory: false },
      { flags: '--json', description: 'Emit minimized structured review', mandatory: false },
    ],
    children: [],
  });
  assert.equal(program.commands.find(child => child.name() === 'runs')?.commands.find(child => child.name() === 'review')?.options.find(option => option.flags === '--last-hours <hours>')?.defaultValue, '24');
  const sandbox = contract.children.find(child => child.name === 'sandbox');
  assert.ok(sandbox);
  assert.equal(sandbox.description, 'Prepare the Linux sandbox image used for project commands');
  assert.deepEqual(sandbox.children.map(child => child.name), ['prepare']);
  assert.equal(sandbox.children[0]?.description, 'Download the pinned image, check shell and Git, and save it for this user');
  assert.equal(
    contract.children.find(child => child.name === 'shadow-diff')?.options.find(option => option.flags === '-p, --project <name>')?.description,
    'Target project name resolved by the workspace scanner',
    'project help does not enumerate maintainer example repositories',
  );
  assert.deepEqual(
    contract.children
      .find(child => child.name === 'plugins')
      ?.children.find(child => child.name === 'enable')
      ?.options.map(option => option.flags),
    ['--allow-trust <level>', '--allow-mcp-launch', '--json'],
    'plugin enable exposes explicit trust and MCP launch consent',
  );
  const legacy = withoutIntentionalCommandExtensions(contract);
  const digest = createHash('sha256').update(JSON.stringify(legacy)).digest('hex');
  // W09: plugin enable exposes explicit trust and MCP launch consent.
  // W10: project help names workspace-scanner targets, not example repos.
  // W11: the legacy apply-plan directory route fails closed and advertises the
  // saved-Plan-id apply path instead of executing an unguarded run.
  // One digest freezes the full merged command surface (W07+W09+W10+W11).
  assert.equal(digest, '74c2c1e964a05b843cef936fae276590963e47de0e67d901f278c78b58cf56a5');
  assert.deepEqual(replay[0], {
    name: 'replay', aliases: [], description: 'Render the replay transcript of persisted action/observation evidence for a conversation',
    args: [{ name: 'conversation-id', required: true, variadic: false, description: '' }],
    options: [
      { flags: '--run <path>', description: 'Run directory holding episode-events.jsonl (default: chat session dir for the id)', mandatory: false },
      { flags: '--json', description: 'Emit structured JSON only', mandatory: false },
    ],
    children: [],
  });
  const researchNode = research[0]!
  assert.deepEqual(researchNode.children.map((child) => child.name), ['v2', 'hunt', 'inspect']);
  const v2 = researchNode.children[0]!
  assert.equal(v2.name, 'v2');
  assert.deepEqual(
    v2.children.map((child) => child.name),
    [
      'dry-run-plan',
      'live-status',
      'model-route',
      'run',
      'inspect',
      'report',
      'cancel',
      'resume',
      'cancel-resume-once',
      'live-plan',
    ],
  );
  const hunt = researchNode.children.find((child) => child.name === 'hunt');
  const inspectLegacy = researchNode.children.find((child) => child.name === 'inspect');
  assert.deepEqual(hunt, {
    name: 'hunt', aliases: [], description: 'hunt OSS for implementations analogous to the problem (discovery through shortlist)',
    args: [{ name: 'problem', required: true, variadic: false, description: '' }],
    options: [
      { flags: '--project <path>', description: 'target project root', mandatory: true },
      { flags: '--budget <preset>', description: 'named budget preset: low | normal | deep', mandatory: false },
      { flags: '--json', description: 'emit machine-readable output', mandatory: false },
    ], children: [],
  });
  assert.deepEqual(inspectLegacy, {
    name: 'inspect', aliases: [], description: 'explain a persisted research mission run (mission, candidates, scores, budget)',
    args: [{ name: 'mission-id', required: true, variadic: false, description: '' }],
    options: [
      { flags: '--runs-root <path>', description: 'runs root to search', mandatory: false },
      { flags: '--json', description: 'emit machine-readable output', mandatory: false },
    ], children: [],
  });
});

test('run budget help describes instruction-stack admission', () => {
  const program = new Command();
  registerWorkflowCommands(program);
  assert.deepEqual(commandTree(program).children.find(child => child.name === 'run')?.options.find(option => option.flags === '--budget <tokens>'), {
    flags: '--budget <tokens>', description: 'Compiled instruction-stack token ceiling (not cumulative model usage)', mandatory: false,
  });
});

test('run leaves an omitted execution profile unspecified for provenance and resume', async () => {
  const parseProfile = async (args: string[]): Promise<string | undefined> => {
    const program = new Command();
    registerWorkflowCommands(program);
    const run = program.commands.find(command => command.name() === 'run');
    assert.ok(run);
    let profile: string | undefined;
    run.action((_task: string, options: { executionProfile?: string }) => { profile = options.executionProfile; });
    await program.parseAsync(['node', 'babel', 'run', 'task', ...args]);
    return profile;
  };
  const omitted = await parseProfile([]);
  assert.equal(omitted, undefined);
  assert.deepEqual(resolveExecutionPolicyChoice({ environmentProfile: 'host_native' }), {
    profile: 'host_native', source: 'environment',
  });
  assert.throws(() => resolveExecutionPolicyChoice({ resume: true }), /explicit execution profile/i);
  assert.equal(await parseProfile(['--execution-profile', 'safe_repo']), 'safe_repo');
  assert.deepEqual(resolveExecutionPolicyChoice({ resume: true, explicitProfile: 'safe_repo' }), {
    profile: 'safe_repo', source: 'migration',
  });
});

test('tool policy inspection reports and evaluates the same environment profile', async () => {
  const previousProfile = process.env['BABEL_EXECUTION_PROFILE'];
  const previousWrite = process.stdout.write;
  let output = '';
  try {
    process.env['BABEL_EXECUTION_PROFILE'] = 'read_only_audit';
    process.stdout.write = ((chunk: string | Uint8Array) => { output += String(chunk); return true; }) as typeof process.stdout.write;
    const program = new Command();
    registerCoreCommands(program);
    await program.parseAsync(['node', 'babel', 'tools', 'list', '--policy', '--json']);
    const payload = JSON.parse(output) as { execution_profile: string; catalog: Array<{name: string; policy: {status: string}}> };
    assert.equal(payload.execution_profile, 'read_only_audit');
    assert.equal(payload.catalog.find(item => item.name === 'file_write')?.policy.status, 'disabled');
  } finally {
    process.stdout.write = previousWrite;
    if (previousProfile === undefined) delete process.env['BABEL_EXECUTION_PROFILE'];
    else process.env['BABEL_EXECUTION_PROFILE'] = previousProfile;
  }
});

test('resume help truthfully separates the saved-run quarantine from the legacy manual lane', () => {
  const program = new Command();
  registerWorkflowCommands(program);
  const resume = program.commands.find(command => command.name() === 'resume');
  assert.ok(resume);
  const help = resume.helpInformation();
  assert.match(help, /saved-run action resume is unavailable/i);
  assert.doesNotMatch(help, /action-taking resume is temporarily unavailable/i);
  assert.match(help, /Legacy manual-bridge run directory/);
  assert.match(help, /Legacy manual Plan path/);
  assert.doesNotMatch(help, /resume latest retries actionable saved runs/i);
  const continueCommand = program.commands.find(command => command.name() === 'continue');
  assert.ok(continueCommand);
  assert.match(continueCommand.helpInformation(), /worker-chain action resume is temporarily unavailable/i);
});
