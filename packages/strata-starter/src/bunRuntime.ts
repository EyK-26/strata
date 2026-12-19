/** The Bun release generated apps pin (`.bun-version`, Docker stages). Keep it equal to the repository `.bun-version`. */
const SUPPORTED_BUN_VERSION = '1.5.0';

/** Bun type packages start at the pinned runtime and accept every later release. */
const BUN_TYPES_RANGE = `>=${SUPPORTED_BUN_VERSION}`;

export { BUN_TYPES_RANGE, SUPPORTED_BUN_VERSION };
