/**
 * Native tracing: our own tracer, OTel-shaped (W3C traceparent, 32/16 hex ids, kind, status, events, current semconv
 * names) without the SDK, so an OTLP exporter can be added later without changing the model. Spans live in the
 * auxiliary db's _spans, beside _logs.
 */
export { type Attrs, Span, SpanKind, type SpanRecord, SpanStatus } from "./span.ts";
export type { TraceSettings } from "./buffer.ts";
export { currentTrace } from "./context.ts";
export { formatTraceparent, parseTraceparent, type SpanContext } from "./propagation.ts";
export { Tracer } from "./tracer.ts";
export { type SpanNode, Spans, type StoredSpan, type TraceStats, type TraceSummary } from "./store.ts";
export { tracedFetch } from "./instrument/fetch.ts";
export { traced } from "./instrument/child.ts";
