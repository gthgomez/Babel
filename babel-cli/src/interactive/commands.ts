// ─── Command Router ───────────────────────────────────────────────────────────
// Centralized command dispatch: routes slash commands to extracted handler
// modules. Replaces the ~315-line switch statement that was in BabelRepl.

import { getSetupStatus } from '../services/providerSetup.js';
import { accentBright, muted } from '../ui/theme.js';
import { findClosestCommands } from './utils.js';
import type { ReplContext } from './context.js';
import { assertInteractiveRunAvailable } from './context.js';

// Config commands
import {
  handleClear,
  handleHeader,
  handleVerbose,
  handleCompact,
  handleNotifications,
  handleMode,
  handleExecutePlan,
  handleProject,
  handleRetarget,
  handleModel,
  handleThinking,
  handleRuns,
  handleInspect,
  handlePolicy,
  handleCost,
} from './commands/config.js';

// MCP commands

// Permissions commands
import { handlePermissions, handleSettings } from './commands/permissions.js';
import { handleTheme } from './commands/theme.js';
import { handleCancelTurn, handleDiffReview } from './commands/review.js';
import { CommandPalette } from '../ui/palette.js';
import { KeybindingRemapWizard } from '../ui/keybindingRemap.js';
import { KeybindingManager } from '../ui/keybindings.js';

// Help
import { showHelp } from './help.js';
import { handleConnectionCommand } from '../commands/connectionCommands.js';
import { runProviderSetup, runSetupCommand } from '../services/providerSetup.js';
import { withSavedPlanApplication } from '../services/savedPlan.js';

export async function handleCommand(ctx: ReplContext, input: string): Promise<void> {
  try {
    await dispatchCommand(ctx, input);
  } finally {
    ctx.connectionReadiness?.refresh();
  }
}

async function dispatchCommand(ctx: ReplContext, input: string): Promise<void> {
  const parts = input.slice(1).split(' ');
  const cmd = parts[0]?.toLowerCase() ?? '';
  const args = parts.slice(1);

  switch (cmd) {
    case 'apply': {
      assertInteractiveRunAvailable(ctx);
      const id = args[0] ?? ctx.state.savedPlanId;
      if (!id) throw new Error('Use /apply <plan-id> after producing a plan.');
      const target = ctx.resolveCurrentTarget();
      // An explicit /apply <plan-id> typed by the operator is this lane's
      // confirmation; the same source, scope, fingerprint and read-only
      // admission still runs before the executor is admitted.
      await withSavedPlanApplication(id, { projectRoot: target.targetRoot, operatorMode: ctx.state.operatorMode, execute: async plan => {
        const { executeGovernedTask } = await import('./execution/governed.js');
        const result = await executeGovernedTask(ctx, input, `Implement this approved plan within current permissions.\nTask: ${plan.task}\nPlan: ${plan.body}`, target, 'deep', plan.sourceRunId ?? null);
        if (!result) throw new Error('Plan implementation stopped; inspect the run evidence.');
        return result;
      } });
      break;
    }
    case 'setup': {
      assertInteractiveRunAvailable(ctx);
      const runtime = ctx.shellRuntime;
      const reportOutcome = runtime ? (text: string) => runtime.appendNotice(text) : undefined;
      await runSetupCommand(async () => {
        const root = ctx.resolveCurrentTarget().targetRoot;
        const { invalidateConnectionChecks } = await import('../services/connectionSettings.js');
        invalidateConnectionChecks();
        const setup = () => runProviderSetup({
          projectRoot: root,
          ...(reportOutcome ? { reportOutcome } : {}),
        });
        const result = ctx.withExclusiveTerminal ? await ctx.withExclusiveTerminal('provider-setup', setup) : await setup();
        if (result.cancelled) return result;
        if (result.partial) {
          ctx.chatEngine?.closeAdmissionStore?.();
          ctx.chatEngine = undefined;
          return result;
        }
        const { selectedConnectionModel, connectionStatus } = await import('../services/connectionSettings.js');
        const selected = selectedConnectionModel({}, root);
        const status = connectionStatus({}, root);
        delete ctx.state.model; delete ctx.state.connectionId; delete ctx.state.resolvedModelId;
        if (selected) { ctx.state.model = selected; ctx.resolveSessionModel(); }
        if (status.connection) ctx.state.connectionId = status.connection;
        if (status.model) ctx.state.resolvedModelId = status.model;
        ctx.state.modelSource = status.modelSource;
        ctx.state.readinessState = status.state as NonNullable<typeof ctx.state.readinessState>;
        delete ctx.state.savedPlanId;
        ctx.chatEngine?.closeAdmissionStore?.();
        ctx.chatEngine = undefined;
        ctx.saveSessionState();
        return result;
      }, reportOutcome);
      break;
    }
    // ── Session control ──────────────────────────────────────────────
    case 'exit':
    case 'quit':
    case 'q':
      ctx.exit();
      break;
    case 'clear':
      handleClear(ctx, []);
      break;
    case 'header':
      handleHeader(ctx, []);
      break;
    case 'scrollback':
      await (await import('./commands/service.js')).handleScrollback(ctx, []);
      break;
    case 'history':
      (await import('./commands/info.js')).handleHistory(ctx, []);
      break;
    case 'chat':
    case 'transcript':
      (await import('./commands/info.js')).handleChat(ctx, []);
      break;
    case 'last':
      (await import('./commands/info.js')).handleLast(ctx, []);
      break;
    case 'copy':
      (await import('./commands/info.js')).handleCopy(ctx, []);
      break;
    case 'dashboard':
      (await import('./commands/info.js')).handleDashboard(ctx, []);
      break;
    case 'verbose':
      handleVerbose(ctx, []);
      break;
    case 'compact':
      console.log('Legacy display alias. Use /display renderer conversational|stages|auto; this does not compact model context.');
      handleCompact(ctx, args);
      break;
    case 'display': {
      if (args[0] !== 'renderer' || !['conversational', 'stages', 'auto'].includes(args[1] ?? '')) throw new Error('Use /display renderer conversational|stages|auto.');
      if (args[1] === 'auto') { delete ctx.state.compactMode; ctx.saveSessionState(); }
      else handleCompact(ctx, [args[1] === 'conversational' ? 'on' : 'off']);
      break;
    }
    case 'notifications':
      handleNotifications(ctx, args);
      break;
    case 'settings':
      if (args.length && args[0] !== 'show') assertInteractiveRunAvailable(ctx);
      if (args.length && !['show', 'set'].includes(args[0]!)) handleSettings(ctx, args);
      else await handleConnectionCommand(ctx, 'settings', args);
      break;
    case 'provider':
      if (!args.length || !['list', 'status'].includes(args[0]!)) assertInteractiveRunAvailable(ctx);
      await handleConnectionCommand(ctx, 'provider', args);
      break;
    case 'theme':
      await handleTheme(ctx, args);
      break;
    case 'palette':
      if (ctx.openCommandPalette) {
        await ctx.openCommandPalette();
      } else if (ctx.withExclusiveTerminal) {
        await ctx.withExclusiveTerminal('command-palette', () => CommandPalette.show(ctx));
      } else {
        await CommandPalette.show(ctx);
      }
      break;

    // ── Help ─────────────────────────────────────────────────────────
    case 'help':
    case 'h':
      showHelp(args);
      break;

    // ── Keybinding Remap ──────────────────────────────────────────────
    case 'keymap':
      {
        const kbManager = KeybindingManager.getInstance();
        const wizard = new KeybindingRemapWizard(kbManager);
        const result = await wizard.run();
        if (result !== null) {
          console.log(accentBright('\n  Keybindings updated successfully.'));
        }
      }
      break;

    // ── Status ───────────────────────────────────────────────────────
    case 'status':
      (await import('./commands/info.js')).handleStatus(ctx, []);
      break;
    case 'why-stopped':
    case 'whystopped':
    case 'why':
      (await import('./commands/info.js')).handleWhyStopped(ctx, args);
      break;
    case 'doctor':
      await (await import('./commands/info.js')).handleDoctor(ctx, []);
      break;
    case 'permissions':
      if (args.length) assertInteractiveRunAvailable(ctx);
      handlePermissions(ctx, args);
      break;
    case 'mcp':
      await (await import('./commands/mcp.js')).handleMcpServers(ctx, args);
      break;
    case 'tools':
      (await import('./commands/info.js')).handleTools(ctx, []);
      break;
    case 'plugins':
      (await import('./commands/service.js')).handlePlugins(ctx, args);
      break;
    case 'plugin':
      await (await import('./commands/service.js')).handlePluginCommand(ctx, args);
      break;
    case 'checkpoint':
      (await import('./commands/service.js')).handleCheckpoint(ctx, args);
      break;
    case 'restore':
      (await import('./commands/service.js')).handleRestore(ctx, args);
      break;
    case 'conversation':
      if (args[0] !== 'list' && args[0] !== 'resume') throw new Error('Use /conversation list or /conversation resume <id>.');
      return handleCommand(ctx, `/session ${args.join(' ')}`);
    case 'session':
      if (args[0] === 'resume') await (await import('./commands/resume.js')).handleResume(ctx, args.slice(1));
      else if (args[0] === 'list') {
        const { listResumableSessions } = await import('../services/chatSessionIndex.js');
        console.log(JSON.stringify(await listResumableSessions({ limit: 30 }), null, 2));
      } else (await import('./commands/service.js')).handleSession(ctx, args);
      break;
    case 'run':
      if (args[0] !== 'resume') throw new Error('Use /run resume <run> for execution recovery; /session resume <id> resumes a conversation.');
      await (await import('./commands/service.js')).handleContinue(ctx, args.slice(1));
      break;
    case 'continue':
      await (await import('./commands/service.js')).handleContinue(ctx, args);
      break;
    case 'chain':
      (await import('./commands/service.js')).handleChain(ctx, args);
      break;
    case 'agents':
      (await import('./commands/service.js')).handleAgents(ctx, args);
      break;
    case 'memory':
      (await import('./commands/info.js')).handleMemory(ctx, []);
      break;
    case 'git':
      await (await import('./commands/service.js')).handleGit(ctx, args);
      break;
    case 'diff':
    case 'd':
      await handleDiffReview(ctx);
      break;
    case 'cancel':
      handleCancelTurn(ctx);
      break;
    case 'ship':
      (await import('./commands/service.js')).handleShip(ctx, args);
      break;
    case 'evidence':
      (await import('./commands/service.js')).handleEvidence(ctx, args);
      break;

    // ── Mode ─────────────────────────────────────────────────────────
    case 'mode':
      if (args.length) assertInteractiveRunAvailable(ctx);
      handleMode(ctx, args);
      break;
    case 'execute-plan':
    case 'executeplan':
    case 'implement-plan':
      handleExecutePlan(ctx, args);
      break;

    // ── Project ──────────────────────────────────────────────────────
    case 'project':
    case 'p':
      assertInteractiveRunAvailable(ctx);
      handleProject(ctx, args);
      break;
    case 'target':
      (await import('./commands/info.js')).handleTarget(ctx, []);
      break;
    case 'retarget':
      assertInteractiveRunAvailable(ctx);
      handleRetarget(ctx, args);
      break;

    // ── Model ────────────────────────────────────────────────────────
    case 'model':
    case 'm':
      if (!args.length || !['list', 'show', 'why', 'health'].includes(args[0]!)) assertInteractiveRunAvailable(ctx);
      if (args.length && ['why', 'health', 'clear'].includes(args[0]!)) handleModel(ctx, args);
      else if (args.length && !['list', 'use', 'show'].includes(args[0]!) && !ctx.state.connectionId && !ctx.state.model?.startsWith('connection/')) {
        const { connectionStatus } = await import('../services/connectionSettings.js');
        if (!connectionStatus({}, ctx.resolveCurrentTarget().targetRoot).connection && !args[0]!.includes(':')) handleModel(ctx, args);
        else await handleConnectionCommand(ctx, 'model', args);
      } else await handleConnectionCommand(ctx, 'model', args);
      break;

    // ── Thinking ─────────────────────────────────────────────────────
    case 'thinking':
    case 'think':
      handleThinking(ctx, args);
      break;
      break;

    // ── Runs / Inspect ───────────────────────────────────────────────
    case 'runs':
      handleRuns(ctx, []);
      break;
    case 'inspect':
      await handleInspect(ctx, []);
      break;
    case 'policy':
      handlePolicy(ctx, []);
      break;
    case 'cost':
      handleCost(ctx, []);
      break;
    case 'stats':
      (await import('./commands/info.js')).handleStats(ctx, args);
      break;
    case 'reverse-search':
      await (await import('./commands/service.js')).handleReverseSearch(ctx);
      break;
    case 'workflow':
      await (await import('./commands/workflow.js')).handleWorkflow(ctx, args);
      break;
    case 'resume':
      await (await import('./commands/resume.js')).handleResume(ctx, args);
      break;
    case 'fork':
      await (await import('./commands/threadBranch.js')).handleFork(ctx, args);
      break;
    case 'rewind':
      await (await import('./commands/threadBranch.js')).handleRewind(ctx, args);
      break;

    default: {
      const suggestions = findClosestCommands(cmd, 2, 3);
      if (suggestions.length > 0) {
        const hint = suggestions.map((s) => s).join(', ');
        console.log(
          `${accentBright(`\n  Unknown command: "/${cmd}".`)}\n  ${muted('Did you mean:')} ${accentBright(hint)}?`,
        );
      } else {
        console.log(
          accentBright(`\n  Unknown command: "/${cmd}". Type /help for available commands.`),
        );
      }
    }
  }
}
