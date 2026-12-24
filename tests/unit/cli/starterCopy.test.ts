import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { copyTree, removeIfExists } from '../../../packages/strata-starter/src/copy';

test('copied templates never include local dependencies or build artifacts', () => {
	const root = mkdtempSync(join(tmpdir(), 'strata-copy-'));

	try {
		const source = join(root, 'source');

		mkdirSync(join(source, 'frontend'), { recursive: true });
		writeFileSync(join(source, 'frontend', 'package.json'), '{"name":"{{PROJECT_NAME}}"}');
		for (const name of ['node_modules', 'dist', 'coverage', '.git']) {
			mkdirSync(join(source, 'frontend', name));
			writeFileSync(join(source, 'frontend', name, 'local.bin'), Buffer.from([0, 255, 17]));
		}

		const target = join(root, 'template');

		copyTree(source, target, 'new-app');
		expect(readFileSync(join(target, 'frontend', 'package.json'), 'utf8')).toContain('new-app');
		for (const name of ['node_modules', 'dist', 'coverage', '.git']) {
			expect(existsSync(join(target, 'frontend', name))).toBe(false);
		}

		// A regenerated application loses the files its new selection does not have.
		removeIfExists(target);
		removeIfExists(target);
		expect(existsSync(target)).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
