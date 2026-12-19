import { afterEach, expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
	AUTHOR,
	checkDependencyRanges,
	PACKAGE_DIRS,
	verifyPackageMetadata,
} from '../../scripts/verify-package-versions.ts';
import { git } from '../helpers/git.ts';

const ROOT = join(import.meta.dir, '../..');

const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) {
		await rm(root, { recursive: true, force: true });
	}
});

/** A Git checkout holding only the metadata the verifier reads, copied from this repository. */
async function metadataCopy(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), 'strata-package-metadata-'));

	roots.push(root);
	const files = ['LICENSE', '.bun-version', 'package.json', 'bun.lock'];

	for (const manifest of Object.values(PACKAGE_DIRS)) {
		const directory = dirname(manifest);

		files.push(manifest, `${directory}/LICENSE`, `${directory}/README.md`);

		if (await Bun.file(join(ROOT, directory, 'CHANGELOG.md')).exists()) {
			files.push(`${directory}/CHANGELOG.md`);
		}
	}

	for (const file of files) {
		await mkdir(dirname(join(root, file)), { recursive: true });
		await cp(join(ROOT, file), join(root, file));
	}

	git(root, 'init', '-q');
	git(root, 'add', '.');

	return root;
}

async function edit(root: string, file: string, change: (text: string) => string): Promise<void> {
	const path = join(root, file);

	const text = await readFile(path, 'utf8');

	const changed = change(text);

	expect(changed, file).not.toBe(text);
	await writeFile(path, changed);
}

const core = PACKAGE_DIRS['@getstrata/core'] ?? '';

/** The framework range a published manifest uses for the release this checkout is on. */
const releaseRange = `^${(await Bun.file(join(ROOT, core)).json()).version}`;

test('the repository metadata passes', async () => {
	expect(await verifyPackageMetadata()).toEqual([]);
	expect(await verifyPackageMetadata(await metadataCopy())).toEqual([]);
});

test.each([
	[
		'a copyright holder other than the author',
		async (root: string) => {
			for (const file of [
				'LICENSE',
				...Object.values(PACKAGE_DIRS).map((path) => `${dirname(path)}/LICENSE`),
			]) {
				await edit(root, file, (text) => text.replace(AUTHOR, 'Strata contributors'));
			}
		},
		[`LICENSE: the copyright line must name ${AUTHOR}.`],
	],
	[
		'one package LICENSE that differs',
		(root: string) =>
			edit(root, 'packages/strata-cli/LICENSE', (text) => text.replace('MIT License', 'MIT')),
		['@getstrata/cli: LICENSE must match the repository license.'],
	],
	[
		'a package version out of lockstep',
		(root: string) =>
			edit(root, 'packages/strata-cli/package.json', (text) =>
				text.replace(/"version": "[^"]*"/, '"version": "0.0.1"'),
			),
		[
			`@getstrata/cli: expected ${releaseRange.slice(1)} to match @getstrata/core (the packages release in lockstep), got 0.0.1`,
		],
	],
	[
		'a missing author',
		(root: string) => edit(root, core, (text) => text.replace(/\n\t"author": "[^"]*",/, '')),
		['@getstrata/core: author must be "EyK-26".'],
	],
	[
		'another author',
		(root: string) =>
			edit(root, 'packages/create-strata/package.json', (text) =>
				text.replace(`"author": "${AUTHOR}"`, '"author": "Strata contributors"'),
			),
		['create-strata: author must be "EyK-26".'],
	],
	[
		'a package engine below .bun-version',
		(root: string) =>
			edit(root, 'packages/strata-bootstrap/package.json', (text) =>
				text.replace('"bun": ">=1.5.0"', '"bun": ">=1.4.5"'),
			),
		['@getstrata/bootstrap: engines.bun must be >=1.5.0 to match .bun-version.'],
	],
	[
		'a workspace engine below .bun-version',
		(root: string) =>
			edit(root, 'package.json', (text) => text.replace('"bun": ">=1.5.0"', '"bun": ">=1.4.5"')),
		['package.json: engines.bun must be >=1.5.0 to match .bun-version.'],
	],
	[
		'a README that names another minimum',
		(root: string) =>
			edit(root, 'packages/strata-starter/README.md', (text) =>
				text.replace('Requires Bun >=1.5.0', 'Requires Bun >=1.4.5'),
			),
		['@getstrata/starter: README must state "Requires Bun >=1.5.0".'],
	],
	[
		'a .bun-version that moves without the engines',
		async (root: string) => {
			await writeFile(join(root, '.bun-version'), '1.5.1\n');
		},
		[
			'package.json: engines.bun must be >=1.5.1 to match .bun-version.',
			...Object.keys(PACKAGE_DIRS).flatMap((name) => [
				`${name}: engines.bun must be >=1.5.1 to match .bun-version.`,
				`${name}: README must state "Requires Bun >=1.5.1".`,
			]),
		],
	],
	[
		'an exact external version',
		(root: string) =>
			edit(root, core, (text) =>
				text.replace('"@opentelemetry/api": "^1.10.0"', '"@opentelemetry/api": "1.10.0"'),
			),
		[
			'packages/strata-core/package.json: dependencies.@opentelemetry/api must be a caret range, got "1.10.0".',
		],
	],
	[
		'an unbounded pre-1.0 runtime dependency',
		(root: string) =>
			edit(root, core, (text) =>
				text.replace('"@xmldom/xmldom": "^0.9.12"', '"@xmldom/xmldom": ">=0.9.12"'),
			),
		[
			'packages/strata-core/package.json: dependencies.@xmldom/xmldom must be a caret range, got ">=0.9.12".',
		],
	],
	[
		'a published range with a noncanonical version',
		(root: string) =>
			edit(root, core, (text) =>
				text.replace('"@xmldom/xmldom": "^0.9.12"', '"@xmldom/xmldom": "^0.09.12"'),
			),
		[
			'packages/strata-core/package.json: dependencies.@xmldom/xmldom must be a caret range, got "^0.09.12".',
		],
	],
	[
		'a caret range',
		(root: string) =>
			edit(root, 'package.json', (text) =>
				text.replace('"lefthook": ">=2.3.3"', '"lefthook": "^2.3.3"'),
			),
		[
			'package.json: devDependencies.lefthook must be a ">=" minimum with no upper bound, got "^2.3.3".',
		],
	],
	[
		'a tilde range',
		(root: string) =>
			edit(root, 'package.json', (text) =>
				text.replace('"bun-types": ">=1.5.0"', '"bun-types": "~1.5.0"'),
			),
		['package.json: overrides.bun-types must be a ">=" minimum with no upper bound, got "~1.5.0".'],
	],
	[
		'a minimum with an upper bound',
		(root: string) =>
			edit(root, 'packages/strata-bootstrap/package.json', (text) =>
				text.replace(
					'"@simplewebauthn/server": "^14.2.1"',
					'"@simplewebauthn/server": ">=14.2.1 <15.0.0"',
				),
			),
		[
			'packages/strata-bootstrap/package.json: peerDependencies.@simplewebauthn/server must be a caret range, got ">=14.2.1 <15.0.0".',
		],
	],
	[
		'x and wildcard ranges',
		(root: string) =>
			edit(root, 'package.json', (text) =>
				text
					.replace('"playwright": ">=1.66.1"', '"playwright": "1.x"')
					.replace('"xml-crypto": ">=6.4.0"', '"xml-crypto": "*"'),
			),
		[
			'package.json: devDependencies.playwright must be a ">=" minimum with no upper bound, got "1.x".',
			'package.json: devDependencies.xml-crypto must be a ">=" minimum with no upper bound, got "*".',
		],
	],
	[
		'a minimum below or above the version bun.lock resolves',
		async (root: string) => {
			await edit(root, core, (text) =>
				text.replace('"@node-saml/node-saml": "^5.2.0"', '"@node-saml/node-saml": "^5.1.0"'),
			);
			await edit(root, 'package.json', (text) =>
				text.replace('"typescript": ">=7.1.2"', '"typescript": ">=7.2.0"'),
			);
		},
		[
			'packages/strata-core/package.json: peerDependencies.@node-saml/node-saml must start at 5.2.0, the version bun.lock resolves, got "^5.1.0".',
			'package.json: devDependencies.typescript must start at 7.1.2, the version bun.lock resolves, got ">=7.2.0".',
		],
	],
	[
		'an external dependency bun.lock does not resolve',
		(root: string) =>
			edit(root, 'package.json', (text) =>
				text.replace('"lefthook": ">=2.3.3"', '"lefthook": ">=2.3.3",\n\t\t"left-pad": ">=1.3.0"'),
			),
		['package.json: devDependencies.left-pad is not resolved in bun.lock.'],
	],
	[
		'a framework range that admits another major',
		async (root: string) => {
			await edit(root, 'packages/strata-bootstrap/package.json', (text) =>
				text.replace(
					`"@getstrata/core": "${releaseRange}"`,
					`"@getstrata/core": ">=${releaseRange.slice(1)}"`,
				),
			);
			await edit(root, 'package.json', (text) =>
				text.replace('"@getstrata/cli": "workspace:*"', `"@getstrata/cli": "${releaseRange}"`),
			);
		},
		[
			`packages/strata-bootstrap/package.json: peerDependencies.@getstrata/core must be ${releaseRange}; framework packages move together on one major.`,
			'package.json: dependencies.@getstrata/cli must be workspace:*; framework packages move together on one major.',
		],
	],
	[
		'SAML and WebAuthn peers required by default',
		async (root: string) => {
			for (const file of [core, 'packages/strata-bootstrap/package.json']) {
				await edit(root, file, (text) => text.replace('"optional": true', '"optional": false'));
			}
		},
		[
			'@getstrata/core: @node-saml/node-saml must be declared only as an optional peer.',
			'@getstrata/bootstrap: @simplewebauthn/server must be declared only as an optional peer.',
		],
	],
	[
		'an optional peer also listed as a direct runtime dependency',
		(root: string) =>
			edit(root, core, (text) =>
				text.replace(
					'"@xmldom/xmldom": "^0.9.12"',
					'"@xmldom/xmldom": "^0.9.12",\n\t\t"@node-saml/node-saml": "^5.2.0"',
				),
			),
		['@getstrata/core: @node-saml/node-saml must be declared only as an optional peer.'],
	],
	[
		'tracked shims or build output in a package built from src',
		async (root: string) => {
			for (const file of [
				'packages/strata-core/entries/database/model.d.ts',
				'packages/strata-core/entries/README.md',
				'packages/strata-core/index.ts',
				'packages/strata-bootstrap/internal/ownedHttpRoute.ts',
				'packages/strata-bootstrap/dist/index.js',
			]) {
				await mkdir(dirname(join(root, file)), { recursive: true });
				await writeFile(join(root, file), 'export {};\n');
			}

			git(root, 'add', '-f', 'packages');
		},
		[
			'packages/strata-bootstrap/dist/index.js: packages/strata-bootstrap is built from src; track only its manifest, documents and tsconfig.types.json.',
			'packages/strata-bootstrap/internal/ownedHttpRoute.ts: packages/strata-bootstrap is built from src; track only its manifest, documents and tsconfig.types.json.',
			'packages/strata-core/entries/README.md: packages/strata-core is built from src; track only its manifest, documents and tsconfig.types.json.',
			'packages/strata-core/entries/database/model.d.ts: packages/strata-core is built from src; track only its manifest, documents and tsconfig.types.json.',
			'packages/strata-core/index.ts: packages/strata-core is built from src; track only its manifest, documents and tsconfig.types.json.',
		],
	],
])('rejects %s', async (_name, change, expected) => {
	const root = await metadataCopy();

	await change(root);
	expect((await verifyPackageMetadata(root)).sort()).toEqual([...expected].sort());
});

test("untracked build output, the declaration config and other packages' sources pass", async () => {
	const root = await metadataCopy();

	for (const file of [
		'packages/strata-core/dist/index.js',
		'packages/strata-core/dist/framework/public-api.d.ts',
		'packages/strata-core/tsconfig.types.json',
		'packages/strata-bootstrap/tsconfig.types.json',
		'packages/strata-cli/src/runCli.ts',
	]) {
		await mkdir(dirname(join(root, file)), { recursive: true });
		await writeFile(join(root, file), 'export {};\n');
	}

	git(root, 'add', 'packages/*/tsconfig.types.json', 'packages/strata-cli/src');
	expect(await verifyPackageMetadata(root)).toEqual([]);
});

test('the >= rule exempts framework packages and workspace links, which stay pinned together', () => {
	const locked = new Map([['eslint', '10.16.0']]);

	const caret = () => '^7.0.0';

	// Published manifests: framework peers and dependencies on the release major, no >= needed.
	expect(
		checkDependencyRanges(
			'packages/strata-cli/package.json',
			{
				peerDependencies: { '@getstrata/core': '^7.0.0', '@getstrata/bootstrap': '^7.0.0' },
				dependencies: { 'create-strata': '^7.0.0' },
				devDependencies: { eslint: '>=10.16.0' },
			},
			locked,
			caret,
		),
	).toEqual([]);
	// The workspace root links the framework packages.
	expect(
		checkDependencyRanges(
			'package.json',
			{ dependencies: { '@getstrata/core': 'workspace:*', eslint: '>=10.16.0' } },
			locked,
			() => 'workspace:*',
		),
	).toEqual([]);
	// The same forms on a third-party package are refused.
	expect(
		checkDependencyRanges(
			'package.json',
			{ dependencies: { eslint: 'workspace:*' }, peerDependencies: { eslint: '^10.16.0' } },
			locked,
			() => 'workspace:*',
		),
	).toEqual([
		'package.json: dependencies.eslint must be a ">=" minimum with no upper bound, got "workspace:*".',
		'package.json: peerDependencies.eslint must be a ">=" minimum with no upper bound, got "^10.16.0".',
	]);
});
