import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { kebabCase as toKebabCase } from '#core/database/inflection';

import { definitionChoices } from '../resolveApp.ts';

function toPascalCase(value: string): string {
	return toKebabCase(value)
		.split('-')
		.filter(Boolean)
		.map((part) => part[0]?.toUpperCase() + part.slice(1))
		.join('');
}

function toCamelCase(value: string): string {
	const pascalCase = toPascalCase(value);

	return pascalCase[0]?.toLowerCase() + pascalCase.slice(1);
}

function timestampForFilename(date: Date = new Date()): string {
	const parts = [
		date.getUTCFullYear(),
		String(date.getUTCMonth() + 1).padStart(2, '0'),
		String(date.getUTCDate()).padStart(2, '0'),
		String(date.getUTCHours()).padStart(2, '0'),
		String(date.getUTCMinutes()).padStart(2, '0'),
		String(date.getUTCSeconds()).padStart(2, '0'),
	];

	return parts.join('');
}

/**
 * The timestamp prefix for a new migration in `directory`: the current second, or one second
 * after the newest existing timestamp prefix when that is not earlier. Migrations run in
 * lexical order, so two created within one second still run in the order they were created.
 */
function nextMigrationTimestamp(directory: string, now: Date = new Date()): string {
	let entries: string[];

	try {
		entries = readdirSync(directory);
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
			return timestampForFilename(now);
		}

		throw error;
	}

	const candidate = timestampForFilename(now);

	const newest = entries
		.map((entry) => /^(\d{14})_/.exec(entry)?.[1])
		.filter((stamp): stamp is string => stamp !== undefined)
		.sort()
		.at(-1);

	if (newest === undefined || candidate > newest) {
		return candidate;
	}

	const [year, month, day, hour, minute, second] = [0, 4, 6, 8, 10, 12].map((start) =>
		Number(newest.slice(start, start === 0 ? 4 : start + 2)),
	);

	return timestampForFilename(
		new Date(
			Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1, hour ?? 0, minute ?? 0, (second ?? 0) + 1),
		),
	);
}

function migrationDirectory(): string {
	return join(process.cwd(), 'src', 'db', 'migrations');
}

/** The choices of src/app.ts, read without running it; undefined outside an application. */
async function scaffoldChoices(
	root = process.cwd(),
): Promise<{ views: boolean; auth: boolean; tenancy: 'rls' | 'none' } | undefined> {
	const choices = await definitionChoices(root);

	return (
		choices && {
			views: choices.views,
			auth: choices.auth !== undefined,
			tenancy: choices.rls ? 'rls' : 'none',
		}
	);
}

/** A generated CRUD is a resource() of routes, which only signed-in visitors reach. */
async function assertAccounts(command: string): Promise<void> {
	if ((await scaffoldChoices())?.auth === false) {
		throw new Error(
			`${command} declares resource() routes, which require sign-in: give defineApplication an "auth" made by defineAuth first.`,
		);
	}
}

/** Match the generated create convention without importing or executing a migration. */
function tableCreationGuard(table: string, migrationName: string) {
	return () => {
		const directory = migrationDirectory();

		for (const path of ['src', 'src/db', directory]) {
			const entry = lstatSync(path, { throwIfNoEntry: false });

			if (!entry) {
				return;
			}

			if (entry.isSymbolicLink()) {
				throw new Error(`Refusing symbolic link in migration directory: ${path}`);
			}
		}

		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const created = /^\d+_create_(\w+)\.[cm]?[jt]s$/.exec(entry.name)?.[1];

			if (created !== table || entry.name === `${migrationName}.ts`) {
				continue;
			}

			if (!entry.isFile()) {
				throw new Error(`Expected a regular migration file: ${entry.name}`);
			}

			throw new Error(
				`A create migration for "${table}" already exists: ${entry.name}. Reuse it or create an alteration migration. Omit -m when generating only the model.`,
			);
		}
	};
}

/** How a file imports `name`: under that name, unless the file already has it. */
function importedAs(name: string, taken: readonly string[]): { local: string; clause: string } {
	return taken.includes(name)
		? { local: `${name}Model`, clause: `${name} as ${name}Model` }
		: { local: name, clause: name };
}

export {
	assertAccounts,
	importedAs,
	migrationDirectory,
	scaffoldChoices,
	tableCreationGuard,
	nextMigrationTimestamp,
	timestampForFilename,
	toCamelCase,
	toKebabCase,
	toPascalCase,
};
