import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';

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
import { routeLabels } from '#core/openapi/routeLabels';
import { validateOpenApiSpec } from '#core/openapi/validate';

import { withCommandCleanup } from './commandCleanup.ts';
import { escapeUnprintable } from './scaffold/literals.ts';
import { textTable } from './textTable.ts';

type AppCleanup = () => void | Promise<void>;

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
	operation: (
		spec: OpenApiSpec,
		count: string,
		config: OpenApiConfig,
	) => Promise<number | undefined>,
	close: AppCleanup | undefined,
) {
	const selected = Object.freeze({ ...config });

	return async (): Promise<void> => {
		const exitCode = await withCommandCleanup(async () => {
			const routes = await registerAppOpenApiRoutes(bootstrap);

			const spec = generateOpenApiSpec(routes, selected);

			const errors = validateOpenApiSpec(spec);

			if (errors.length) {
				console.error('OpenAPI validation failed:');
				for (const error of errors) {
					console.error(`- ${error}`);
				}

				return 1;
			}

			const paths = Object.values(spec.paths);

			const operationCount = paths.reduce(
				(total, methods) => total + Object.keys(methods).length,
				0,
			);

			return operation(spec, `${operationCount} operations, ${paths.length} paths`, selected);
		}, close);

		if (exitCode === 1) {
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
	close?: AppCleanup,
	config: OpenApiConfig = resolveOpenApiConfig(process.env),
	withSdk = false,
) {
	return createOpenApiCommand(
		bootstrap,
		config,
		async (spec, count) => {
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
		},
		close,
	);
}

function createOpenApiCheckCommand(
	bootstrap: AppBootstrap,
	close?: AppCleanup,
	config: OpenApiConfig = resolveOpenApiConfig(process.env),
	withSdk = false,
) {
	return createOpenApiCommand(
		bootstrap,
		config,
		async (spec, count) => {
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
		},
		close,
	);
}

export type { AppBootstrap, AppCleanup };
export { createOpenApiCheckCommand, createOpenApiGenerateCommand, registerAppOpenApiRoutes };

/** Who may call a route, in words. */
function accessRules({ record }: RegisteredRoute): string[] {
	if (!record) {
		return [];
	}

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

/** Share the compiled route inventory with OpenAPI without printing schemas, cookies or examples. */
export function printRoutes(routes: readonly RegisteredRoute[], args: string[]) {
	const {
		values: { path = '', name, json },
	} = parseArgs({
		args,
		options: { path: { type: 'string' }, name: { type: 'string' }, json: { type: 'boolean' } },
	});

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

	console.log(
		textTable(
			['method', 'path', 'name', 'action', 'access'],
			selected.map((route) => [
				route.method,
				route.path,
				route.record?.declared?.name ?? '-',
				route.record?.declared?.action ?? '-',
				accessRules(route).join(', ') || 'public',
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

/** Everything known about one named route. */
export function showRoute(routes: readonly RegisteredRoute[], args: string[]) {
	const {
		positionals: [name],
	} = parseArgs({ args, allowPositionals: true, options: {} });

	const matches = routes.filter(
		(route) => route.record?.declared?.name === name && !route.implicitHead,
	);

	const [route] = matches;

	const declared = route?.record?.declared;

	if (!route || !declared) {
		throw new Error('No route has that name; route:list shows the names.');
	}

	const { action, source, input, query, output, throttle, middleware } = declared;

	const inputRows = fieldRows(input?.schema);

	const outputRows = fieldRows(output);

	const operation = route.openApi?.operationId;

	const facts = [
		declared.name,
		...matches.map((entry) => `${entry.method} ${entry.path}`),
		`Action: ${action}`,
		...(source ? [`Declared at: ${source}`] : []),
		`Access: ${accessRules(route).join(', ') || 'public'}`,
		...(throttle ? [`Throttle: ${throttle}`] : []),
		...(middleware ? [`Middleware: ${middleware.join(', ')}`] : []),
		...(query ? [`Query: ${query}`] : []),
		...(input ? [`Input: ${input.class}`] : []),
		`OpenAPI operation: ${operation ?? `${route.method} ${route.path}`}`,
	].map(escapeUnprintable);

	const table = (title: string, rows: string[][]) =>
		rows.length ? [`${title}:`, textTable(['field', 'type', 'rules'], rows)] : [];

	console.log(
		[...facts, ...table('Input fields', inputRows), ...table('Output fields', outputRows)].join(
			'\n',
		),
	);
}
