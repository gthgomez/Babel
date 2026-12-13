/** Closed diagnostic vocabulary. Neither command text nor project data belongs here. */
export const HOST_CHECK_UNAVAILABLE = [
  'Automatic verification needs one unambiguous local test command.',
  'Automatic verification requires an authorized host-native Node test on a supported platform.',
  'The test command, scripts or imports are outside the supported self-contained Node test subset.',
  'The runner or test inputs changed, or the edited source could not be bound to the check.',
  'Babel could not verify the local test runner. Check that Node and npm come from a trusted installation outside the project and shared writable directories.',
] as const

/** Admission-time advice describes only the optional automatic check adapter. */
export const HOST_CHECK_PREFLIGHT = {
  policy_withheld: 'Automatic initiation is withheld by the current task or execution policy. Preserve its execution and approval restrictions.',
  integrity_unavailable: 'Automatic verification is unavailable because verifier custody or durable session authority is not intact.',
  platform_unsupported: 'On Windows, automatic checks in a private copy require a direct node --test command with named test files.',
  profile_unsupported: 'The automatic private Node snapshot check is not available in the selected execution profile.',
  custom_executor: 'The automatic private Node snapshot check is disabled for a supplied test executor.',
  adapter_unsupported: 'The frozen command or its current inputs are outside the automatic self-contained Node check adapter.',
  toolchain_unavailable: 'The automatic check cannot bind a protected Node/npm installation outside the project and shared writable directories.',
} as const

export type HostCheckPreflightReason = keyof typeof HOST_CHECK_PREFLIGHT
