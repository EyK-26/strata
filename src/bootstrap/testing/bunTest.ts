/**
 * Bun's test functions. Required, not imported: Node would refuse the `bun:` specifier before the
 * entry's own message could say that the package needs Bun.
 */
export const bunTest: typeof import('bun:test') = import.meta.require('bun:test');
