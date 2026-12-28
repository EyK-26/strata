import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { anchorsOf, brokenLinks, headingSlug, linkTargets } from '../../scripts/check-docs-links';

const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) {
		await rm(root, { force: true, recursive: true });
	}
});

async function repository(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), 'strata-docs-links-'));

	roots.push(root);
	await mkdir(join(root, 'docs'), { recursive: true });
	await writeFile(
		join(root, 'docs/GUIDE.md'),
		'# Guide\n\n## Run `bun strata dev`\n\n## Repeated\n\n## Repeated\n\n```md\n## Not a heading\n```\n',
	);
	await writeFile(join(root, 'README.md'), '# Readme\n');

	return root;
}

describe('docs link check', () => {
	test('derives GitHub heading anchors, including repeated headings', () => {
		expect(headingSlug('Run `bun strata dev`')).toBe('run-bun-strata-dev');
		expect(headingSlug('Opt-in SQL outbox observations')).toBe('opt-in-sql-outbox-observations');
		expect(headingSlug('Workspaces & RLS (PostgreSQL)')).toBe('workspaces--rls-postgresql');
		expect([...anchorsOf('# A\n\n## B\n\n## B\n\n```\n# C\n```\n')]).toEqual(['a', 'b', 'b-1']);
	});

	test('reads inline, image and reference links outside code', () => {
		expect(
			linkTargets(
				'See [a](a.md), ![b](b.png "B") and `[c](c.md)`.\n\n```\n[d](d.md)\n```\n\n[e]: e.md\n',
			),
		).toEqual(['a.md', 'b.png', 'e.md']);
	});

	test('accepts links that resolve', async () => {
		const root = await repository();

		expect(
			brokenLinks(
				root,
				'docs/INDEX.md',
				[
					'[guide](GUIDE.md#run-bun-strata-dev)',
					'[again](GUIDE.md#repeated-1)',
					'[self](#index)',
					'[readme](../README.md)',
					'[folder](.)',
					'[main](https://github.com/EyK-26/strata/blob/main/docs/GUIDE.md#repeated)',
					'[tree](https://github.com/EyK-26/strata/tree/main/docs)',
					'[other](https://example.com/missing.md)',
					'[mail](mailto:team@example.com)',
					'# Index',
				].join('\n\n'),
			),
		).toEqual([]);
	});

	test('reports missing files, missing headings and links outside the repository', async () => {
		const root = await repository();

		expect(
			brokenLinks(
				root,
				'docs/INDEX.md',
				[
					'[missing](MISSING.md)',
					'[heading](GUIDE.md#not-a-heading)',
					'[self](#nowhere)',
					'[outside](../../outside.md)',
					'[main](https://github.com/EyK-26/strata/blob/main/docs/UPGRADING.md)',
					'[main heading](https://github.com/EyK-26/strata/blob/main/docs/GUIDE.md#absent)',
				].join('\n\n'),
			),
		).toEqual([
			'docs/INDEX.md: MISSING.md does not exist',
			'docs/INDEX.md: GUIDE.md#not-a-heading names a heading that docs/GUIDE.md does not have',
			'docs/INDEX.md: #nowhere names a heading that this page does not have',
			'docs/INDEX.md: ../../outside.md points outside the repository',
			'docs/INDEX.md: https://github.com/EyK-26/strata/blob/main/docs/UPGRADING.md does not exist',
			'docs/INDEX.md: https://github.com/EyK-26/strata/blob/main/docs/GUIDE.md#absent names a heading that docs/GUIDE.md does not have',
		]);
	});
});
