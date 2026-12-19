import { access } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { renderModuleScaffold } from './renderModule';
import { renderRlsModuleScaffold } from './renderRlsModule';
import { renderTableMigration } from './renderTableMigration';
import {
	appRelativePath,
	scaffoldArguments,
	writeScaffoldFile,
	writeScaffoldFiles,
} from './scaffoldFile';
import {
	assertUnreservedTableName,
	migrationDirectory,
	moduleDirectory,
	nextMigrationTimestamp,
	scaffoldChoices,
	toCamelCase,
	toKebabCase,
	toPascalCase,
	webViewsDirectory,
} from './utils';

async function writeModuleFiles(directory: string, files: ReadonlyMap<string, string>) {
	for (const [fileName, content] of files) {
		await writeScaffoldFile(
			relative(process.cwd(), join(directory, fileName)).split(sep),
			content,
			'Module file',
		);
	}
}

async function makeModuleCommand(...args: string[]): Promise<void> {
	const parsed = scaffoldArguments('make:module', args, ['--web', '--with-web', '--rls']);

	if (!parsed) {
		return;
	}

	const withWeb = args.includes('--web') || args.includes('--with-web');

	const withRls = args.includes('--rls');

	if (withRls && withWeb) {
		throw new Error('make:module --rls is API-only and cannot be combined with --with-web.');
	}

	const [name] = parsed;

	const moduleSlug = toKebabCase(name);

	const moduleName = toPascalCase(name);

	const moduleIdentifier = toCamelCase(name);

	if (!moduleName || !moduleIdentifier || !moduleSlug) {
		throw new Error('make:module requires a valid module name.');
	}

	const choices = await scaffoldChoices();

	if (withWeb && choices?.views === false) {
		throw new Error(
			'make:module --with-web requires a configured server view renderer. This app disabled views; use make:module without --with-web or configure views first.',
		);
	}

	if (withRls && choices?.tenancy !== 'rls') {
		throw new Error('make:module --rls requires an app configured for PostgreSQL RLS.');
	}

	if (!withRls && choices?.tenancy !== undefined && choices.tenancy !== 'none') {
		throw new Error(
			`make:module CRUD does not implement ${choices.tenancy} tenancy. Use make:model, make:controller and make:request to implement trusted tenant scoping and schema explicitly.`,
		);
	}

	const directory = await moduleDirectory(moduleSlug);

	try {
		await access(directory);
		throw new Error(`Module already exists: ${directory}`);
	} catch (error) {
		if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
			throw error;
		}
	}

	const options = {
		moduleSlug,
		moduleName,
		moduleIdentifier,
		withWeb,
	};

	if (withRls) {
		const migrationName = `${nextMigrationTimestamp(migrationDirectory())}_create_${moduleSlug.replaceAll('-', '_')}`;

		const { files, migration } = renderRlsModuleScaffold(options, migrationName);

		const migrationFile = join(migrationDirectory(), `${migrationName}.ts`);

		await writeScaffoldFiles([
			...Array.from(files, ([fileName, content]) => ({
				segments: relative(process.cwd(), join(directory, fileName)).split(sep),
				content,
				label: 'Module file',
			})),
			{
				segments: relative(process.cwd(), migrationFile).split(sep),
				content: migration,
				label: 'Migration',
			},
		]);
		console.log(`Created RLS module scaffold in: ${appRelativePath(directory)}/`);
		console.log(`Created migration: ${appRelativePath(migrationFile)}`);
		console.log(
			'The module registers its model and grants its abilities to workspace administrators and owners in index.ts.',
		);
		console.log(
			'Review the migration and implement the resource policy; it denies every action until you do.',
		);

		return;
	}

	const { files, webFiles, viewFiles, pluralSlug, tableName } = renderModuleScaffold(options);

	assertUnreservedTableName(tableName, 'make:module without --rls');

	await writeModuleFiles(directory, files);

	let createdViewsDirectory: string | undefined;

	if (withWeb) {
		const viewsDirectory = webViewsDirectory(pluralSlug);

		createdViewsDirectory = viewsDirectory;
		for (const [fileName, content] of viewFiles) {
			await writeScaffoldFile(
				relative(process.cwd(), join(viewsDirectory, fileName)).split(sep),
				content,
				'Module view',
			);
		}

		await writeModuleFiles(directory, webFiles);
	}

	console.log(`Created module scaffold in: ${appRelativePath(directory)}/`);

	if (createdViewsDirectory) {
		console.log(`Created web view scaffold in: ${appRelativePath(createdViewsDirectory)}/`);
		console.log(`API routes use API_PREFIX (default /api/v1); HTML collection: /${pluralSlug}`);
	}

	console.log(`Module will be auto-discovered from the app modules directory (${moduleSlug}/)`);
	console.log(
		`The module registers ${moduleName} and grants administrators ${pluralSlug}:list, :view, :create, :update and :delete in index.ts. Access is denied until you implement ${moduleName}Policy.`,
	);
	const migrationName = `${nextMigrationTimestamp(migrationDirectory())}_create_${tableName}`;

	const migrationFile = join(migrationDirectory(), `${migrationName}.ts`);

	await writeScaffoldFile(
		relative(process.cwd(), migrationFile).split(sep),
		renderTableMigration({
			name: migrationName,
			table: tableName,
			key: 'id',
			keyType: 'serial',
			nameColumn: true,
		}),
		'Migration',
	);
	console.log(`Created migration: ${appRelativePath(migrationFile)}`);
	console.log(
		`Review the migration, then run bun strata migrate. Its rollback refuses while ${tableName} holds rows.`,
	);
}

export { makeModuleCommand };
