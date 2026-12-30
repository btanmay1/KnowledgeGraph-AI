import { pino, type Logger } from 'pino';
import { trace, SpanStatusCode, type Attributes, type Span } from '@opentelemetry/api';

export type { Logger };

export function createLogger(service: string, level = process.env.LOG_LEVEL ?? 'info'): Logger {
  return pino({
    level, base: { service },
    redact: { paths: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.api_key', '*.apiKey'], censor: '[redacted]' },
    mixin() {
      const c = trace.getActiveSpan()?.spanContext();
      return c ? { trace_id: c.traceId, span_id: c.spanId } : {};
    },
  });
}

/** Starts OpenTelemetry when OTEL_EXPORTER_OTLP_ENDPOINT is set. Must run before other imports load. */
export async function startTelemetry(service: string): Promise<() => Promise<void>> {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return async () => {};
  const { NodeSDK } = await import('@opentelemetry/sdk-node');
  const { OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-http');
  const { getNodeAutoInstrumentations } = await import('@opentelemetry/auto-instrumentations-node');
  const sdk = new NodeSDK({
    serviceName: service,
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [getNodeAutoInstrumentations({ '@opentelemetry/instrumentation-fs': { enabled: false } })],
  });
  sdk.start();
  return () => sdk.shutdown();
}

export async function withSpan<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  return trace.getTracer('kg').startActiveSpan(name, { attributes }, async (span) => {
    try { return await fn(span); }
    catch (e) { span.recordException(e as Error); span.setStatus({ code: SpanStatusCode.ERROR, message: (e as Error).message }); throw e; }
    finally { span.end(); }
  });
}
