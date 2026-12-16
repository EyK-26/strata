import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../packages/strata-starter/src/generate.ts';
import { exampleAppLayers } from '../../packages/strata-starter/src/presets.ts';
import type { AuthStack } from '../../packages/strata-starter/src/types.ts';
import requiredFiles from '../fixtures/generated-source-files.json';

/** Source inspection only; packed-package execution is covered by generated-app E2E. */
export function createGeneratedSourceApps(options: { rlsAuth?: AuthStack } = {}) {
	const parent = join(import.meta.dir, '../../node_modules/.cache');

	mkdirSync(parent, { recursive: true });
	const root = mkdtempSync(join(parent, 'strata-source-'));

	const rls = join(root, 'rls');

	const team = join(root, 'team');

	const hobby = join(root, 'hobby');

	const close = () => rmSync(root, { recursive: true, force: true });

	try {
		for (const [targetDir, preset] of [
			[rls, 'strata-enterprise'],
			[team, 'strata-team'],
			[hobby, 'strata-hobby'],
		] as const) {
			const layers = exampleAppLayers(preset);

			if (preset === 'strata-enterprise' && options.rlsAuth) {
				layers.auth = options.rlsAuth;
			}

			generateProject({
				projectName: `source-${preset}`,
				targetDir,
				layers,
				templateRoot: resolveTemplateRoot(),
			});
		}

		// Frozen before retiring the checked-in apps: missing generated source must fail setup.
		for (const [profile, directory] of [
			['rls', rls],
			['team', team],
		] as const) {
			for (const file of requiredFiles[profile]) {
				if (!existsSync(join(directory, file))) {
					throw new Error(`Generated ${profile} acceptance fixture is missing ${file}`);
				}
			}
		}

		return { rls, team, hobby, close };
	} catch (error) {
		close();
		throw error;
	}
}
