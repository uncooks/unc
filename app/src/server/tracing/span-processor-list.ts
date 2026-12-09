import { trace, type TracerProvider } from "@opentelemetry/api";
import type { SpanProcessor } from "@opentelemetry/sdk-trace-base";

interface ProcessorListHolder {
  _activeSpanProcessor?: { _spanProcessors?: SpanProcessor[] };
}

/**
 * Put a processor first in an already-built tracer provider. The HyperDX SDK
 * builds its provider without a hook for extra processors, so this reaches the
 * sdk-trace-base 2.x `MultiSpanProcessor` list that every tracer of the
 * provider shares. Throws when that shape is missing; a processor of the same
 * class already in the list is kept.
 */
export function prependSpanProcessor(provider: object, processor: SpanProcessor): void {
  const list = (provider as ProcessorListHolder)._activeSpanProcessor?._spanProcessors;
  if (!Array.isArray(list)) {
    throw new Error(
      `Tracer provider has no span processor list to install ${processor.constructor.name} in`,
    );
  }
  if (list.some((installed) => installed.constructor === processor.constructor)) return;
  list.unshift(processor);
}

interface DelegatingTracerProvider {
  getDelegate: () => TracerProvider;
}

function isDelegating(
  provider: TracerProvider,
): provider is TracerProvider & DelegatingTracerProvider {
  return typeof (provider as Partial<DelegatingTracerProvider>).getDelegate === "function";
}

/** The SDK provider behind the global OTel API proxy. */
export function globalSdkTracerProvider(): TracerProvider {
  const global = trace.getTracerProvider();
  return isDelegating(global) ? global.getDelegate() : global;
}
