import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
	compileRouteMap,
	getRouteInventory,
	type RegisteredRoute,
} from '@getstrata/bootstrap/routePlan';
import type { AppRouteDeclarations } from '@getstrata/core/contracts/di';
import {
	generateOpenApiSpec,
	type OpenApiConfig,
	renderOpenApiDocument,
	resolveOpenApiConfig,
} from '@getstrata/core/openapi/generator';
import { validateOpenApiSpec } from '@getstrata/core/openapi/validate';

import { withCommandCleanup } from './commandCleanup.ts';

type AppCleanup = () => void | Promise<void>;

type AppBootstrap = () => Promise<{ routes: AppRouteDeclarations }>;

async function registerAppOpenApiRoutes(
	bootstrap: AppBootstrap,
): Promise<readonly RegisteredRoute[]> {
	const { routes } = await bootstrap();

	const registered = getRouteInventory(compileRouteMap(routes));

	return Object.freeze(
		registered.filter(
			({ path, middleware }) =>
				!path.includes('*') && (!middleware.includes('web') || middleware.includes('api')),
		),
	);
}

function createOpenApiCommand(
	bootstrap: AppBootstrap,
	operation: (routes: readonly RegisteredRoute[]) => Promise<number | undefined>,
	close: AppCleanup | undefined,
) {
	return async (): Promise<void> => {
		const exitCode = await withCommandCleanup(async () => {
			const routes = await registerAppOpenApiRoutes(bootstrap);

			return operation(routes);
		}, close);

		if (exitCode === 1) {
			process.exit(1);
		}
	};
}

function createOpenApiGenerateCommand(
	bootstrap: AppBootstrap,
	close?: AppCleanup,
	config: OpenApiConfig = resolveOpenApiConfig(process.env),
) {
	config = Object.freeze({ ...config });

	return createOpenApiCommand(
		bootstrap,
		async (routes) => {
			const spec = generateOpenApiSpec(routes, config);

			const jsonPath = join(process.cwd(), 'docs/openapi.json');

			await mkdir(dirname(jsonPath), { recursive: true });
			await writeFile(jsonPath, renderOpenApiDocument(spec), 'utf8');

			console.log(`OpenAPI spec written to ${jsonPath} (${routes.length} routes).`);

			return undefined;
		},
		close,
	);
}

function createOpenApiValidateCommand(
	bootstrap: AppBootstrap,
	close?: AppCleanup,
	config: OpenApiConfig = resolveOpenApiConfig(process.env),
) {
	config = Object.freeze({ ...config });

	return createOpenApiCommand(
		bootstrap,
		async (routes) => {
			const spec = generateOpenApiSpec(routes, config);

			const errors = validateOpenApiSpec(spec);

			if (errors.length > 0) {
				console.error('OpenAPI validation failed:');
				for (const error of errors) {
					console.error(`- ${error}`);
				}

				return 1;
			}

			console.log(`OpenAPI spec valid (${routes.length} routes).`);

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
	config = Object.freeze({ ...config });

	return createOpenApiCommand(
		bootstrap,
		async (routes) => {
			const spec = generateOpenApiSpec(routes, config);

			const errors = validateOpenApiSpec(spec);

			if (errors.length > 0) {
				console.error('OpenAPI validation failed:');
				for (const error of errors) {
					console.error(`- ${error}`);
				}

				return 1;
			}

			const generated = renderOpenApiDocument(spec);

			const jsonPath = join(process.cwd(), 'docs/openapi.json');

			const committed = await readFile(jsonPath, 'utf8');

			if (committed !== generated) {
				console.error('OpenAPI spec drift detected.');
				console.error('Run `bun strata openapi:generate` and commit docs/openapi.json.');
				console.error(
					'Add that generate step next to `bun strata openapi:check` in CI so new routes cannot ship undocumented.',
				);

				return 1;
			}

			console.log(`OpenAPI spec matches committed file (${routes.length} routes).`);

			return undefined;
		},
		close,
	);
}

export type { AppBootstrap, AppCleanup };
export {
	createOpenApiCheckCommand,
	createOpenApiGenerateCommand,
	createOpenApiValidateCommand,
	registerAppOpenApiRoutes,
};
