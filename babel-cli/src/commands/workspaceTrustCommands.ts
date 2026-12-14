import type { Command } from 'commander'
import { resolve } from 'node:path'
import { confirmWorkspaceTrust, grantWorkspaceTrust, inspectWorkspaceTrust, revokeWorkspaceTrust } from '../config/workspaceTrust.js'

/** Explicit root-bound trust management. Permission to publish or deploy is separate. */
export function registerWorkspaceTrustCommands(program: Command): void {
  program.command('trust')
    .description('Inspect, grant or revoke code-execution trust for one physical project')
    .option('--project-root <path>', 'Exact project directory (defaults to current directory)')
    .option('--yes', 'Explicitly trust this project without an interactive prompt')
    .option('--revoke', 'Revoke code-execution trust for this project')
    .option('--status', 'Inspect current trust without changing it')
    .option('--json', 'Emit structured JSON only')
    .action(async (options: { projectRoot?: string; yes?: boolean; revoke?: boolean; status?: boolean; json?: boolean }) => {
      if ([options.yes, options.revoke, options.status].filter(Boolean).length > 1) throw new Error('Choose one of --yes, --revoke or --status.')
      const root = resolve(options.projectRoot ?? process.cwd())
      let status = options.revoke ? revokeWorkspaceTrust(root) : inspectWorkspaceTrust(root)
      if (!options.revoke && !options.status && !status.trusted) {
        if (options.yes || (!options.json && await confirmWorkspaceTrust(status.identity))) status = grantWorkspaceTrust(status)
        else throw new Error('Workspace trust was not confirmed. Inspect the project, then use trust --project-root <path> --yes to authorize code execution.')
      }
      if (options.json) process.stdout.write(`${JSON.stringify(status)}\n`)
      else process.stdout.write(`${status.trusted ? 'Trusted' : 'Not trusted'} for code execution: ${status.identity.root}\n`)
    })
}
