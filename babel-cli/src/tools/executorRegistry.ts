import type { ToolCallRequest, ToolContext } from '../localTools.js';
import { validateHighRiskToolResult, type ToolResult } from '../sandbox.js';

export const EXECUTOR_TOOL_CATEGORIES = [
  'filesystem',
  'process',
  'mcp',
  'ui',
  'memory',
  'mode',
  'search',
  'web',
  'plugin',
  'coordination',
  'vcs',
  'knowledge-graph',
] as const;

export type ExecutorToolCategory = (typeof EXECUTOR_TOOL_CATEGORIES)[number];
export type ExecutorToolName = ToolCallRequest['tool'];
export type ExecutorToolDryRunBehavior = 'live' | 'mocked' | 'shadow_write' | 'stateful';
export type ExecutorToolHandler = (
  req: ToolCallRequest,
  context: ToolContext,
) => ToolResult | Promise<ToolResult>;

export interface ExecutorToolInputContract {
  required: string[];
  optional: string[];
}

export interface ExecutorToolDefinition {
  name: ExecutorToolName;
  category: ExecutorToolCategory;
  description: string;
  mutating: boolean;
  dryRunBehavior: ExecutorToolDryRunBehavior;
  policyTags: string[];
  input: ExecutorToolInputContract;
  handler: ExecutorToolHandler;
}

export type ExecutorToolSnapshot = Omit<ExecutorToolDefinition, 'handler'>;

export interface ExecutorToolRegistry {
  list(): ExecutorToolSnapshot[];
  get(name: string): ExecutorToolDefinition | null;
  getSnapshot(name: string): ExecutorToolSnapshot | null;
  dispatch(req: ToolCallRequest, context: ToolContext): Promise<ToolResult>;
}

function snapshotTool(definition: ExecutorToolDefinition): ExecutorToolSnapshot {
  return {
    name: definition.name,
    category: definition.category,
    description: definition.description,
    mutating: definition.mutating,
    dryRunBehavior: definition.dryRunBehavior,
    policyTags: [...definition.policyTags],
    input: {
      required: [...definition.input.required],
      optional: [...definition.input.optional],
    },
  };
}

export function createExecutorToolRegistry(
  definitions: readonly ExecutorToolDefinition[],
): ExecutorToolRegistry {
  const definitionsByName = new Map<string, ExecutorToolDefinition>();

  for (const definition of definitions) {
    if (definitionsByName.has(definition.name)) {
      throw new Error(`Duplicate executor tool registration: ${definition.name}`);
    }
    definitionsByName.set(definition.name, definition);
  }

  return {
    list: () => definitions.map(snapshotTool),

    get: (name: string) => definitionsByName.get(name) ?? null,

    getSnapshot: (name: string) => {
      const definition = definitionsByName.get(name);
      return definition ? snapshotTool(definition) : null;
    },

    async dispatch(req: ToolCallRequest, context: ToolContext): Promise<ToolResult> {
      const definition = definitionsByName.get(req.tool);
      if (!definition) {
        return {
          exit_code: 1,
          stdout: '',
          stderr: `[TOOL_CALL_ERROR] Unknown tool: ${req.tool}`,
        };
      }

      const missing = definition.input.required.filter((field) => {
        const value = (req as unknown as Record<string, unknown>)[field];
        if (value === undefined || value === null) return true;
        if (['command', 'path', 'query', 'content'].includes(field) && typeof value !== 'string') return true;
        if (field === 'path' && 'file_path' in req && req.file_path !== value) return true;
        // Empty strings are never a usable path/command/query; `content` is the
        // one required field where empty is a legitimate (truncate-to-empty) value.
        return typeof value === 'string' && field !== 'content' && value.trim() === '';
      });
      if (missing.length > 0) {
        return {
          exit_code: 1,
          stdout: '',
          stderr: `[TOOL_CALL_ERROR] Missing required argument(s) for ${req.tool}: ${missing.join(', ')}`,
        };
      }

      const result = await definition.handler(req, context);
      return validateHighRiskToolResult(req.tool, result);
    },
  };
}
