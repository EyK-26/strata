/** The Bun release generated apps pin (`.bun-version`, Docker stages). Keep it equal to the repository `.bun-version`. */
const SUPPORTED_BUN_VERSION = '1.5.0';

/**
 * Bun type packages follow the pinned runtime's minor release: a later minor would advertise
 * APIs the pinned runtime lacks. `engines.bun` stays a `>=` minimum.
 */
const BUN_TYPES_RANGE = `~${SUPPORTED_BUN_VERSION}`;

export { BUN_TYPES_RANGE, SUPPORTED_BUN_VERSION };
