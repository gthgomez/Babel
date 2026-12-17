// Span completion must not initialize the exporter graph on import.
import type { Attributes, Span, SpanStatusCode } from '@opentelemetry/api';

export function normalizeAttributes(attributes: Attributes): Attributes {
  const normalized: Attributes = {};

  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null) {
      continue;
    }

    if (Array.isArray(value)) {
      if (value.every((item) => typeof item === 'string')) {
        normalized[key] = value;
        continue;
      }
      if (value.every((item) => typeof item === 'number')) {
        normalized[key] = value;
        continue;
      }
      if (value.every((item) => typeof item === 'boolean')) {
        normalized[key] = value;
      }
      continue;
    }

    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      normalized[key] = value;
    }
  }

  return normalized;
}

const endedSpans = new WeakSet<Span>();

export function endSpan(
  span: Span | null,
  status: SpanStatusCode,
  attributes: Attributes = {},
  error?: unknown,
): void {
  if (!span || endedSpans.has(span)) {
    return;
  }
  endedSpans.add(span);

  span.setAttributes(normalizeAttributes(attributes));
  if (error) {
    span.recordException(error instanceof Error ? error : new Error(String(error)));
    span.setStatus({
      code: status,
      message: error instanceof Error ? error.message : String(error),
    });
  } else {
    span.setStatus({ code: status });
  }
  span.end();
}
