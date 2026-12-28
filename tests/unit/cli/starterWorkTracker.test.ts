import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseFlags } from '../../../packages/create-strata/src/flags.ts';
import { resolveTemplateRoot } from '../../../packages/create-strata/src/generate.ts';
import { publicAuthFlags } from '../../helpers/starterFixture.ts';
import {
	generateWorkTrackerProject,
	WORK_TRACKER_ARTIFACTS,
} from '../../helpers/workTracker/generateWorkTracker.ts';

const owned: string[] = [];

afterEach(() => {
	for (const path of owned.splice(0)) {
		rmSync(path, { recursive: true, force: true });
	}
});
test('reference requirements fail before output is acquired', () => {
	const root = mkdtempSync(join(tmpdir(), 'strata-work-contract-'));

	owned.push(root);
	const targetDir = join(root, 'app');

	expect(() =>
		generateWorkTrackerProject({
			projectName: 'app',
			targetDir,
			flags: {},
			templateRoot: resolveTemplateRoot(),
		}),
	).toThrow('Work tracker requires user authentication and workspace isolation');
	expect(existsSync(targetDir)).toBe(false);
});
for (const [frontend, auth] of [
	['react', 'cookie'],
	['api', 'token'],
] as const) {
	test(`reference ${frontend}/${auth} writes files that parse`, () => {
		const root = mkdtempSync(join(tmpdir(), 'strata-work-contract-'));

		owned.push(root);
		const targetDir = join(root, 'app');

		const flags = parseFlags(['app', '--yes', ...publicAuthFlags(auth), '--workspaces']);

		generateWorkTrackerProject({
			projectName: 'app',
			targetDir,
			flags,
			templateRoot: resolveTemplateRoot(),
		});

		const artifacts = [
			...new Bun.Glob('{src,resources}/**/*.{ts,tsx}').scanSync({ cwd: targetDir }),
			...WORK_TRACKER_ARTIFACTS,
		];

		for (const artifact of artifacts) {
			expect(existsSync(join(targetDir, artifact))).toBe(true);
		}

		for (const artifact of artifacts.filter((path) => /\.tsx?$/.test(path))) {
			expect(() =>
				new Bun.Transpiler({ loader: artifact.endsWith('.tsx') ? 'tsx' : 'ts' }).transformSync(
					readFileSync(join(targetDir, artifact), 'utf8'),
				),
			).not.toThrow();
		}
	});
}
