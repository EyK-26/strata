import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
	compileRouteMap,
	getRouteInventory,
	type RegisteredRoute,
} from '@getstrata/bootstrap/routePlan';
import type { AppRouteDeclarations } from '@getstrata/core/contracts/di';
import {
	generateOpenApiSpec,
	type OpenApiConfig,
	type OpenApiSpec,
	renderOpenApiDocument,
	resolveOpenApiConfig,
} from '@getstrata/core/openapi/generator';
import { validateOpenApiSpec } from '@getstrata/core/openapi/validate';

import { withCommandCleanup } from './commandCleanup.ts';

type AppCleanup = () => void | Promise<void>;

type AppBootstrap = () => Promise<
	{ routes: AppRouteDeclarations } | { inventory: readonly RegisteredRoute[] }
>;

async function registerAppOpenApiRoutes(
	bootstrap: AppBootstrap,
): Promise<readonly RegisteredRoute[]> {
	const app = await bootstrap();

	const registered =
		'inventory' in app ? app.inventory : getRouteInventory(compileRouteMap(app.routes));

	return Object.freeze(
		registered.filter(
			({ path, middleware }) =>
				!path.includes('*') && (!middleware.includes('web') || middleware.includes('api')),
		),
	);
}

function createOpenApiCommand(
	bootstrap: AppBootstrap,
	config: OpenApiConfig,
	operation: (spec: OpenApiSpec, count: string) => Promise<number | undefined>,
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

			return operation(spec, `${operationCount} operations, ${paths.length} paths`);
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
) {
	return createOpenApiCommand(
		bootstrap,
		config,
		async (spec, count) => {
			const jsonPath = join(process.cwd(), 'docs/openapi.json');

			const contents = await formatOpenApiDocument(spec);

			await mkdir(dirname(jsonPath), { recursive: true });
			await writeFile(jsonPath, contents, 'utf8');

			console.log(`OpenAPI spec written to ${jsonPath} (${count}).`);

			return undefined;
		},
		close,
	);
}

function createOpenApiCheckCommand(
	bootstrap: AppBootstrap,
	close?: AppCleanup,
	config: OpenApiConfig = resolveOpenApiConfig(process.env),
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

			console.log(`OpenAPI spec matches committed file (${count}).`);

			return undefined;
		},
		close,
	);
}

export type { AppBootstrap, AppCleanup };
export { createOpenApiCheckCommand, createOpenApiGenerateCommand, registerAppOpenApiRoutes };
