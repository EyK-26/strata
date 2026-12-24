import { access } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { assertRequestable, declaredFields, takeOption } from './declaredFields.ts';
import { NAME_FIELD } from './fields.ts';
import { printInverseRelations } from './inverseRelations.ts';
import { applyModuleFields } from './moduleFields.ts';
import { moduleTable, renderModuleScaffold } from './renderModule';
import { renderRlsModuleScaffold, rlsModuleTable } from './renderRlsModule';
import { renderTableMigration } from './renderTableMigration';
import { appRelativePath, scaffoldArguments, writeScaffoldFiles } from './scaffoldFile';
import {
	assertUnreservedTableName,
	migrationDirectory,
	moduleDirectory,
	nextMigrationTimestamp,
	scaffoldChoices,
	tableCreationGuard,
	toCamelCase,
	toKebabCase,
	toPascalCase,
	webViewsDirectory,
} from './utils';

function moduleFiles(directory: string, files: ReadonlyMap<string, string>, label = 'Module file') {
	return Array.from(files, ([name, content]) => ({
		segments: relative(process.cwd(), join(directory, name)).split(sep),
		content,
		label,
	}));
}

async function makeModuleCommand(...input: string[]): Promise<void> {
	const { value: fieldList, rest: args } = takeOption(input, '--fields');

	const parsed = scaffoldArguments('make:module', args, ['--web', '--with-web', '--rls']);

	if (!parsed) {
		return;
	}

	const withWeb = args.includes('--web') || args.includes('--with-web');

	const [name] = parsed;

	const moduleSlug = toKebabCase(name);

	const moduleName = toPascalCase(name);

	const moduleIdentifier = toCamelCase(name);

	const choices = await scaffoldChoices();

	const withRls = choices?.tenancy === 'rls';

	if (withWeb && choices?.views === false) {
		throw new Error(
			'make:module --with-web requires a configured server view renderer. This app disabled views; use make:module without --with-web or configure views first.',
		);
	}

	if (args.includes('--rls') && !withRls) {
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

	const ownTable = withRls ? rlsModuleTable(moduleSlug) : moduleTable(moduleSlug);

	const declared =
		fieldList === undefined
			? undefined
			: await declaredFields(fieldList, {
					className: moduleName,
					segments: [
						...relative(process.cwd(), directory).split(sep),
						'models',
						`${moduleName}.ts`,
					],
					table: ownTable,
					key: 'id',
					keyType: 'number',
					tenant: withRls,
				});

	const fields = declared ?? [NAME_FIELD];

	assertRequestable(fields, 'make:module');

	const directorySegments = relative(process.cwd(), directory).split(sep);

	const options = {
		moduleSlug,
		moduleName,
		moduleIdentifier,
		withWeb,
	};

	if (withRls) {
		const migrationName = `${nextMigrationTimestamp(migrationDirectory())}_create_${moduleSlug.replaceAll('-', '_')}`;

		const { files, migration, webFiles, viewFiles, collection, table } = renderRlsModuleScaffold(
			options,
			migrationName,
			fields,
		);

		if (declared) {
			applyModuleFields(files, viewFiles, {
				moduleName,
				directory: directorySegments,
				table,
				fields: declared,
				rls: true,
			});
		}

		const migrationFile = join(migrationDirectory(), `${migrationName}.ts`);

		await writeScaffoldFiles(
			[
				...moduleFiles(directory, files),
				...(withWeb ? moduleFiles(webViewsDirectory(collection), viewFiles, 'Module view') : []),
				...(withWeb ? moduleFiles(directory, webFiles) : []),
				{
					segments: relative(process.cwd(), migrationFile).split(sep),
					content: migration,
					label: 'Migration',
				},
			],
			tableCreationGuard(table, migrationName),
		);
		console.log(`Created RLS module scaffold in: ${appRelativePath(directory)}/`);
		console.log(`Created migration: ${appRelativePath(migrationFile)}`);
		printInverseRelations(
			moduleName,
			[...directorySegments, 'models', `${moduleName}.ts`],
			declared,
		);
		console.log(
			'The module registers its model and grants its abilities to workspace administrators and owners in index.ts.',
		);
		console.log(
			'Review the migration and implement the resource policy; it denies every action until you do.',
		);

		return;
	}

	const { files, webFiles, viewFiles, pluralSlug, tableName } = renderModuleScaffold(options);

	assertUnreservedTableName(tableName, 'make:module in a non-RLS app');

	if (declared) {
		applyModuleFields(files, viewFiles, {
			moduleName,
			directory: directorySegments,
			table: tableName,
			fields: declared,
			rls: false,
		});
	}

	const createdViewsDirectory = withWeb ? webViewsDirectory(pluralSlug) : undefined;

	const migrationName = `${nextMigrationTimestamp(migrationDirectory())}_create_${tableName}`;

	const migrationFile = join(migrationDirectory(), `${migrationName}.ts`);

	await writeScaffoldFiles(
		[
			...moduleFiles(directory, files),
			...(createdViewsDirectory
				? moduleFiles(createdViewsDirectory, viewFiles, 'Module view')
				: []),
			...(withWeb ? moduleFiles(directory, webFiles) : []),
			{
				segments: relative(process.cwd(), migrationFile).split(sep),
				content: renderTableMigration({
					name: migrationName,
					table: tableName,
					key: 'id',
					keyType: 'serial',
					fields,
				}),
				label: 'Migration',
			},
		],
		tableCreationGuard(tableName, migrationName),
	);
	console.log(`Created module scaffold in: ${appRelativePath(directory)}/`);

	if (createdViewsDirectory) {
		console.log(`Created web view scaffold in: ${appRelativePath(createdViewsDirectory)}/`);
		console.log(`API routes use API_PREFIX (default /api/v1); HTML collection: /${pluralSlug}`);
	}

	console.log(`Module will be auto-discovered from the app modules directory (${moduleSlug}/)`);
	console.log(
		`The module registers ${moduleName} and grants administrators ${pluralSlug}:list, :view, :create, :update and :delete in index.ts. Access is denied until you implement ${moduleName}Policy.`,
	);
	console.log(`Created migration: ${appRelativePath(migrationFile)}`);
	printInverseRelations(moduleName, [...directorySegments, 'models', `${moduleName}.ts`], declared);
	console.log(
		`Review the migration, then run bun strata migrate. Its rollback refuses while ${tableName} holds rows.`,
	);
}

export { makeModuleCommand };
