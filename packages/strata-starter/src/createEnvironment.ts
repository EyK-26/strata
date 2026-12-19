import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { withFreshSecrets } from '../../strata-cli/src/environmentFile.ts';

import type { StarterFeaturePlan } from './featurePlan.ts';
import { renderEnvExample } from './renderEnvironment.ts';

/** Private CLI output is separate from reproducible source rendering. */
function createProjectEnvironment(
	targetDir: string,
	projectName: string,
	plan: StarterFeaturePlan,
): void {
	const content = withFreshSecrets(renderEnvExample(projectName, plan));

	try {
		writeFileSync(join(targetDir, '.env'), content, { flag: 'wx', mode: 0o600 });
	} catch (error) {
		if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
			throw error;
		}
	}
}

export { createProjectEnvironment };
