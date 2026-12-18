import { afterAll, beforeAll } from 'bun:test';

import { restoreEnvVar } from './restoreEnv';

/**
 * The repository application's account choices, as `.env.example` records them. The framework
 * enables MFA and email verification unless they are "false", and tests never load `.env`, so a
 * test that runs the repository application declares them. Generated applications record their
 * own choices in `src/config/app.ts`.
 */
const REPOSITORY_APP_FEATURES = Object.freeze({
	FEATURE_EMAIL_VERIFICATION: 'false',
	FEATURE_MFA: 'false',
});

/**
 * Sets the repository application's choices on `process.env` for the calling test file and
 * restores the previous values afterwards.
 */
function useRepositoryAppFeatures(): void {
	const previous = new Map<string, string | undefined>();

	beforeAll(() => {
		for (const [name, value] of Object.entries(REPOSITORY_APP_FEATURES)) {
			previous.set(name, process.env[name]);
			process.env[name] = value;
		}
	});
	afterAll(() => {
		for (const [name, value] of previous) {
			restoreEnvVar(name, value);
		}
	});
}

export { REPOSITORY_APP_FEATURES, useRepositoryAppFeatures };
