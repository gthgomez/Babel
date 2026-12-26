// Reuse the scripted provider, disposable Git workspace and independent oracle.
// Clone each input so these extra controls cannot change the original corpus.
const corpus = new URL('../../../benchmarks/reliability-cases/', import.meta.url)
export const { runCase } = await import(new URL('harness.mjs', corpus).href)
const { CASES } = await import(new URL('cases.mjs', corpus).href)
export function fixture(prefix: string) {
  return structuredClone(CASES.find((row: { id: string }) => row.id.startsWith(prefix)))
}
