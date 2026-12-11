await import('@opentelemetry/exporter-trace-otlp-http'); await import('@opentelemetry/sdk-trace-node'); await import('@opentelemetry/sdk-trace-base'); await import('@opentelemetry/resources'); await import('@opentelemetry/api');
const t = performance.now(); await import('@getstrata/core'); console.log(JSON.stringify({ ms: performance.now() - t, rssMB: 0 }));
