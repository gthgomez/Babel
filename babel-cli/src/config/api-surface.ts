/**
 * An interface that can be preserved while changing an implementation.
 * Callers must match the whole object, so "API key" and "API or any files"
 * cannot be truncated into an exception to a global edit restriction.
 */
export const API_SURFACE_OBJECT = String.raw`(?:(?:existing|current)\s+)?(?:(?:(?:public|exported)\s+)?(?:apis?(?:\s+(?:surface|contracts?))?|contracts?|interfaces?)|(?:public|exported)\s+(?:surface|exports?)|existing\s+exports?)`
