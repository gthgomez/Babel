import type { SessionDescriptor } from '../executor/contracts.js';
import { createNativeProtocolEngine, type ProtocolHostState } from '../protocol/client/host.js';
import { withExecutionPolicyChoice, type ExecutionPolicyChoice } from '../config/executionPolicySelection.js';
import { nativeThreadExecutionPolicy, resolveBridgeExecutionPolicy } from './nativeExecutionPolicy.js';
import { createCommandCodeHarnessEngine } from './commandCodeHarnessEngine.js';
import { createOpenCodeHarnessEngine } from './openCodeHarnessEngine.js';
import { createClaudeCodeHarnessEngine } from './claudeCodeHarnessEngine.js';
import type { CommandCodeAcpRuntimeRegistry } from './commandCodeAcpRuntime.js';
import type { OpenCodeAcpRuntimeRegistry } from './openCodeAcpRuntime.js';
import type { ClaudeCodeAgentRuntimeRegistry } from './claudeCodeAgentRuntime.js';
import { probeCommandCodeInstallation } from './commandCodeCliDiscovery.js';
import { probeOpenCodeInstallation } from './openCodeCliDiscovery.js';

/**
 * Protocol-host engine router: native ChatEngine vs Command Code own-CLI ACP adapter.
 */
export function createHarnessAwareEngineFactory(
  commandCodeRegistry: CommandCodeAcpRuntimeRegistry,
  openCodeRegistry: OpenCodeAcpRuntimeRegistry,
  claudeCodeRegistry?: ClaudeCodeAgentRuntimeRegistry,
  executionPolicy: Readonly<ExecutionPolicyChoice> = resolveBridgeExecutionPolicy(),
): ProtocolHostState['engineFactory'] {
  return (descriptor: SessionDescriptor, retained = false) => {
    switch (descriptor.harness_adapter_id) {
      case undefined:
      case 'babel-native':
        const policy = nativeThreadExecutionPolicy(descriptor, executionPolicy, true);
        return withExecutionPolicyChoice(policy, () => createNativeProtocolEngine(descriptor, retained, policy));
      case 'command-code':
        return createCommandCodeHarnessEngine({ descriptor, registry: commandCodeRegistry });
      case 'opencode':
        return createOpenCodeHarnessEngine({ descriptor, registry: openCodeRegistry });
      case 'claude-code':
        if (!claudeCodeRegistry) {
          throw new Error('CLAUDE_CODE_REGISTRY_UNAVAILABLE');
        }
        return createClaudeCodeHarnessEngine({ descriptor, registry: claudeCodeRegistry });
      default:
        throw new Error('UNSUPPORTED_HARNESS_ADAPTER_ID');
    }
  };
}

export async function assertCommandCodeHarnessAvailable(): Promise<void> {
  const probe = await probeCommandCodeInstallation();
  if (probe.state !== 'verified') {
    throw new Error('COMMAND_CODE_HARNESS_UNAVAILABLE');
  }
}

export async function assertOpenCodeHarnessAvailable(): Promise<void> {
  const probe = await probeOpenCodeInstallation();
  if (probe.state !== 'verified') {
    throw new Error('OPENCODE_HARNESS_UNAVAILABLE');
  }
}
