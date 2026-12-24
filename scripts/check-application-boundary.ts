#!/usr/bin/env bun

/** Application ownership and its private journal stay independent of adapters. */
import { readFile } from 'node:fs/promises';
import { posix, resolve } from 'node:path';

import { createScanner, SyntaxKind, tokenIsIdentifierOrKeyword } from 'typescript/ast';

const RUNTIME_PATH = 'src/core/runtime/application.ts';

const CONTRACT_PATH = 'src/core/contracts/application.ts';

const PATH = (module: string) => posix.normalize(`src/core/${module}.ts`);

// Modules are classified explicitly: a new file never inherits permission from its directory.
// Value and erased-type dependencies describe responsibilities, not individual import statements.
const layerModules: Readonly<Record<string, readonly string[]>> = {
	token: ['contracts/token'],
	services: ['contracts/services'],
	handlerScope: ['contracts/handlerScope'],
	applicationTypes: ['contracts/application'],
	persistenceTypes: ['contracts/persistence'],
	serviceTokens: ['contracts/serviceTokens'],
	applicationOwner: ['runtime/application'],
	modelScope: ['runtime/modelScope'],
	applicationDefinition: ['runtime/applicationDefinition'],
	serviceGraph: ['runtime/serviceGraph'],
	lifecycle: ['runtime/applicationPromises', 'runtime/resourceJournal', 'runtime/executionTasks'],
	executionSnapshot: ['runtime/executionContext'],
	configSnapshot: ['config/configSnapshot'],
	configValidation: ['config/applicationConfig'],
	cacheFactory: ['cache/createCacheStore'],
	cacheRepository: ['cache/repository'],
	cacheProvider: ['../bootstrap/bindings/cache'],
	cachedResponse: ['../bootstrap/cachedJson'],
	conditionalResponse: ['http/conditionalResponse'],
	persistenceBinding: ['database/bindings'],
	poolManager: ['database/manager'],
	sessionFactory: ['database/sessionFactory'],
	queryDiagnostics: ['database/queryDiagnostics'],
	transactionOpening: ['database/transactionOpening'],
	transactionSession: ['database/transactionSession'],
	persistenceTypesPort: ['database/session', 'database/driverPorts'],
	sqlTypes: ['database/table', 'database/types', 'database/keyset'],
	queryExpressions: ['database/queryExpression'],
	sqlCompiler: [
		'database/fullText',
		'database/query',
		'database/querySql',
		'database/queryMembership',
		'database/queryWhere',
		'database/queryClauses',
		'database/querySelect',
		'database/queryWrite',
		'database/relationQueries',
		'database/whereBuilder',
		'database/pluck',
	],
	postgresPool: ['database/rawPostgres'],
	nativeTransactions: ['database/nativeTransactions'],
	nativeDriver: ['database/postgresNative'],
	postgresCodes: ['database/postgresCodes'],
	metricsIdentity: ['database/acquisitionMetrics'],
	persistenceErrors: ['database/errors'],
	httpErrors: ['errors/http'],
	databaseHttp: ['http/databaseError'],
	authPolicy: ['auth/policy'],
	authOutcome: ['auth/authOutcome'],
	authReader: ['auth/authReader'],
	authGuards: ['auth/guard', 'auth/guardResolution'],
	authDirectory: ['contracts/authUserDirectory'],
	definitionSnapshot: ['database/definitionSnapshot'],
	ormDefinitions: ['database/definitions'],
	modelRegistry: ['database/modelRegistry'],
	scopedPolicy: ['tenant/scopedDatabasePolicy'],
	ormIdentity: ['database/ormInternal'],
	ormRuntime: ['database/ormRuntime'],
	modelAuthoring: ['database/modelAuthoring'],
	modelTypes: ['database/modelAccess', 'database/modelSerialization'],
	modelOperations: [
		'database/modelFacade',
		'database/modelDeclaration',
		'database/modelPersistence',
		'database/modelEagerLoaders',
		'database/modelRelationBuilders',
		'database/modelQuery',
		'database/modelObservers',
	],
	tableOperations: [
		'database/aggregateValues',

		'database/tablePorts',
		'database/relationPlan',
		'database/tableReads',
		'database/tableWrites',
		'database/tableAggregates',
		'database/tableRelationLoaders',
		'database/tableQuery',
	],
	relations: [
		'database/relations/shared',
		'database/relations/hasMany',
		'database/relations/hasOne',
		'database/relations/belongsTo',
		'database/relations/belongsToMany',
		'database/relations/morphMany',
		'database/relations/morphOne',
		'database/relations/morphTo',
		'database/relations/hasManyThrough',
	],
	modelLoader: ['database/modelRelationLoader'],
	modelAttributes: ['database/modelAttributes'],
	password: ['auth/password'],
	querySnapshot: ['database/queryPlanSnapshot'],
	modelLeaves: ['database/relationships', 'database/inflection'],
	eventBus: ['events/eventBusClass'],
	pagination: ['pagination/index'],
	provider: ['contracts/provider'],
	viewToken: ['view/tokens'],
	cacheToken: ['cache/tokens'],
	databaseToken: ['database/tokens'],
	modelClass: ['database/model'],
	container: ['contracts/container'],
	executionContextToken: ['contracts/executionContext'],
	executionOperationsToken: ['contracts/executionOperations'],
	executionOwnershipToken: ['contracts/executionOwnership'],
	dialect: ['database/sqlDialects'],
	transactionSql: ['database/transactionSql'],
	hydration: ['database/modelHydration'],
	abilityScope: ['auth/tokenAbilityScope'],
	relationTypes: ['database/modelRelationTypes'],
};

// These dependency surfaces are outside this gate's migrated source set. Listing a surface
// does not admit it as a checked source or grant access to its directory siblings.
const layerPorts: Readonly<Record<string, readonly string[]>> = {
	viewPorts: ['view/viewRenderer', 'view/viewEngine', 'view/webErrorView'],
	adapterTypes: ['../types/services', '../bootstrap/contracts'],
	cacheTags: ['cache/taggedCache'],
	cacheStoreTypes: ['cache/store'],
	cacheBackends: [
		'cache/redisCacheStore',
		'cache/scopedCacheStore',
		'cache/simpleCache',
		'cache/simpleCacheStore',
		'cache/tenantCacheScope',
	],
	configSchema: ['config/envSchema'],
	etag: ['http/etag'],
	authAsyncContext: ['runtime/asyncContextStore'],
	authContext: ['auth/authContext'],
	guardSupport: ['http/statelessAuth', 'security/timingSafeCompare', 'auth/requireAuthCapability'],
	authState: ['auth/accountState'],
	servicePorts: [
		'logging/logger',
		'metrics/prometheus',
		'auth/abilityChecker',
		'mail/mailer',
		'storage/storage',
		'tracing/otel',
		'queue/index',
		'queue/queueServices',
		'http/throttleMiddleware',
		'tenant/tenantMiddleware',
	],
};

const layerDependencies: Readonly<
	Record<string, { values: readonly string[]; types: readonly string[] }>
> = {
	services: { values: ['token'], types: ['applicationTypes'] },
	handlerScope: { values: ['token'], types: ['applicationTypes', 'services'] },
	applicationTypes: { values: [], types: ['token', 'services'] },
	persistenceTypes: { values: [], types: ['applicationTypes', 'persistenceTypesPort'] },
	serviceTokens: {
		values: ['token', 'cacheToken'],
		types: ['servicePorts', 'authReader', 'authPolicy', 'eventBus', 'authDirectory', 'container'],
	},
	modelScope: { values: ['lifecycle'], types: ['persistenceTypes'] },
	applicationOwner: {
		values: [
			'modelScope',
			'container',
			'provider',
			'services',
			'handlerScope',
			'executionContextToken',
			'executionOperationsToken',
			'executionOwnershipToken',
			'applicationDefinition',
			'lifecycle',
			'executionSnapshot',
		],
		types: ['applicationTypes', 'token'],
	},
	applicationDefinition: {
		values: ['configSnapshot', 'serviceGraph'],
		types: ['applicationTypes'],
	},
	serviceGraph: {
		values: [
			'token',
			'services',
			'executionContextToken',
			'executionOperationsToken',
			'executionOwnershipToken',
		],
		types: ['container', 'applicationTypes', 'lifecycle'],
	},
	lifecycle: {
		values: [],
		types: ['applicationTypes', 'executionOperationsToken', 'executionOwnershipToken'],
	},
	executionSnapshot: { values: ['configSnapshot'], types: ['applicationTypes'] },
	configSnapshot: { values: [], types: ['applicationTypes'] },
	configValidation: { values: ['configSnapshot', 'configSchema'], types: ['applicationTypes'] },
	cacheFactory: {
		values: ['cacheBackends', 'configSnapshot', 'configSchema'],
		types: ['cacheStoreTypes'],
	},
	cacheRepository: {
		values: ['cacheTags'],
		types: ['cacheStoreTypes', 'adapterTypes', 'executionOperationsToken'],
	},
	cacheProvider: {
		values: [
			'services',
			'executionOperationsToken',
			'cacheToken',
			'cacheFactory',
			'cacheRepository',
		],
		types: ['applicationOwner'],
	},
	cachedResponse: {
		values: ['conditionalResponse', 'serviceTokens'],
		types: ['adapterTypes', 'cacheToken'],
	},
	conditionalResponse: { values: ['etag'], types: [] },
	persistenceBinding: {
		values: [
			'executionContextToken',
			'executionOperationsToken',
			'executionOwnershipToken',
			'services',
			'token',
			'configSnapshot',
			'persistenceErrors',
			'poolManager',
			'ormIdentity',
			'modelRegistry',
			'postgresPool',
			'sessionFactory',
			'databaseToken',
		],
		types: ['applicationTypes', 'persistenceTypesPort'],
	},
	poolManager: {
		values: ['persistenceErrors', 'handlerScope'],
		types: ['persistenceTypesPort', 'ormIdentity'],
	},
	queryDiagnostics: { values: [], types: [] },
	transactionOpening: { values: [], types: ['persistenceTypesPort'] },
	sessionFactory: {
		values: [
			'queryDiagnostics',
			'transactionOpening',
			'persistenceErrors',
			'handlerScope',
			'transactionSession',
			'modelRegistry',
		],
		types: [
			'applicationTypes',
			'executionOperationsToken',
			'executionOwnershipToken',
			'persistenceTypesPort',
			'poolManager',
		],
	},
	transactionSession: {
		values: ['queryDiagnostics', 'transactionSql', 'persistenceErrors', 'ormIdentity'],
		types: [
			'applicationTypes',
			'executionOperationsToken',
			'executionOwnershipToken',
			'persistenceTypesPort',
			'dialect',
			'modelRegistry',
		],
	},
	persistenceTypesPort: {
		values: [],
		types: [
			'persistenceTypesPort',
			'dialect',
			'transactionSession',
			'modelRegistry',
			'applicationTypes',
			'metricsIdentity',
			'ormDefinitions',
			'modelAuthoring',
			'token',
		],
	},
	sqlTypes: {
		values: ['queryExpressions', 'definitionSnapshot'],
		types: ['sqlTypes', 'sqlCompiler', 'pagination'],
	},
	queryExpressions: { values: ['querySnapshot', 'persistenceErrors'], types: ['sqlTypes'] },
	sqlCompiler: {
		values: ['sqlCompiler', 'ormIdentity', 'queryExpressions', 'persistenceErrors'],
		types: ['dialect', 'sqlTypes'],
	},
	postgresPool: {
		values: ['metricsIdentity', 'nativeTransactions', 'nativeDriver', 'dialect'],
		types: ['applicationTypes', 'persistenceTypesPort'],
	},
	nativeDriver: { values: ['postgresCodes'], types: [] },
	nativeTransactions: { values: ['transactionSql'], types: ['persistenceTypesPort'] },
	httpErrors: { values: ['authOutcome', 'authPolicy', 'persistenceErrors'], types: [] },
	databaseHttp: { values: ['persistenceErrors', 'httpErrors'], types: [] },
	authOutcome: { values: ['authDirectory', 'authState'], types: ['authContext'] },
	authReader: { values: ['authOutcome', 'authAsyncContext', 'authContext'], types: [] },
	authGuards: {
		values: [
			'authOutcome',
			'guardSupport',
			'authState',
			'authContext',
			'authGuards',
			'abilityScope',
		],
		types: ['authDirectory'],
	},
	authDirectory: { values: [], types: ['authContext'] },
	definitionSnapshot: { values: [], types: ['sqlTypes'] },
	ormDefinitions: {
		values: ['token', 'definitionSnapshot'],
		types: [
			'applicationTypes',
			'persistenceTypes',
			'services',
			'pagination',
			'tableOperations',
			'persistenceTypesPort',
			'modelClass',
			'modelAuthoring',
			'modelAttributes',
			'modelOperations',
			'relations',
			'dialect',
			'sqlTypes',
			'transactionSession',
		],
	},
	modelRegistry: {
		values: [
			'definitionSnapshot',
			'services',
			'token',
			'ormDefinitions',
			'ormIdentity',
			'ormRuntime',
			'eventBus',
			'scopedPolicy',
		],
		types: [
			'sqlTypes',
			'modelAuthoring',
			'applicationTypes',
			'executionOwnershipToken',
			'persistenceTypesPort',
			'transactionSession',
		],
	},
	scopedPolicy: {
		values: ['ormIdentity', 'transactionOpening'],
		types: [
			'applicationTypes',
			'executionOwnershipToken',
			'persistenceTypes',
			'persistenceTypesPort',
		],
	},
	ormIdentity: {
		values: ['hydration', 'token', 'persistenceErrors', 'modelScope'],
		types: [
			'executionOwnershipToken',
			'tableOperations',
			'ormDefinitions',
			'persistenceTypesPort',
			'modelClass',
			'modelAuthoring',
			'transactionSession',
		],
	},
	ormRuntime: {
		values: ['tableOperations', 'modelClass', 'modelAuthoring'],
		types: ['relationTypes'],
	},
	modelAuthoring: {
		values: ['ormDefinitions', 'ormRuntime', 'definitionSnapshot'],
		types: ['token', 'tableOperations', 'modelAttributes', 'sqlTypes', 'modelClass'],
	},
	modelTypes: {
		values: [],
		types: [
			'ormDefinitions',
			'tableOperations',
			'modelClass',
			'modelAttributes',
			'modelOperations',
		],
	},
	modelOperations: {
		values: [
			'queryExpressions',
			'persistenceErrors',
			'ormIdentity',
			'modelClass',
			'modelTypes',
			'modelAttributes',
			'modelOperations',
			'querySnapshot',
			'ormDefinitions',
			'tableOperations',
			'modelAuthoring',
			'sqlCompiler',
			'relations',
			'modelLeaves',
			'modelLoader',
		],
		types: ['pagination', 'relationTypes', 'sqlTypes', 'token'],
	},
	tableOperations: {
		values: [
			'queryExpressions',
			'persistenceErrors',
			'sqlCompiler',
			'ormIdentity',
			'querySnapshot',
			'tableOperations',
			'pagination',
			'sqlTypes',
			'modelLeaves',
		],
		types: ['ormDefinitions', 'dialect'],
	},
	relations: {
		values: [
			'queryDiagnostics',
			'tableOperations',
			'ormIdentity',
			'sqlCompiler',
			'querySnapshot',
			'modelClass',
			'modelTypes',
			'relations',
			'persistenceErrors',
		],
		types: ['dialect', 'sqlTypes', 'modelLeaves', 'ormDefinitions'],
	},
	modelLoader: {
		values: ['modelClass', 'relations', 'tableOperations', 'modelTypes'],
		types: [],
	},
	modelAttributes: { values: ['password'], types: [] },
	querySnapshot: { values: ['ormDefinitions'], types: [] },
	provider: { values: [], types: ['applicationTypes', 'services'] },
	viewToken: { values: ['token'], types: ['viewPorts'] },
	cacheToken: { values: ['token'], types: ['adapterTypes', 'cacheRepository'] },
	databaseToken: { values: ['token'], types: ['poolManager', 'persistenceTypesPort'] },
	modelClass: {
		values: [
			'queryDiagnostics',
			'queryExpressions',
			'ormDefinitions',
			'ormIdentity',
			'modelTypes',
			'modelAttributes',
			'modelAuthoring',
			'modelOperations',
			'querySnapshot',
			'relations',
		],
		types: ['tableOperations', 'relationTypes', 'modelLeaves', 'sqlTypes', 'persistenceTypesPort'],
	},
	container: { values: ['token', 'services'], types: [] },
	executionContextToken: { values: ['token'], types: ['applicationTypes'] },
	executionOperationsToken: { values: ['token'], types: [] },
	executionOwnershipToken: {
		values: ['token', 'handlerScope'],
		types: ['applicationTypes', 'services'],
	},
	transactionSql: { values: [], types: ['persistenceTypesPort'] },
	relationTypes: {
		values: [],
		types: [
			'ormDefinitions',
			'modelClass',
			'modelAuthoring',
			'modelOperations',
			'relations',
			'sqlTypes',
		],
	},
};

const neutralFiles = new Set(Object.values(layerModules).flat().map(PATH));

const layerByFile = new Map(
	Object.entries({ ...layerModules, ...layerPorts }).flatMap(([layer, modules]) =>
		modules.map((module) => [PATH(module), layer] as const),
	),
);

const canonicalValues = new Set(
	[
		'auth/authOutcome',
		'auth/policy',
		'contracts/authUserDirectory',
		'database/definitions',
		'contracts/token',
		'contracts/container',
		'contracts/services',
		'contracts/executionContext',
		'contracts/executionOperations',
		'contracts/executionOwnership',
		'database/tokens',
		'database/errors',
		'database/acquisitionMetrics',
		'errors/http',
		'contracts/serviceTokens',
		'cache/tokens',
		'config/applicationConfig',
		'view/tokens',
	].map(PATH),
);

const AMBIENT_CAPABILITIES = new Set([
	'process',
	'globalThis',
	'global',
	'Bun',
	'Deno',
	'fetch',
	'Worker',
	'SharedWorker',
	'WebSocket',
	'WebSocketStream',
	'XMLHttpRequest',
	'EventSource',
	'BroadcastChannel',
	'MessageChannel',
	'navigator',
	'window',
	'document',
	'self',
	'require',
	'module',
	'exports',
	'eval',
	'Function',
	'resolveApplicationAuth',
	'resolveApplicationCache',
	'resolveApplicationConfig',
	'resolveApplicationDependencies',
	'resolveApplicationEventBus',
	'resolveApplicationPolicyGate',
	'resolveApplicationQueue',
	'setActiveApplicationContext',
	'registerDefaultDatabasePool',
	'getDefaultDatabasePool',
	'getDefaultDatabaseQuery',
	'getActiveDatabaseConnection',
	'getDatabaseConnection',
	'setDatabaseConnection',
	'currentSqlDialect',
	'overrideSqlDialect',
	'withConnection',
	'isEtagEnabled',
]);

interface BoundaryDiagnostic {
	file: string;
	line: number;
	column: number;
	rule: 'syntax' | 'dependency' | 'contract-value' | 'ambient-capability';
	message: string;
}

interface ApplicationBoundarySources {
	runtime: string;
	contract: string;
	modules?: Readonly<Record<string, string>>;
}

interface Token {
	kind: SyntaxKind;
	text: string;
	value: string;
	start: number;
}

function tokensOf(source: string): Token[] {
	const scanner = createScanner(true, undefined, source);

	const tokens: Token[] = [];

	const templates: number[] = [];

	let previousEnd = -1;

	for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
		const top = templates.length - 1;

		if (kind === SyntaxKind.CloseBraceToken && top >= 0) {
			if (templates[top] === 0) {
				kind = scanner.reScanTemplateToken(false);

				if (kind === SyntaxKind.TemplateTail) {
					templates.pop();
				}
			} else {
				templates[top] = (templates[top] ?? 0) - 1;
			}
		} else if (kind === SyntaxKind.OpenBraceToken && top >= 0) {
			templates[top] = (templates[top] ?? 0) + 1;
		}

		if (kind === SyntaxKind.TemplateHead) {
			templates.push(0);
		}

		const end = scanner.getTokenEnd();

		if (end <= previousEnd) {
			throw new Error('Boundary scanner did not advance.');
		}

		previousEnd = end;
		tokens.push({
			kind,
			text: scanner.getTokenText(),
			value: scanner.getTokenValue(),
			start: scanner.getTokenStart(),
		});
	}

	return tokens;
}

interface DependencyEdge {
	path: string;
	typeOnly: boolean;
	exactEqualityImport?: boolean;
}

function dependencyEdge(tokens: Token[], index: number): DependencyEdge | undefined {
	const typeOnly = tokens[index + 1]?.text === 'type';

	let cursor = index + (typeOnly ? 2 : 1);

	const clause: Token[] = [];

	while (cursor < tokens.length && tokens[cursor]?.text !== 'from') {
		const token = tokens[cursor];

		if (
			!token ||
			!(tokenIsIdentifierOrKeyword(token.kind) || ['{', '}', ',', '*'].includes(token.text))
		) {
			return undefined;
		}

		clause.push(token);
		cursor++;
	}

	const specifier = tokens[cursor + 1];

	if (
		!clause.length ||
		specifier?.kind !== SyntaxKind.StringLiteral ||
		['with', 'assert'].includes(tokens[cursor + 2]?.text ?? '')
	) {
		return undefined;
	}

	return {
		path: specifier.value,
		typeOnly,
		exactEqualityImport:
			tokens[index]?.text === 'import' &&
			!typeOnly &&
			/^\{ isDeepStrictEqual (?:, )?\}$/.test(clause.map((token) => token.text).join(' ')),
	};
}

const privateAliases: Readonly<Record<string, string>> = {
	'#strata-orm-internal': PATH('database/ormInternal'),
	'#strata-orm-runtime': PATH('database/ormRuntime'),
};

// Layer membership cannot grant a new importer access to private ownership identities.
const privateIdentityOwners: Readonly<Record<string, readonly string[]>> = {
	[PATH('database/ormInternal')]: [
		'database/bindings',
		'database/transactionSession',
		'database/querySql',
		'database/modelRegistry',
		'tenant/scopedDatabasePolicy',

		'database/tablePorts',
		'database/tableWrites',
		'database/model',
		'database/modelObservers',
		'database/modelFacade',
		'database/modelDeclaration',
		'database/modelPersistence',
		'database/modelEagerLoaders',
		'database/modelRelationBuilders',
		'database/modelQuery',
		'database/relations/shared',
		'database/relations/hasMany',
		'database/relations/hasOne',
		'database/relations/belongsTo',
		'database/relations/belongsToMany',
		'database/relations/morphMany',
		'database/relations/morphOne',
		'database/relations/morphTo',
		'database/relations/hasManyThrough',
		'database/tableQuery',
	].map(PATH),
	[PATH('database/ormRuntime')]: ['database/modelRegistry', 'database/modelAuthoring'].map(PATH),
};

function resolveEdge(file: string, edge: string): string | undefined {
	if (Object.hasOwn(privateAliases, edge)) {
		return privateAliases[edge];
	}

	if (edge.startsWith('@getstrata/core/')) {
		return PATH(edge.slice('@getstrata/core/'.length).replace(/\.ts$/, ''));
	}

	if (edge.startsWith('.')) {
		const path = posix.normalize(posix.join(posix.dirname(file), edge));

		return path.endsWith('.ts') ? path : `${path}.ts`;
	}

	return undefined;
}

function allows(file: string, edge: DependencyEdge): boolean {
	// Only the execution owners and their private scope stores propagate context.
	if (
		[
			RUNTIME_PATH,
			PATH('runtime/modelScope'),
			PATH('database/transactionSession'),
			PATH('database/queryDiagnostics'),
			PATH('database/ormInternal'),
		].includes(file) &&
		edge.path === 'node:async_hooks'
	) {
		return true;
	}

	const nativeEdges: Readonly<Record<string, readonly string[]>> = {
		[PATH('database/postgresNative')]: ['bun'],
		[PATH('database/rawPostgres')]: edge.typeOnly ? ['bun'] : [],
	};

	if (nativeEdges[file]?.includes(edge.path)) {
		return true;
	}

	if (
		[
			PATH('database/modelRegistry'),
			PATH('database/modelFacade'),
			PATH('database/modelAttributes'),
			PATH('database/model'),
		].includes(file) &&
		edge.path === 'node:util'
	) {
		return true;
	}

	if (file === PATH('database/tableWrites') && edge.path === 'node:util') {
		return edge.exactEqualityImport === true;
	}

	const rules = layerDependencies[layerByFile.get(file) ?? ''];

	const target = resolveEdge(file, edge.path);

	if (!neutralFiles.has(file) || !rules || !target) {
		return false;
	}

	const allowed = edge.typeOnly ? [...rules.types, ...rules.values] : rules.values;

	if (!allowed.includes(layerByFile.get(target) ?? '')) {
		return false;
	}

	if (
		!edge.typeOnly &&
		Object.values(privateAliases).includes(target) &&
		(!Object.hasOwn(privateAliases, edge.path) || !privateIdentityOwners[target]?.includes(file))
	) {
		return false;
	}

	// Pure public identity artifacts must stay external even when the owner is bundled.
	return edge.typeOnly || !canonicalValues.has(target) || edge.path.startsWith('@getstrata/core/');
}

function checkApplicationBoundary(sources: ApplicationBoundarySources): BoundaryDiagnostic[] {
	const diagnostics: BoundaryDiagnostic[] = [];

	const transpiler = new Bun.Transpiler({ loader: 'ts', target: 'bun' });

	for (const [file, source] of [
		[RUNTIME_PATH, sources.runtime],
		[CONTRACT_PATH, sources.contract],
		...Object.entries(sources.modules ?? {}),
	] as const) {
		const report = (start: number, rule: BoundaryDiagnostic['rule'], message: string): void => {
			const prefix = source.slice(0, start).split('\n');

			diagnostics.push({
				file,
				line: prefix.length,
				column: (prefix.at(-1)?.length ?? 0) + 1,
				rule,
				message,
			});
		};

		let executableImports: readonly { path: string; kind: string }[] = [];

		try {
			const emitted = transpiler.transformSync(source);

			executableImports = transpiler.scan(source).imports;
			// Bun validates syntax and scans executable imports, including require and dynamic import.
			for (const edge of executableImports) {
				if (!(
					edge.kind === 'import-statement' &&
					(allows(file, { path: edge.path, typeOnly: false }) ||
						// Bun only reports the path. The source scan below checks the named import.
						(file === PATH('database/tableWrites') && edge.path === 'node:util'))
				)) {
					report(
						0,
						'dependency',
						`Executable dependency '${edge.path}' (${edge.kind}) is outside the neutral layer graph.`,
					);
				}
			}

			if (file === CONTRACT_PATH && emitted.trim()) {
				report(
					0,
					'contract-value',
					'Application contracts must erase completely; executable code is forbidden.',
				);
			}
		} catch (error) {
			report(0, 'syntax', `Cannot parse application source: ${String(error)}`);
			continue;
		}

		if (!neutralFiles.has(file)) {
			report(0, 'dependency', 'No neutral layer classification exists for this module.');
			continue;
		}

		let tokens: Token[];

		try {
			tokens = tokensOf(source);
		} catch (error) {
			report(0, 'syntax', `Cannot scan application source: ${String(error)}`);
			continue;
		}
		for (let index = 0; index < tokens.length; index++) {
			const token = tokens[index];

			if (!token) {
				continue;
			}

			const previous = tokens[index - 1]?.text;

			const next = tokens[index + 1]?.text;

			const propertyAccess = previous === '.' || previous === '?.';

			if (token.text === 'import' && !propertyAccess) {
				const edge = dependencyEdge(tokens, index);

				const specifier = tokens[index + 2];

				const erasedTypeImport =
					next === '(' &&
					specifier?.kind === SyntaxKind.StringLiteral &&
					tokens[index + 3]?.text === ')' &&
					allows(file, { path: specifier.value, typeOnly: true }) &&
					!executableImports.some(
						(item) => item.path === specifier.value && item.kind === 'dynamic-import',
					);

				if (!erasedTypeImport && (!edge || !allows(file, edge))) {
					report(
						token.start,
						file === CONTRACT_PATH ? 'contract-value' : 'dependency',
						"Import is outside this layer's value/type dependency rules.",
					);
				}
			}

			if (token.text === 'export' && !propertyAccess) {
				// A dependency reexport has 'from' before the next declaration/semicolon.
				let cursor = index + (next === 'type' ? 2 : 1);

				if (['*', '{'].includes(tokens[cursor]?.text ?? '')) {
					while (
						cursor < tokens.length &&
						![';', 'from', 'export'].includes(tokens[cursor]?.text ?? '')
					) {
						cursor++;
					}

					if (
						tokens[cursor]?.text === 'from' &&
						!allows(file, dependencyEdge(tokens, index) ?? { path: '', typeOnly: false })
					) {
						report(
							token.start,
							file === CONTRACT_PATH ? 'contract-value' : 'dependency',
							'Only erased contract type reexports are allowed.',
						);
					}
				}
			}

			if (token.text === 'Symbol' && next === '.' && tokens[index + 2]?.text === 'for') {
				report(
					token.start,
					'ambient-capability',
					'Global Symbol.for identity registries are forbidden in neutral modules.',
				);
			}

			// No scope analysis: banned names cannot be local bindings either. Labels/member names
			// are inert; shorthand/computed values are checked. Strings/comments are scanner tokens.
			const inertLabel = next === ':' && ['{', ',', ';', 'readonly'].includes(previous ?? '');

			// Password primitives are the sole Bun capability in this dependency-free leaf.
			// Require the complete direct call: no aliases, computed members, or object escape.
			const passwordCall =
				file === PATH('auth/password') &&
				token.text === 'Bun' &&
				!propertyAccess &&
				next === '.' &&
				tokens[index + 2]?.text === 'password' &&
				tokens[index + 3]?.text === '.' &&
				['hash', 'verify'].includes(tokens[index + 4]?.text ?? '') &&
				tokens[index + 5]?.text === '(' &&
				previous !== 'new';

			if (
				!passwordCall &&
				tokenIsIdentifierOrKeyword(token.kind) &&
				AMBIENT_CAPABILITIES.has(token.value) &&
				!propertyAccess &&
				!inertLabel
			) {
				report(
					token.start,
					'ambient-capability',
					`Ambient capability '${token.value}' is forbidden.`,
				);
			}

			if (
				file === CONTRACT_PATH &&
				!propertyAccess &&
				['const', 'let', 'var', 'function', 'class', 'enum', 'namespace', 'declare'].includes(
					token.text,
				)
			) {
				report(
					token.start,
					'contract-value',
					'The contract permits only type/interface declarations and local type exports.',
				);
			}

			if (
				file === CONTRACT_PATH &&
				token.text === 'export' &&
				!['type', 'interface'].includes(next ?? '')
			) {
				report(token.start, 'contract-value', 'Contract exports must explicitly be type-only.');
			}
		}
	}

	return diagnostics;
}

async function checkApplicationBoundaryFiles(root: string): Promise<BoundaryDiagnostic[]> {
	const entries = await Promise.all(
		Array.from(neutralFiles).map(
			async (file) => [file, await readFile(resolve(root, file), 'utf8')] as const,
		),
	);

	const files = Object.fromEntries(entries);

	const runtime = files[RUNTIME_PATH] as string;

	const contract = files[CONTRACT_PATH] as string;

	delete files[RUNTIME_PATH];
	delete files[CONTRACT_PATH];

	return checkApplicationBoundary({ runtime, contract, modules: files });
}

if (import.meta.main) {
	try {
		const diagnostics = await checkApplicationBoundaryFiles(resolve(import.meta.dir, '..'));

		for (const issue of diagnostics) {
			console.error(`${issue.file}:${issue.line}:${issue.column} [${issue.rule}] ${issue.message}`);
		}

		if (diagnostics.length) {
			process.exitCode = 1;
		} else {
			console.log(
				'Application owner and migrated modules satisfy their explicit layer boundaries.',
			);
		}
	} catch (error) {
		console.error('Application boundary check could not inspect its required sources:', error);
		process.exitCode = 1;
	}
}

export type { ApplicationBoundarySources, BoundaryDiagnostic };
export { checkApplicationBoundary, checkApplicationBoundaryFiles };
