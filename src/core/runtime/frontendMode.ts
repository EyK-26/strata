import { type EnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';

const FRONTEND_MODES = ['api', 'react'] as const;

type FrontendMode = (typeof FRONTEND_MODES)[number];

const FRONTEND_MODE_PATTERN = new RegExp(`^(${FRONTEND_MODES.join('|')})$`);

/** The one rule for FRONTEND_MODE: unset or blank selects `api`, anything else is exact. */
const frontendModeEnvSchema = Object.freeze({
	FRONTEND_MODE: { oneOf: FRONTEND_MODES, default: 'api' },
} as const satisfies EnvSchema);

/** Parses a frontend mode by the framework schema's rule; throws EnvValidationError otherwise. */
function parseFrontendMode(value: string | undefined): FrontendMode {
	return resolveEnv(frontendModeEnvSchema, { FRONTEND_MODE: value }).FRONTEND_MODE;
}

function readFrontendMode(): FrontendMode {
	return parseFrontendMode(process.env.FRONTEND_MODE);
}

function isViewsMode(mode: FrontendMode): boolean {
	return mode === 'react';
}

function isViewsEnabled(): boolean {
	return isViewsMode(readFrontendMode());
}

export type { FrontendMode };
export {
	FRONTEND_MODE_PATTERN,
	FRONTEND_MODES,
	frontendModeEnvSchema,
	isViewsEnabled,
	isViewsMode,
	parseFrontendMode,
	readFrontendMode,
};
