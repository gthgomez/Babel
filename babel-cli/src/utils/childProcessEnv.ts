/**
 * Environment hygiene for spawned verifiers and benchmark graders.
 *
 * Node's test runner passes NODE_TEST_CONTEXT to its child processes so nested
 * `node --test` runs join the parent runner as subtests. A verifier or hidden
 * grader spawned from inside `node --test` would then exit 0 without executing
 * any of its assertions — a false green. Every independent verification child
 * must start without that inherited marker.
 */
export const NESTED_TEST_CONTEXT_ENV = 'NODE_TEST_CONTEXT'

export function stripNestedTestContext(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env }
  delete clean[NESTED_TEST_CONTEXT_ENV]
  return clean
}
