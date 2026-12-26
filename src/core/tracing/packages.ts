import { createRequire } from 'node:module';

// Keep synchronous owned tracing construction and resolve from the installed framework package.
const requireTelemetry = createRequire(import.meta.url);

export { requireTelemetry };
