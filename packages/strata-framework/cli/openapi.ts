import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { getRouteInventory } from '#bootstrap/routeCompiler';
import {
	generateOpenApiSpec,
	type OpenApiConfig,
	type OpenApiSpec,
	renderOpenApiDocument,
	renderTypeScriptSdk,
	resolveOpenApiConfig,
} from '#core/openapi/generator';
import type { OpenApiSchema, RegisteredRoute } from '#core/openapi/registeredRoute';
import { requiresSignIn, routeLabels } from '#core/openapi/routeLabels';
import { validateOpenApiSpec } from '#core/openapi/validate';

import { loadApplication } from './loadApplication.ts';
import { escapeUnprintable } from './scaffold/literals.ts';
import { textTable } from './textTable.ts';
import type { CommandInput, StrataAppConfig } from './types.ts';

type AppBootstrap = () => Promise<{ routes: object } | { inventory: readonly RegisteredRoute[] }>;

const sdkPath = 'sdk/typescript/client.ts';

async function registerAppOpenApiRoutes(
	bootstrap: AppBootstrap,
): Promise<readonly RegisteredRoute[]> {
	const app = await bootstrap();

	const registered = 'inventory' in app ? app.inventory : getRouteInventory(app.routes);

	return Object.freeze(
		// `/_strata/` is the framework's own scripts, never part of an application's API.
		registered.filter(
			({ path, record }) =>
				!path.includes('*') && !path.startsWith('/_strata/') && record?.surface !== 'web',
		),
	);
}

function createOpenApiCommand(
	bootstrap: AppBootstrap,
	config: OpenApiConfig,
	operation: (spec: OpenApiSpec, count: string) => Promise<number | undefined>,
) {
	return async (): Promise<void> => {
		const routes = await registerAppOpenApiRoutes(bootstrap);

		const spec = generateOpenApiSpec(routes, config);

		const errors = validateOpenApiSpec(spec);

		if (errors.length) {
			console.error('OpenAPI validation failed:');
			for (const error of errors) {
				console.error(`- ${error}`);
			}

			process.exitCode = 1;

			return;
		}

		const paths = Object.values(spec.paths);

		const operationCount = paths.reduce((total, methods) => total + Object.keys(methods).length, 0);

		if ((await operation(spec, `${operationCount} operations, ${paths.length} paths`)) === 1) {
			process.exitCode = 1;
		}
	};
}

async function formatOpenApiDocument(spec: OpenApiSpec): Promise<string> {
	const formatter = Bun.spawn(
		[process.execPath, 'fmt', '--no-script', '--stdin-filepath=docs/openapi.json'],
		{ stdin: new Blob([renderOpenApiDocument(spec)]), stdout: 'pipe', stderr: 'pipe' },
	);

	const [status, output, error] = await Promise.all([
		formatter.exited,
		new Response(formatter.stdout).text(),
		new Response(formatter.stderr).text(),
	]);

	if (status !== 0 || !output.trim()) {
		throw new Error(`Could not format docs/openapi.json. ${error.trim()}`);
	}

	return output;
}

function createOpenApiGenerateCommand(
	bootstrap: AppBootstrap,
	config: OpenApiConfig,
	withSdk = false,
) {
	return createOpenApiCommand(bootstrap, config, async (spec, count) => {
		const jsonPath = join(process.cwd(), 'docs/openapi.json');

		const contents = await formatOpenApiDocument(spec);

		await mkdir(dirname(jsonPath), { recursive: true });

		if (withSdk) {
			await mkdir(dirname(sdkPath), { recursive: true });
			await writeFile(sdkPath, renderTypeScriptSdk(spec), 'utf8');
		}

		await writeFile(jsonPath, contents, 'utf8');

		console.log(`OpenAPI spec written to ${jsonPath} (${count}).`);

		if (withSdk) {
			console.log(`TypeScript SDK written to ${sdkPath}.`);
		}

		return undefined;
	});
}

function createOpenApiCheckCommand(
	bootstrap: AppBootstrap,
	config: OpenApiConfig,
	withSdk = false,
) {
	return createOpenApiCommand(bootstrap, config, async (spec, count) => {
		const jsonPath = join(process.cwd(), 'docs/openapi.json');

		const generated: unknown = JSON.parse(renderOpenApiDocument(spec));

		let committed: unknown;

		try {
			committed = JSON.parse(await readFile(jsonPath, 'utf8'));
		} catch (error) {
			if (error instanceof SyntaxError) {
				console.error('docs/openapi.json is not valid JSON.');
			} else if (error instanceof Error && Reflect.get(error, 'code') === 'ENOENT') {
				console.error('docs/openapi.json is missing.');
			} else {
				throw error;
			}

			console.error('Run `bun strata openapi:generate` and commit docs/openapi.json.');

			return 1;
		}

		if (!isDeepStrictEqual(committed, generated)) {
			console.error('OpenAPI spec drift detected.');
			console.error('Run `bun strata openapi:generate` and commit docs/openapi.json.');

			return 1;
		}

		if (withSdk) {
			let installedSdk: string | undefined;

			try {
				installedSdk = await readFile(sdkPath, 'utf8');
			} catch (error) {
				if (!(error instanceof Error) || Reflect.get(error, 'code') !== 'ENOENT') {
					throw error;
				}
			}

			if (installedSdk !== renderTypeScriptSdk(spec)) {
				console.error(`${sdkPath} is missing or differs from the generated SDK.`);
				console.error('Run `bun strata openapi:generate --sdk` and commit the SDK.');

				return 1;
			}
		}

		console.log(`OpenAPI spec matches committed file (${count}).`);

		return undefined;
	});
}

function openApiCommand(factory: typeof createOpenApiGenerateCommand) {
	return (app: StrataAppConfig, { options, environment }: CommandInput): Promise<void> =>
		factory(
			async () => (await loadApplication(app)).inspectRoutes(environment),
			resolveOpenApiConfig(environment),
			options.sdk === true,
		)();
}

const generate = openApiCommand(createOpenApiGenerateCommand);

const check = openApiCommand(createOpenApiCheckCommand);

export type { AppBootstrap };
export {
	check,
	createOpenApiCheckCommand,
	createOpenApiGenerateCommand,
	generate,
	registerAppOpenApiRoutes,
};

/** Who may call a route, in words. */
function accessRules(record: NonNullable<RegisteredRoute['record']>): string[] {
	const { auth, audience, ability, tokenAbility, policy, throttle, model } = record;

	return [
		!record.csrf && 'no CSRF check',
		record.tokens === 'identity' && 'access tokens without a named ability',
		auth === 'guest' && 'guests only',
		auth === 'required' && 'signed in',
		auth === 'verified' && 'verified email',
		record.signed && 'signed URL',
		record.passwordConfirm && 'recent password confirmation',
		record.admin && 'administrators',
		ability !== undefined && `ability ${ability}`,
		tokenAbility !== undefined && `token ability ${tokenAbility}`,
		policy && `policy ${policy.resource}.${policy.action}`,
		audience === 'scim' && 'SCIM token',
		audience === 'identity' && 'identity credential',
		auth === 'account' && 'any account',
		throttle !== undefined && (throttle === 'register' ? throttle : `throttle ${throttle}`),
		model && (model.open ? 'any row, no policy' : `record policy ${model.action}`),
	].filter((rule): rule is string => typeof rule === 'string');
}

/** Who may call a route and how often; `route:show` says the rest. */
function accessSummary({ record }: RegisteredRoute): string {
	if (!record) {
		return 'public';
	}

	const { audience, ability, policy, model, throttle } = record;

	// Account and identity routes ask for no membership of a workspace.
	const signedIn = audience === 'account' || audience === 'identity' ? 'account' : 'member';

	const caller =
		audience === 'scim'
			? 'SCIM token'
			: record.admin
				? 'administrators'
				: requiresSignIn(record)
					? signedIn
					: record.signed
						? 'signed URL'
						: 'public';

	return [
		caller,
		ability !== undefined && `ability ${ability}`,
		policy && `policy ${policy.resource}.${policy.action}`,
		model && (model.open ? 'any row, no policy' : `policy ${model.action}`),
		throttle !== undefined && (throttle === 'register' ? throttle : `throttle ${throttle}`),
	]
		.filter((rule) => typeof rule === 'string')
		.join(', ');
}

/** Share the compiled route inventory with OpenAPI without printing schemas, cookies or examples. */
export function printRoutes(
	routes: readonly RegisteredRoute[],
	{ path = '', name, json }: { path?: string; name?: string; json?: boolean } = {},
) {
	const selected = routes.filter(
		(route) =>
			route.path.includes(path) &&
			(name === undefined || (route.record?.declared?.name.includes(name) ?? false)),
	);

	if (json) {
		console.log(
			JSON.stringify(
				selected.map(({ method, path, implicitHead, record }) => ({
					method,
					path,
					name: record?.declared?.name,
					action: record?.declared?.action,
					middleware: routeLabels(record),
					implicitHead,
					open: record?.model?.open,
				})),
			),
		);

		return;
	}

	if (!selected.length) {
		console.log('No routes registered.');

		return;
	}

	// The HEAD that answers for a GET shares its row.
	const headed = new Set(
		selected.filter(({ implicitHead }) => implicitHead).map(({ path }) => path),
	);

	console.log(
		textTable(
			['method', 'path', 'name', 'action', 'access'],
			selected
				.filter(({ implicitHead }) => !implicitHead)
				.map((route) => [
					route.method === 'GET' && headed.has(route.path) ? 'GET|HEAD' : route.method,
					route.path,
					route.record?.declared?.name ?? '-',
					route.record?.declared?.action ?? '-',
					accessSummary(route),
				]),
		),
	);
}

const members = (value: unknown): [string, unknown][] =>
	value && typeof value === 'object' ? Object.entries(value) : [];

/** One row per property: its name, type and the rules the schema states. */
function fieldRows(schema: OpenApiSchema | undefined): string[][] {
	const top = Object.fromEntries(members(schema));

	const required = new Set(Array.isArray(top.required) ? top.required : []);

	return members(top.properties).map(([field, property]) => {
		const { type, description, ...rules } = Object.fromEntries(members(property));

		const stated = Object.entries(rules).map(([rule, value]) => `${rule} ${JSON.stringify(value)}`);

		return [
			field,
			[type ?? 'any'].flat().join(' or '),
			[...(required.has(field) ? ['required'] : []), ...stated].join(', '),
		];
	});
}

/** What one method of a route says of itself, without the lines that name it. */
function routeFacts({ record, openApi }: RegisteredRoute): string[] {
	const declared = record?.declared;

	const { action, source, input, query, output, throttle, middleware } = declared ?? {};

	const inputRows = fieldRows(input?.schema);

	const outputRows = fieldRows(output);

	const operation = openApi?.operationId;

	const table = (title: string, rows: string[][]) =>
		rows.length ? [`${title}:`, textTable(['field', 'type', 'rules'], rows)] : [];

	return [
		...[
			action && `Action: ${action}`,
			source && `Declared at: ${source}`,
			`Access: ${(record && accessRules(record).join(', ')) || 'public'}`,
			throttle && `Throttle: ${throttle}`,
			middleware && `Middleware: ${middleware.join(', ')}`,
			query && `Query: ${query}`,
			input && `Input: ${input.class}`,
			operation && `OpenAPI operation: ${operation}`,
		]
			.filter((fact) => typeof fact === 'string')
			.map(escapeUnprintable),
		...table('Input fields', inputRows),
		...table('Output fields', outputRows),
	];
}

/**
 * Everything known about the route of a name, or else of a path. Methods that say the same are
 * shown together.
 */
export function showRoute(routes: readonly RegisteredRoute[], target: string) {
	const served = routes.filter((route) => !route.implicitHead);

	const named = served.filter((route) => route.record?.declared?.name === target);

	const matches = named.length ? named : served.filter((route) => route.path === target);

	if (!matches.length) {
		throw new Error('No route has that name or path; route:list shows both.');
	}

	const alike = Map.groupBy(matches, (route) => routeFacts(route).join('\n'));

	const blocks = [...alike].map(([facts, entries]) =>
		[
			...[
				...new Set(entries.flatMap(({ record }) => record?.declared?.name ?? [])),
				...entries.map((entry) => `${entry.method} ${entry.path}`),
			].map(escapeUnprintable),
			facts,
		].join('\n'),
	);

	console.log(blocks.join('\n\n'));
}
