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
async function scaffoldChoices(): Promise<{ views?: boolean; tenancy?: string } | undefined> {
	const path = join(process.cwd(), 'src', 'config', 'app.ts');

	if (!(await Bun.file(path).exists())) {
		return undefined;
	}

	const config = (await import(pathToFileURL(path).href)).default;

	return {
		tenancy: config.tenancy,
		views: config.frontend === undefined ? config.views : config.frontend === 'react',
	};
}

/** Tables named with this prefix belong to `make:module --rls`; no other generator may use it. */
const RLS_MODULE_TABLE_PREFIX = 'module_';

function assertUnreservedTableName(table: string, command: string): void {
	if (table.toLowerCase().startsWith(RLS_MODULE_TABLE_PREFIX)) {
		throw new Error(
			`${command} cannot use table ${JSON.stringify(table)}: the ${RLS_MODULE_TABLE_PREFIX} prefix is reserved for make:module --rls tables. Choose a different name or --table.`,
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
	timestampForFilename,
	toCamelCase,
	toKebabCase,
	toPascalCase,
	webViewsDirectory,
};
