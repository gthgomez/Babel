/** Closed diagnostic vocabulary. Neither command text nor project data belongs here. */
export const HOST_CHECK_UNAVAILABLE = [
  'Automatic verification needs one unambiguous local test command.',
  'Automatic verification requires an authorized host-native Node test on a supported platform.',
  'The test command, scripts or imports are outside the supported self-contained Node test subset.',
  'The runner or test inputs changed, or the edited source could not be bound to the check.',
  'Babel could not verify the local test runner. Check that Node and npm come from a trusted installation outside the project and shared writable directories.',
] as const
