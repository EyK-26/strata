#!/usr/bin/env bun
/**
 * Give every relative specifier in emitted declarations an explicit `.js` extension.
 *
 * tsc writes declaration specifiers as the source spelled them (`./types`, `./model.ts`,
 * `#core/...`), and synthesises extensionless ones for inferred types. Consumers that resolve with
 * `moduleResolution: "nodenext"` reject both, and with `skipLibCheck` the failed imports turn
 * every framework type into `any`. A specifier that resolves to no emitted declaration means a
 * type leaked a path outside the package: that fails the build instead of shipping.
 *
 * Run: bun scripts/rewrite-declaration-specifiers.ts <dist directory>
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

const SPECIFIER =
	/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])((?:\.{1,2}|#core|#bootstrap)\/[^'"\n]*)\2/g;

/** The `.js` specifier whose declaration `specifier` names from `file`, or undefined. */
export function resolveDeclarationSpecifier(file: string, specifier: string): string | undefined {
	const directory = dirname(file);

	const base = specifier.replace(/\.(?:d\.ts|ts|js)$/, '');

	if (existsSync(resolve(directory, `${base}.d.ts`))) {
		return `${base}.js`;
	}

	if (!/\.(?:d\.ts|ts|js)$/.test(specifier) && existsSync(resolve(directory, base, 'index.d.ts'))) {
		return `${base}/index.js`;
	}

	return undefined;
}

/** The `#core` and `#bootstrap` aliases name the emitted `src` tree under `root`. */
function relativeSpecifier(file: string, specifier: string, root: string): string {
	if (!specifier.startsWith('#')) {
		return specifier;
	}

	const path = relative(dirname(file), join(root, 'src', specifier.slice(1)));

	return path.startsWith('.') ? path : `./${path}`;
}

/** Rewrite one declaration file's specifiers; comment lines are left as written. */
export function rewriteDeclarationSource(
	file: string,
	source: string,
	root = dirname(file),
): { source: string; unresolved: string[] } {
	const unresolved: string[] = [];

	const lines = source.split('\n').map((line) => {
		const trimmed = line.trimStart();

		if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) {
			return line;
		}

		return line.replace(SPECIFIER, (match, prefix: string, quote: string, specifier: string) => {
			const rewritten = resolveDeclarationSpecifier(file, relativeSpecifier(file, specifier, root));

			if (rewritten === undefined) {
				unresolved.push(specifier);

				return match;
			}

			return `${prefix}${quote}${rewritten}${quote}`;
		});
	});

	return { source: lines.join('\n'), unresolved };
}

export async function rewriteDeclarationTree(directory: string): Promise<number> {
	const failures: string[] = [];

	let rewritten = 0;

	for await (const path of new Bun.Glob('**/*.d.ts').scan(directory)) {
		const file = join(directory, path);

		const original = await readFile(file, 'utf8');

		const { source, unresolved } = rewriteDeclarationSource(file, original, directory);

		for (const specifier of unresolved) {
			failures.push(`${relative(directory, file)}: ${specifier}`);
		}

		if (source !== original) {
			await writeFile(file, source);
			rewritten += 1;
		}
	}

	if (failures.length > 0) {
		throw new Error(
			`Declarations reference files outside the package:\n${failures.map((line) => `- ${line}`).join('\n')}\n` +
				'Import the type from a public package subpath or give the export an explicit type.',
		);
	}

	return rewritten;
}
