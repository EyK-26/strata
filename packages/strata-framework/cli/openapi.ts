import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';

import { getRouteInventory, type RegisteredRoute } from '#bootstrap/routePlan';
import {
	generateOpenApiSpec,
	type OpenApiConfig,
	type OpenApiSpec,
	renderOpenApiDocument,
	renderTypeScriptSdk,
	resolveOpenApiConfig,
} from '#core/openapi/generator';
import type { OpenApiSchema } from '#core/openapi/registeredRoute';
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
			({ path, middleware }) =>
				!path.includes('*') &&
				!path.startsWith('/_strata/') &&
				(!middleware.includes('web') || middleware.includes('api')),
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
			process.exit(1);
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
		async (spec, count, { apiPrefix }) => {
			const jsonPath = join(process.cwd(), 'docs/openapi.json');

			const contents = await formatOpenApiDocument(spec);

			await mkdir(dirname(jsonPath), { recursive: true });

			if (withSdk) {
				await mkdir(dirname(sdkPath), { recursive: true });
				await writeFile(sdkPath, renderTypeScriptSdk(spec, apiPrefix), 'utf8');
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
		async (spec, count, { apiPrefix }) => {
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

				if (installedSdk !== renderTypeScriptSdk(spec, apiPrefix)) {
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

/** Labels every route of a surface carries, which say nothing about who may call it. */
const BASE_LABELS = new Set(['global', 'api', 'web', 'csrf', 'token:denied']);

const ACCESS_WORDS: Readonly<Record<string, string>> = {
	guest: 'guests only',
	authenticated: 'signed in',
	account: 'any account',
	verified: 'verified email',
	admin: 'administrators',
	signed: 'signed URL',
	'password-confirm': 'recent password confirmation',
	'token:identity': 'access tokens without a named ability',
	scim: 'SCIM token',
	identity: 'identity credential',
	'csrf-exempt': 'no CSRF check',
};

const LABEL_WORDS: readonly (readonly [string, string])[] = [
	['ability:', 'ability '],
	['token-ability:', 'token ability '],
	['policy:', 'policy '],
	['throttle:', 'throttle '],
];

/** Who may call a route, in words; labels the framework does not write are shown as they are. */
function accessRules({ middleware, model }: RegisteredRoute): string[] {
	const rules = middleware
		.filter((label) => !BASE_LABELS.has(label))
		.filter(
			(label) =>
				label !== 'authenticated' ||
				(!middleware.includes('verified') && !middleware.includes('account')),
		)
		.map((label) => {
			const known = LABEL_WORDS.find(([prefix]) => label.startsWith(prefix));

			return known ? known[1] + label.slice(known[0].length) : (ACCESS_WORDS[label] ?? label);
		});

	if (!model) {
		return rules;
	}

	return [...rules, model.open ? 'any row, no policy' : `record policy ${model.action}`];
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
			(name === undefined || (route.declared?.name.includes(name) ?? false)),
	);

	if (json) {
		console.log(
			JSON.stringify(
				selected.map(({ method, path, middleware, implicitHead, declared, model }) => ({
					method,
					path,
					name: declared?.name,
					action: declared?.action,
					middleware,
					implicitHead,
					open: model?.open,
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
				route.declared?.name ?? '-',
				route.declared?.action ?? '-',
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

	const matches = routes.filter((route) => route.declared?.name === name && !route.implicitHead);

	const [route] = matches;

	if (!route?.declared) {
		throw new Error('No route has that name; route:list shows the names.');
	}

	const { action, source, input, query, output, throttle, middleware } = route.declared;

	const inputRows = fieldRows(input?.schema);

	const outputRows = fieldRows(output);

	const operation = route.openApi?.operationId;

	const facts = [
		route.declared.name,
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
