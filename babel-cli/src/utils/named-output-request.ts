const OUTPUT_FILE = String.raw`(?:an?\s+|the\s+)?[\w./-]+\.[a-z][a-z0-9]{0,11}(?=[\s,!?]|$)`
const NAMED_OUTPUT = new RegExp(String.raw`^(?:make|produce|generate)\s+${OUTPUT_FILE}`, 'i')
const TRANSFORM_OUTPUT = new RegExp(String.raw`\b(?:and|then)\s+(?:please\s+)?give\s+me\s+${OUTPUT_FILE}`, 'i')

/** Recognize a named deliverable in an active, unframed task clause. */
export function isNamedOutputRequest(request: string): boolean {
  return NAMED_OUTPUT.test(request) ||
    (/^(?:join|merge|combine|group|aggregate|match|reconcile|filter|split)\b/i.test(request) && TRANSFORM_OUTPUT.test(request))
}
