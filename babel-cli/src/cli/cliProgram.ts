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
  applyUserFocusedHelpTiers(program);

  return program;
}
