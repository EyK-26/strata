import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { gitEnvironment } from '../../scripts/git-environment.ts';
import { LEGACY_APP_NAME } from '../helpers/legacyNames';

const ROOT = join(import.meta.dir, '../..');

/** Release notes keep the history they record; maintainers own them. */
const HISTORY = /(?:^|\/)CHANGELOG\.md$/;

test('tracked files and paths use Strata names, not those of the original application', async () => {
	const listed = Bun.spawnSync(['git', 'ls-files', '-z'], {
		cwd: ROOT,
		env: gitEnvironment(process.env),
		stdout: 'pipe',
	});

	expect(listed.exitCode).toBe(0);
	const offenders: string[] = [];

	for (const path of listed.stdout.toString().split('\0').filter(Boolean)) {
		if (HISTORY.test(path)) {
			continue;
		}

		if (LEGACY_APP_NAME.test(path)) {
			offenders.push(path);
			continue;
		}

		const file = Bun.file(join(ROOT, path));

		if (!(await file.exists())) {
			continue;
		}

		const text = await file.text();

		const line = text.split('\n').findIndex((candidate) => LEGACY_APP_NAME.test(candidate));

		if (line >= 0) {
			offenders.push(`${path}:${line + 1}`);
		}
	}

	expect(offenders).toEqual([]);
});
