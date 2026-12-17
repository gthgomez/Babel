import { join } from "node:path";
import { Command } from "commander";
import { renderProductBanner } from "../ui/renderers.js";
import { warning, muted } from "../ui/theme.js";
import { readRuntimeMode } from "../config/runtimeMode.js";
import { isExplicitDryRunEnabled } from '../config/dryRun.js';
import { registerInternalTextProviderCommands } from "./liteCommands.js";

import { registerCoreStartupCommands } from './coreStartupCommands.js';
import { registerCoreAutomationCommands } from './coreAutomationCommands.js';
import { registerCoreLearningCommands } from './coreLearningCommands.js';
import { registerCoreInspectionCommands } from './coreInspectionCommands.js';
import { registerCoreExtensionCommands } from './coreExtensionCommands.js';
import { registerCoreGitCommands } from './coreGitCommands.js';
import { registerCoreBenchmarkCommands } from './coreBenchmarkCommands.js';
import { registerCoreMemoryPlanCommands } from './coreMemoryPlanCommands.js';
import { registerCoreExecutionCommands } from './coreExecutionCommands.js';
import { registerResearchCommands } from './researchCommands.js';
import { registerConnectionCommands } from './connectionCommands.js';
import { resolveAgentTarget } from '../services/targetResolver.js';
import { CLI_COMMAND } from '../cli/commandName.js';
export { validateRuntimeEnvForCommand } from './coreCommandSupport.js';
export { buildApprovalProfilePayload } from './coreCommandSupport.js';
export { resolveBenchmarkProvider } from './coreCommandSupport.js';
export { resolveBenchmarkAnalyzeRun } from './coreCommandSupport.js';

export { applyProgramMetadata } from './programSetup.js';
import { registerInvocationOptions } from './programSetup.js';

const DEFAULT_HELP_COMMANDS = new Set([
  "setup",
  "sandbox",
  "provider",
  "model",
  "settings",
  "conversation",
  "doctor",
  "dry",
  "permissions",
  "interactive",
  "plan",
  "deep",
  "undo",
  "resume",
  "inspect",
  "advanced",
]);

const ADVANCED_HELP_GROUPS: Array<[string, string[]]> = [
  ["Primary CLI", ["plan", "deep", "resume", "undo", "inspect", "doctor"]],
  ["Compatibility", ["do", "fix", "ask", "propose", "review", "lite"]],
  ["Advanced pipeline", ["run"]],
  [
    "Readiness",
    ["setup", "doctor", "simplify", "docs", "dry", "permissions", "models"],
  ],
  [
    "Evidence",
    [
      "prove",
      "learn",
      "evidence",
      "inspect",
      "session",
      "checkpoint",
      "diagnose",
      "stats",
    ],
  ],
  ["Delivery", ["ship", "git", "ci", "schedule", "jobs"]],
  ["Benchmarks", ["benchmark", "smoke", "test"]],
  [
    "Project tools",
    ["files", "verify", "diff", "repo-map", "onboard-project", "create"],
  ],
  ["Extensions", ["plugins", "agents", "skill", "codex"]],
  ["Research", ["research"]],
  [
    "Internals",
    [
      "internals",
      "mcp",
      "mode",
      "tools",
      "events",
      "context",
      "escalation",
      "shadow-diff",
    ],
  ],
];

function findCommand(program: Command, name: string): Command | undefined {
  return program.commands.find(
    (command) => command.name() === name || command.aliases().includes(name),
  );
}

function formatHelpGroups(
  program: Command,
  title: string,
  groups: Array<[string, string[]]>,
): string {
  const lines = [title, ""];
  for (const [group, names] of groups) {
    lines.push(`${group}:`);
    for (const name of names) {
      const command = findCommand(program, name);
      if (!command) {
        continue;
      }
      const aliases = command.aliases();
      const aliasText = aliases.length > 0 ? ` (${aliases.join(", ")})` : "";
      const description =
        command.name() === "run"
          ? "Advanced pipeline lane: explicit modes, audit, output, and tool/model controls"
          : command.name() === "deep"
            ? "Heavy governance path: critique, refine, implement, and verify"
            : command.description();
      lines.push(`  ${command.name()}${aliasText} - ${description}`);
    }
    lines.push("");
  }
  lines.push(`Tip: run "${CLI_COMMAND} <command> --help" for command-specific options.`);
  return lines.join("\n");
}

export function applyUserFocusedHelpTiers(program: Command): void {
  for (const command of program.commands) {
    if (!DEFAULT_HELP_COMMANDS.has(command.name())) {
      (command as unknown as { _hidden: boolean })._hidden = true;
    }
  }

  program
    .command("advanced")
    .description("Show advanced Babel command groups")
    .addHelpText(
      "after",
      `
Notes:
  - Prefer ${CLI_COMMAND} "<task>", ${CLI_COMMAND} plan, and ${CLI_COMMAND} deep for daily work.
  - ${CLI_COMMAND} run is for explicit pipeline modes, audit flags, JSON event streams, and governed controls.
  - Prefer ${CLI_COMMAND} "<task>", ${CLI_COMMAND} plan, and ${CLI_COMMAND} deep before advanced run flags.
  - Internal pipeline mode names stay under "${CLI_COMMAND} run --help".
`,
    )
    .action(() => {
      console.log(
        formatHelpGroups(
          program,
          "Babel Advanced Commands",
          ADVANCED_HELP_GROUPS,
        ),
      );
    });

  const internalsCommand = program
    .command("internals")
    .description("Show internal command groups")
    .action(() => {
      console.log(
        formatHelpGroups(program, "Babel Internal Commands", [
          ["Control plane", ["mcp", "mode", "tools", "events", "context"]],
          [
            "Runtime evidence",
            ["inspect", "session", "checkpoint", "stats", "diagnose"],
          ],
          [
            "Automation",
            [
              "agents",
              "plugins",
              "schedule",
              "jobs",
              "approvals",
              "escalation",
            ],
          ],
          [
            "Legacy compatibility",
            ["resume", "apply", "smoke", "test", "shadow-diff"],
          ],
          ["Text provider lane", ["text-provider"]],
        ]),
      );
    });
  (internalsCommand as unknown as { _hidden: boolean })._hidden = true;

  registerInternalTextProviderCommands(program);
}

export function printBanner(): void {
  const runtimeMode = readRuntimeMode();
  const isDryRun = isExplicitDryRunEnabled();

  const modeTag = runtimeMode === "plan" ? warning(" [PLANNING]") : "";
  const dryTag = isDryRun ? muted(" [DRY RUN]") : "";

  process.stdout.write(
    renderProductBanner(
      "Coding agent",
      `${modeTag}${dryTag}`,
    ) + "\n",
  );
}

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export function registerCoreCommands(program: Command): void {
  registerConnectionCommands(program, { projectRoot: resolveAgentTarget().targetRoot });
  registerInvocationOptions(program);
  registerCoreStartupCommands(program);
  registerCoreAutomationCommands(program);
  registerCoreLearningCommands(program);
  registerCoreInspectionCommands(program);
  registerCoreExtensionCommands(program);
  registerCoreGitCommands(program);
  registerCoreBenchmarkCommands(program);
  registerCoreMemoryPlanCommands(program);
  registerCoreExecutionCommands(program);
  registerResearchCommands(program);
}
