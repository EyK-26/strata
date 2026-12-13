import { join } from 'node:path';

interface PackageApi {
	readonly name: string;
	readonly exports: Readonly<Record<string, unknown>>;
}

const PACKAGE_MANIFESTS = [
	'packages/strata-core/package.json',
	'packages/strata-bootstrap/package.json',
	'packages/strata-cli/package.json',
] as const;

const INTRO =
	'# Public API reference\n\nThis catalog is generated from the published package export maps. Use these import\npaths from an installed application without a framework checkout.\nPrefer focused modules over root or broad database/HTTP barrels. Installed TypeScript declarations\nprovide the complete overloads and generic types in your editor.\n\nFor operations and examples, see the [ORM reference](ORM-REFERENCE.md),\n[database guide](DATABASE.md) and [application workflow](BUILDING-APPS.md).\nAn exported module does not change the lifetime or ownership of its capabilities.\n\nRegenerate offline with `bun scripts/generate-api-reference.ts` in the framework\ncheckout. Use `--check` to compare without writing. No package build, network request or\nframework runtime import is required. Do not edit the catalog below by hand.\n';

function packageApi(input: unknown): PackageApi {
	if (
		!input ||
		typeof input !== 'object' ||
		!('name' in input) ||
		typeof input.name !== 'string' ||
		!input.name.trim() ||
		!('exports' in input) ||
		!input.exports ||
		typeof input.exports !== 'object' ||
		Array.isArray(input.exports)
	) {
		throw new TypeError('An API catalog requires a package name and export map.');
	}

	const exports = Object.fromEntries(Object.entries(input.exports));

	for (const key of Object.keys(exports)) {
		if ((key !== '.' && !key.startsWith('./')) || /[`|\r\n]/.test(key)) {
			throw new TypeError('Unsupported public import path.');
		}
	}

	return { name: input.name, exports };
}

function renderApiReference(packages: readonly PackageApi[]): string {
	return (
		INTRO +
		[...packages]
			.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
			.map(
				(item) =>
					'\n## ' +
					item.name +
					'\n\n' +
					Object.keys(item.exports)
						.sort()
						.map(
							(key) =>
								'- `' +
								(key === '.' ? item.name : item.name + key.slice(1)) +
								'`' +
								(key === '.' ? ' — root barrel' : ''),
						)
						.join('\n') +
					'\n',
			)
			.join('')
	);
}

if (import.meta.main) {
	const root = join(import.meta.dir, '..');

	const packages = await Promise.all(
		PACKAGE_MANIFESTS.map(async (path) => packageApi(await Bun.file(join(root, path)).json())),
	);

	const output = renderApiReference(packages);

	const target = join(root, 'docs/API-REFERENCE.md');

	if (process.argv.slice(2).some((argument) => argument !== '--check')) {
		throw new Error('Usage: bun scripts/generate-api-reference.ts [--check]');
	}

	if (process.argv.includes('--check')) {
		const file = Bun.file(target);

		if (!(await file.exists()) || (await file.text()) !== output) {
			throw new Error('API reference is stale. Run bun scripts/generate-api-reference.ts.');
		}
	} else {
		await Bun.write(target, output);
	}
}

export type { PackageApi };
export { PACKAGE_MANIFESTS, packageApi, renderApiReference };
