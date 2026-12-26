/** A guide is one page: a reader finds a task in it, and the set stays small enough to keep true. */
import { expect, test } from 'bun:test';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '../..');

const PAGE_LIMIT = 1200;

const TOTAL_LIMIT = 27_000;

test('every guide fits on a page, and the set stays small', async () => {
	const guides = [
		'README.md',
		...new Bun.Glob('docs/*.md').scanSync(ROOT),
		...new Bun.Glob('packages/*/README.md').scanSync(ROOT),
	];

	const long: string[] = [];

	let total = 0;

	for (const guide of guides.filter((path) => path !== 'docs/api-reference.md')) {
		const words = (await Bun.file(join(ROOT, guide)).text()).split(/\s+/).filter(Boolean).length;

		total += words;

		if (words > PAGE_LIMIT) {
			long.push(`${guide}: ${words} words`);
		}
	}

	expect(long).toEqual([]);
	expect(total).toBeLessThanOrEqual(TOTAL_LIMIT);
});
