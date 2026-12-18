/** The Bun release generated apps pin (`.bun-version`, Docker stages). Keep it equal to the repository `.bun-version`. */
const SUPPORTED_BUN_VERSION = '1.4.5';

/** Bun type packages follow the pinned runtime's minor line, never a future major. */
const BUN_TYPES_RANGE = `~${SUPPORTED_BUN_VERSION}`;

export { BUN_TYPES_RANGE, SUPPORTED_BUN_VERSION };
