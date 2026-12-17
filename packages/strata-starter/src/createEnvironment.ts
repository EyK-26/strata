import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { StarterFeaturePlan } from './featurePlan.ts';
import { renderEnvExample } from './renderEnvironment.ts';

const PRIVATE_KEYS = new Set([
	'SESSION_SECRET',
	'CSRF_SECRET',
	'SIGNED_URL_SECRET',
	'JWT_SECRET',
	'TOKEN_HASH_PEPPER',
	'OAUTH_STATE_SECRET',
	'METRICS_TOKEN',
	'SCIM_BEARER_TOKEN',
]);

/** Private CLI output is separate from reproducible source rendering. */
function createProjectEnvironment(
	targetDir: string,
	projectName: string,
	plan: StarterFeaturePlan,
): void {
	const content = renderEnvExample(projectName, plan).replace(
		/^([A-Z_]+)=.*$/gm,
		(line, key: string) => {
			if (key === 'KMS_ENCRYPTION_KEYRING') {
				// Unquoted: Docker --env-file keeps quotes literally, and compact JSON holds no
				// whitespace, # or $ that dotenv would treat differently.
				return `${key}=${JSON.stringify({
					version: 2,
					activeKeyId: 'local',
					encryptionKeys: { local: randomBytes(32).toString('hex') },
					lookupKey: randomBytes(32).toString('hex'),
				})}`;
			}

			return PRIVATE_KEYS.has(key) ? `${key}=${randomBytes(32).toString('hex')}` : line;
		},
	);

	try {
		writeFileSync(join(targetDir, '.env'), content, { flag: 'wx', mode: 0o600 });
	} catch (error) {
		if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
			throw error;
		}
	}
}

export { createProjectEnvironment };
