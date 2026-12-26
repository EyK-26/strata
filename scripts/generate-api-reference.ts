import { join } from 'node:path';

interface PackageApi {
	readonly name: string;
	readonly exports: Readonly<Record<string, unknown>>;
}

const PACKAGE_MANIFESTS = ['packages/strata-framework/package.json'] as const;

const INTRO =
	'# API reference\n\nThe import paths of an application. Your editor shows every signature. See the\n[guides](README.md) for examples.\n';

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
		if (!key.startsWith('./') || /[`|\r\n]/.test(key)) {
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
						.map((key) => '- `' + item.name + key.slice(1) + '`')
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

	const target = join(root, 'docs/api-reference.md');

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
