import { Command } from 'commander';
import {
  applyProgramMetadata,
  applyUserFocusedHelpTiers,
  registerCoreCommands,
} from '../commands/coreCommands.js';
import { registerProjectCommands } from '../commands/projectCommands.js';
import { registerRemoteCommands } from '../commands/remoteCommands.js';
import { registerWorkflowCommands } from '../commands/workflowCommands.js';
import { registerWorktreeCommands } from '../commands/worktreeCommands.js';
import { registerWorkspaceTrustCommands } from '../commands/workspaceTrustCommands.js'

/** One registration graph for execution and command recognition. */
export function createCliProgram(): Command {
  const program = new Command();
  applyProgramMetadata(program);
  registerCoreCommands(program);
  registerProjectCommands(program);
  registerWorkflowCommands(program);
  registerWorktreeCommands(program);
  registerWorkspaceTrustCommands(program);
  registerRemoteCommands(program);
  program.command('chatgpt')
    .description('Use ChatGPT plan usage for interactive AUTO Chat')
    .option('--check', 'Sign in and list available models without inference')
    .option('--resume <session>', 'Resume a ChatGPT AUTO session in this project after fresh sign-in')
    .option('--model <id>', 'Select an exact account-listed GPT-6 Luna, GPT-6.2 Sol or GPT-6.1 Terra model')
    .action(async options => (await import('../commands/chatgptCommand.js')).runChatGPT(options))
  applyUserFocusedHelpTiers(program);

  return program;
}
