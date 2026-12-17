import { loadBabelCliEnv } from './config/envBootstrap.js';
import { conversationScopeRequested } from './config/conversationScope.js';
import { desktopCapabilities, isDesktopCapabilityProbe } from './config/desktopCapabilities.js';
import { withInvocationSettings } from './config/invocationSettings.js';
import { Command } from 'commander';
import { rewriteArgv } from './cli/argv.js';
import { invokedCliName } from './cli/commandName.js';
import { isWorkHelpRequest, workHelpText } from './cli/workHelp.js';
import { isDeprecatedSurfaceCommand, printDeprecatedSurfaceAndExit } from './cli/deprecation.js';
import { withWorkspaceTrust } from './config/workspaceTrust.js'

type ProgramFactory = () => Command;

/** Bare invocation always rewrites to interactive. Keep all other command discovery intact. */
export async function programFactory(argv: readonly string[]): Promise<ProgramFactory> {
  if (argv.length !== 2) return (await import('./cliProgram.js')).createCliProgram;
  const { applyProgramMetadata, registerInvocationOptions } = await import('./commands/programSetup.js');
  const { registerInteractiveCommand } = await import('./commands/interactiveCommand.js');
  return () => {
    const program = new Command();
    applyProgramMetadata(program);
    registerInvocationOptions(program);
    registerInteractiveCommand(program);
    return program;
  };
}

export async function runCli(argv: string[] = process.argv): Promise<void> {
  await parseCli(argv, await programFactory(argv));
}

async function parseCli(argv: string[], createCliProgram: ProgramFactory): Promise<void> {
  if (isDesktopCapabilityProbe(argv)) {
    process.stdout.write(JSON.stringify(desktopCapabilities()) + '\n');
    return;
  }
  if (argv[1]) {
    const filename = argv[1].split(/[\\/]/).pop()?.toLowerCase();
    if (filename === 'bl.js' || filename === 'bl') {
      printDeprecatedSurfaceAndExit('bl');
    }
    if (filename === 'babel-lite.js' || filename === 'babel-lite') {
      printDeprecatedSurfaceAndExit('babel-lite');
    }
  }

  const program = createCliProgram();

  // `work` is rewritten to `run --mode chat`; answer its help before the
  // rewrite so users see the work entrypoint instead of advanced run options.
  if (isWorkHelpRequest(argv)) {
    process.stdout.write(`${workHelpText(invokedCliName(argv[1]))}\n`);
    return;
  }

  const registeredCommands = new Set(program.commands.flatMap(command => [command.name(), ...command.aliases()]));
  const rewrittenArgv = rewriteArgv(argv, registeredCommands);
  const surfaceCommand = rewrittenArgv[2];
  if (typeof surfaceCommand === 'string' && isDeprecatedSurfaceCommand(surfaceCommand)) {
    printDeprecatedSurfaceAndExit(surfaceCommand);
  }
  await withWorkspaceTrust(() => withInvocationSettings({}, () => program.parseAsync(rewrittenArgv)));
}

export async function startCli(argv: string[] = process.argv) {
  const createProgram = await programFactory(argv);
  if (!isDesktopCapabilityProbe(argv)) {
    loadBabelCliEnv(process.env, undefined, {
      executionScope: conversationScopeRequested(argv) ? 'conversation' : 'project',
    });
    process.env['BABEL_ENV_LOADED'] = 'true';
  }
  await parseCli(argv, createProgram);
}
