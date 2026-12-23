import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { resolveApp } from '../resolveApp';

function toKebabCase(value: string): string {
	return value
		.trim()
		.replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
		.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
		.replace(/[\s_]+/g, '-')
		.replace(/[^a-zA-Z0-9-]/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '')
		.toLowerCase();
}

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

async function ensureDirectory(path: string): Promise<void> {
	await mkdir(path, { recursive: true });
}

async function moduleDirectory(name: string): Promise<string> {
	const app = await resolveApp();

	return join(
		app.modulesDirectory ?? join(app.root, 'src', 'modules'),
		...name.split('/').map(toKebabCase),
	);
}

function migrationDirectory(): string {
	return join(process.cwd(), 'src', 'db', 'migrations');
}

/** Read the generated configuration without booting the application or its providers. */
async function scaffoldChoices(
	root = process.cwd(),
): Promise<{ views?: boolean; tenancy?: string } | undefined> {
	const path = join(root, 'src', 'config', 'app.ts');

	if (!(await Bun.file(path).exists())) {
		return undefined;
	}

	const config = (await import(pathToFileURL(path).href)).default;

	return {
		tenancy: config.tenancy,
		views: config.frontend === undefined ? config.views : config.frontend === 'react',
	};
}

/** Tables with this prefix belong to modules generated for RLS apps. */
const RLS_MODULE_TABLE_PREFIX = 'module_';

/** Match the generated create convention without importing or executing a migration. */
function tableCreationGuard(table: string, migrationName: string) {
	const stem = table.startsWith(RLS_MODULE_TABLE_PREFIX)
		? table.slice(RLS_MODULE_TABLE_PREFIX.length)
		: table;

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
			const match = /^\d+_create_(\w+)\.[cm]?[jt]s$/.exec(entry.name);

			if (
				!match ||
				entry.name === `${migrationName}.ts` ||
				(match[1] !== stem && match[1] !== table)
			) {
				continue;
			}

			if (!entry.isFile()) {
				throw new Error(`Expected a regular migration file: ${entry.name}`);
			}

			// RLS modules use create_<slug> for module_<slug>. Ordinary tables may share
			// the slug. Only disambiguate this convention, never infer arbitrary schema changes.
			const source = readFileSync(join(directory, entry.name), 'utf8');

			const created = /\bschema\.create\(\s*["'](\w+)["']/.exec(source)?.[1];

			const target = created === RLS_MODULE_TABLE_PREFIX + stem ? created : match[1];

			if (target === table) {
				throw new Error(
					`A create migration for "${table}" already exists: ${entry.name}. Reuse it or create an alteration migration. Omit -m when generating only the model.`,
				);
			}
		}
	};
}

function assertUnreservedTableName(table: string, command: string): void {
	if (table.toLowerCase().startsWith(RLS_MODULE_TABLE_PREFIX)) {
		throw new Error(
			`${command} cannot use table ${JSON.stringify(table)}: the ${RLS_MODULE_TABLE_PREFIX} prefix is reserved for RLS module tables. Choose a different name or --table.`,
		);
	}
}

function webViewsDirectory(pluralSlug: string): string {
	return join(process.cwd(), 'resources', 'js', 'Pages', toPascalCase(pluralSlug));
}

export {
	assertUnreservedTableName,
	ensureDirectory,
	migrationDirectory,
	moduleDirectory,
	RLS_MODULE_TABLE_PREFIX,
	scaffoldChoices,
	tableCreationGuard,
	nextMigrationTimestamp,
	timestampForFilename,
	toCamelCase,
	toKebabCase,
	toPascalCase,
	webViewsDirectory,
};
