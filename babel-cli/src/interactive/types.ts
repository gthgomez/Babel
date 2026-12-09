// ─── Types ────────────────────────────────────────────────────────────────────
// Extracted from interactive.ts — types, constants, and configuration data
// used by BabelRepl and extracted command/execution modules.

import type { ValidMode } from '../cli/constants.js';
import type { ModelPolicyModelEntry } from '../modelPolicy.js';
import type { LiteSessionVerb } from '../agent/contracts.js';

export interface SessionState {
  connectionId?: string;
    modelsByConnection?: Record<string, string>;
  modelSource?: 'session' | 'user' | 'project' | 'environment' | 'invocation' | 'connection' | 'built-in';
  modeExplicit?: boolean;
  readinessState?: 'setup_required' | 'configured_unverified' | 'action_required';
  savedPlanId?: string;
  mode: ValidMode;
  project?: string;
  model?: string;
  resolvedModelId?: string;
  approximateCostPerRunUsd?: number;
  router: 'v9';
  compactMode?: 'on' | 'off';
  thinkingCollapsed?: boolean;
  lastRunUserStatus?: 'ready' | 'complete' | 'not_verified' | 'blocked' | 'failed' | 'cancelled' | 'budget_exhausted';
  lastRunTargetRoot?: string | null;
  projectRoot?: string;
  lastTask?: string;
  lastAnswer?: string | null;
  lastRunDir?: string | null;
  /**
   * Implementor W1.4: operator policy for chat implement path
   * (default | hard_plan | accept_edits | yolo | dry_run).
   */
  operatorMode?: string;
  /** Retained legacy staged Plan text; execution requires a new saved Plan. */
  pendingPlanBody?: string;
  costTotals: {
    totalCostUSD: number;
    knownCostUSD?: number;
    estimatedCostUSD?: number;
    reportedCostUSD?: number;
    costEstimates?: import('../services/costTracker.js').CostEstimateSource[];
    usageComplete?: boolean;
    costComplete?: boolean;
    completeCostUSD?: number | null;
    unknownChargeCount?: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalTokens: number;
    totalCacheHitTokens?: number;
    totalCacheMissTokens?: number;
    modelBreakdown?: Record<string, import('../services/costTracker.js').ModelUsage>;
    projectSessionId?: string;
    accountedChargeIds?: string[];
    chargeObservations?: import('../services/costTracker.js').ChargeReceipt[];
  };
  turnCount: number;
  timestamp?: string;
}

export interface InteractiveTurn {
  schema_version: 1;
  turn_id: number;
  ts: string;
  role: 'user' | 'assistant';
  input?: string;
  resolved_task?: string;
  answer?: string;
  summary?: string;
  run_dir?: string | null;
  target_root?: string | null;
  workspace_root?: string | null;
  changed_files?: string[];
  verification?: string | null;
  next?: string | null;
  turn_telemetry?: import('../agent/chatTurnTelemetry.js').ChatTurnTelemetryRecord | undefined;
}

// ─── Constants ────────────────────────────────────────────────────────────────

export const MODE_DESCRIPTIONS: Record<string, string> = {
  work: 'Inspect, answer or implement within the current permissions.',
  plan: 'Produce a read-only plan. Apply it separately unless auto-apply is explicitly enabled.',
  'work --review thorough': 'Use the governed planning, review and execution pipeline.',
};

export const MODE_ALIAS_TO_RUNTIME: Record<string, ValidMode> = {
  work: 'chat',
  chat: 'chat',
  'chat-headless': 'chat-headless',
  plan: 'plan',
  deep: 'deep',
};

// ─── Model Aliases ────────────────────────────────────────────────────────────

export const MODEL_ALIASES: Record<
  string,
  (models: { key: string; entry: ModelPolicyModelEntry }[]) => string | null
> = {
  qwen: (_models) => 'qwen3',
  deepseek: (_models) => 'deepseek-v4-pro',
  fast: (models) => {
    const sorted = [...models].sort(
      (a, b) =>
        (a.entry.estimated_cost_per_1m_output ?? Infinity) -
        (b.entry.estimated_cost_per_1m_output ?? Infinity),
    );
    return sorted[0]?.key ?? null;
  },
  smart: (models) => {
    const sorted = [...models].sort(
      (a, b) =>
        (b.entry.estimated_cost_per_1m_output ?? 0) - (a.entry.estimated_cost_per_1m_output ?? 0),
    );
    return sorted[0]?.key ?? null;
  },
};

export const STAGE_LABELS = ['Orchestrator', 'SWE Agent', 'QA Reviewer', 'Executor'];

export const INTERACTIVE_COMMAND_GROUPS = [
  {
    title: 'Daily',
    commands: [
      ['/setup', 'Connect a provider and pick a default model'],
      ['/provider list|connect|use|status', 'Manage provider accounts and current selection'],
      ['/provider continue', 'Allow chat when a metadata check leaves authentication unverified.'],
      ['/provider key [connection]', 'Repair a credential with masked entry. Use --session for a session-only replacement.'],
      ['/settings show|set', 'Inspect values and sources; save preferences explicitly'],
      ['/doctor', 'Check local execution prerequisites'],
      ['/status', 'Show current session state'],
      ['/permissions [profile]', 'Show or set approval profile'],
      ['/mode work|plan', 'Work or plan; /mode work --review thorough selects governed execution'],
      ['/apply <plan-id>', 'Apply a saved plan after explicit interactive confirmation, project and permission checks'],
      ['/why-stopped', 'Explain last run terminal (phase-gate / policy)'],
      ['/model list|use|show', 'List known models, select an exact ID, or inspect the active route'],
      ['/project [name]', 'Set project context or clear it'],
      ['/target', 'Show current target root'],
      ['/retarget [path]', 'Override target root for this session'],
      ['/theme', 'Open the theme picker'],
      ['/keymap', 'Rebind keyboard shortcuts'],
    ],
  },
  {
    title: 'Inspection',
    commands: [
      ['/runs', 'List recent run directories'],
      ['/inspect', 'Inspect the latest run bundle'],
      ['/stats', 'Show performance and usage stats'],
      ['/tools', 'List local tool surfaces'],
      ['/policy', 'Show active model policy'],
      ['/memory', 'Show Chronicle memory surfaces'],
    ],
  },
  {
    title: 'Recovery',
    commands: [
      ['/continue [run]', 'Inspect recovery; worker-chain resume is temporarily unavailable'],
      ['/chain [run]', 'Show worker_chain_manifest.json status'],
      ['/checkpoint', 'List, inspect, or restore run checkpoints'],
      ['/restore <id>', 'Restore a checkpoint by id'],
      ['/conversation list|resume <id>', 'List or resume persisted conversations'],
      ['/fork [cell_id]', 'Fork session at checkpoint into a new thread branch'],
      ['/rewind <cell_id>', 'Rewind session to a prior checkpoint'],
      ['/session', 'Show resume context for a run'],
    ],
  },
  {
    title: 'Integrations',
    commands: [
      ['/mcp', 'List configured MCP servers'],
      ['/plugins', 'List runtime plugins and diagnostics'],
      ['/plugin <id> <cmd>', 'Run plugin custom command'],
      ['/agents', 'List, run, inspect, or merge agent team specs'],
    ],
  },
  {
    title: 'Git',
    commands: [
      ['/git status', 'Show working tree status'],
      ['/git diff', 'Show unstaged changes'],
      ['/diff', 'Open the last-task diff and restore the composer'],
      ['/cancel', 'Cancel the in-flight chat turn'],
      ['/git log', 'Show recent commit history'],
      ['/ship', 'Implementor ship dry-run (secret scan + evidence PR body); /ship apply'],
      ['/evidence [open|export]', 'Open or export last-run implementor evidence'],
    ],
  },
  {
    title: 'Session',
    commands: [
      ['/workflow <file>', 'Run a multi-node DAG workflow from a JSON definition'],
      ['/dashboard', 'Show session dashboard and live stats'],
      ['/header', 'Show the session header banner'],
      ['/scrollback', 'Browse scrollback history (pager)'],
      ['/cost', 'Show session financial summary'],
      ['/history', 'Show persistent command history'],
      ['/transcript', 'Show this session conversation transcript'],
      ['/copy', 'Copy the latest completed output'],
      ['/verbose', 'Toggle verbose log output'],
      ['/display renderer <conversational|stages|auto>', 'Choose a renderer without changing workflow or context'],
      ['/notifications [on|off]', 'Toggle desktop notifications for task completion'],
      ['/clear', 'Clear the terminal'],
      ['/exit', 'End session'],
      ['/palette', 'Open command palette (Ctrl+P)'],
    ],
  },
] as const;

export const INTERACTIVE_COMMAND_COMPLETIONS = [
  ...INTERACTIVE_COMMAND_GROUPS.flatMap((group) =>
    group.commands.map(([command]) => command.split(' ')[0] ?? command),
  ),
  '/h',
  '/help',
  '/m',
  '/p',
  '/q',
  '/quit',
  '/settings',
  '/keymap',
] as const;

export const DAILY_COMMAND_VERBS = new Set<LiteSessionVerb>([
  'ask',
  'plan',
  'report',
  'propose',
  'diff',
  'patch',
  'fix',
]);

export const AMBIGUOUS_CONFIRMATION_PATTERN = /^(?:y|yes|ok|okay)$/i;
export const EXPLICIT_FOLLOW_UP_FIX_PATTERN =
  /\b(do that|apply that|make that change|go ahead|continue)\b/i;
export const APPROVAL_READY_STATUSES = new Set(['PROPOSAL_READY', 'PLAN_READY', 'PATCH_READY']);

export interface InteractiveTaskIntentOptions {
  hasPreviousAnswer?: boolean;
  lastStatus?: string | null;
}

export const EXPLICIT_GOVERNED_PATTERN =
  /\b(full\s+lane|full\s+pipeline|governed|verified\s+mode|autonomous\s+mode|babel\s+run)\b/i;
export const PLANNING_INTENT_PATTERN =
  /\b(plan|design|approach|compare|outline|implementation path|migration plan)\b/i;
export const DIRECT_MUTATION_PATTERN =
  /^\s*(fix|repair|apply|update|edit|modify|change|implement|write|create|delete|remove)\b/i;

export interface InteractiveDailyCommand {
  prefix: 'bl' | 'babel';
  verb: LiteSessionVerb | 'deep';
  task: string;
}

// ─── Model Alias Resolution ──────────────────────────────────────────────────

import { getAvailableModels } from '../modelPolicy.js';

export function resolveModelAlias(
  requested: string,
): { resolvedKey: string; aliasName: string } | null {
  const resolver = MODEL_ALIASES[requested];
  if (!resolver) return null;

  try {
    const available = getAvailableModels();
    const resolvedKey = resolver(available);
    if (!resolvedKey) return null;
    return { resolvedKey, aliasName: requested };
  } catch {
    return null;
  }
}

export function describeVisibleMode(mode: ValidMode): string {
  const normalized = MODE_ALIAS_TO_RUNTIME[mode] ?? mode;
  return normalized === 'chat' ? 'work' : normalized === 'chat-headless' ? 'work (headless)' : normalized === 'deep' ? 'work (thorough review)' : normalized;
}
