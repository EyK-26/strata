import { access } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { assertRequestable, declaredFields, takeOption } from './declaredFields.ts';
import { type FieldSpec, NAME_FIELD } from './fields.ts';
import { printInverseRelations } from './inverseRelations.ts';
import { applyModuleFields } from './moduleFields.ts';
import { parentFixtures } from './relations.ts';
import { ownerEntry } from './renderFields.ts';
import { importPath as sourcePath } from './renderModel.ts';
import { moduleTable, renderModuleScaffold } from './renderModule';
import { renderResourceTest } from './renderResourceTest';
import { renderRlsModuleScaffold, rlsModuleTable } from './renderRlsModule';
import { renderTableMigration } from './renderTableMigration';
import { appRelativePath, scaffoldArguments, writeScaffoldFiles } from './scaffoldFile';
import {
	assertAccounts,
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

/** The feature test of the module's API. */
async function featureTest(options: {
	readonly moduleName: string;
	readonly directory: readonly string[];
	readonly collection: string;
	readonly table: string;
	readonly fields: readonly FieldSpec[];
	readonly rls: boolean;
	/** The collection path of the page `--web` adds. */
	readonly page?: string;
}) {
	const { moduleName, collection, fields, page } = options;

	const segments = ['tests', 'feature', `${moduleName}Module.test.ts`];

	const specifier = (file: string) => sourcePath(join(process.cwd(), ...segments), file);

	const model = join(process.cwd(), ...options.directory, 'models', `${moduleName}.ts`);

	return {
		label: 'Feature test',
		segments,
		content: renderResourceTest({
			routes: `api.${collection}`,
			table: options.table,
			model: { name: moduleName, from: specifier(model) },
			rls: options.rls,
			fields,
			parents: await parentFixtures(fields),
			web: page
				? {
						page: {
							target: `/${page}`,
							component: {
								name: `${moduleName}Index`,
								from: specifier(join(process.cwd(), 'resources', 'js', 'pages', page, 'index.tsx')),
							},
							props: '{ records: [] }',
						},
					}
				: undefined,
			specifier,
		}),
	};
}

async function makeModuleCommand(...input: string[]): Promise<void> {
	const { value: fieldList, rest: args } = takeOption(input, '--fields');

	const parsed = scaffoldArguments('make:module', args, ['--web', '--rls']);

	const withWeb = args.includes('--web');

	const [name] = parsed;

	const moduleSlug = toKebabCase(name);

	const moduleName = toPascalCase(name);

	const moduleIdentifier = toCamelCase(name);

	await assertAccounts('make:module');

	const choices = await scaffoldChoices();

	const withRls = choices?.tenancy === 'rls';

	if (withWeb && choices?.views === false) {
		throw new Error(
			'make:module --web requires a configured server view renderer. This app disabled views; use make:module without --web or configure views first.',
		);
	}

	if (args.includes('--rls') && !withRls) {
		throw new Error('make:module --rls requires an app configured for PostgreSQL RLS.');
	}

	const directory = moduleDirectory(moduleSlug);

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
		owner: ownerEntry(fields),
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
				await featureTest({
					moduleName,
					directory: directorySegments,
					collection,
					table,
					fields,
					rls: true,
					page: withWeb ? collection : undefined,
				}),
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
			'The module registers its model and grants members its API token abilities in index.ts.',
		);
		console.log(
			`Review the migration. ${moduleName}Policy allows the administrators of the workspace and refuses everyone else: change it to decide who else may act.`,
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
			await featureTest({
				moduleName,
				directory: directorySegments,
				collection: pluralSlug,
				table: tableName,
				fields,
				rls: false,
				page: withWeb ? pluralSlug : undefined,
			}),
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
		`The module registers ${moduleName} and grants members the API token abilities ${pluralSlug}:list, :view, :create, :update and :delete in index.ts. ${moduleName}Policy allows administrators and refuses everyone else: change it to decide who else may act.`,
	);
	console.log(`Created migration: ${appRelativePath(migrationFile)}`);
	printInverseRelations(moduleName, [...directorySegments, 'models', `${moduleName}.ts`], declared);
	console.log(
		`Review the migration, then run bun strata migrate. Its rollback refuses while ${tableName} holds rows.`,
	);
}

export { makeModuleCommand };
