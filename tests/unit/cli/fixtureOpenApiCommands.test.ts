import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { generateOpenApiSpec, renderOpenApiDocument } from '@getstrata/core/openapi/generator';

import type { AppRouteMap } from '../../../src/bootstrap/contracts';
import { createWebServer } from '../../../src/bootstrap/web/server';
import { openapiCheckCommand } from '../../../src/cli/commands/openapiCheck';
import { openapiValidateCommand } from '../../../src/cli/commands/openapiValidate';
import {
	bootstrapFixtureRoutes,
	registerOpenApiRoutes,
} from '../../../src/cli/commands/registerOpenApiRoutes';

import { captureConsole, repoRoot } from './helpers';

const directories: string[] = [];

afterEach(async () => {
	process.chdir(repoRoot);
	await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function captured(run: () => Promise<void>) {
	const output = captureConsole();

	try {
		await run();
	} finally {
		output.restore();
	}

	return output;
}

describe('repository fixture OpenAPI commands', () => {
	test('openapi:validate validates the fixture route inventory', async () => {
		const { length } = await registerOpenApiRoutes();

		const output = await captured(() => openapiValidateCommand());

		expect(length).toBeGreaterThan(0);
		expect(output.errors).toEqual([]);
		expect(output.logs).toEqual([`OpenAPI spec valid (${length} routes).`]);
	});

	test('openapi:check accepts a committed spec generated from the fixture routes', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'strata-fixture-openapi-'));

		directories.push(directory);
		await mkdir(join(directory, 'docs'));
		const routes = await registerOpenApiRoutes();

		await writeFile(
			join(directory, 'docs/openapi.json'),
			renderOpenApiDocument(generateOpenApiSpec(routes)),
		);
		process.chdir(directory);

		const output = await captured(() => openapiCheckCommand());

		expect(output.errors).toEqual([]);
		expect(output.logs).toEqual([`OpenAPI spec matches committed file (${routes.length} routes).`]);
	});
});

describe('fixture route handlers', () => {
	test('serve the documented fixture responses over HTTP', async () => {
		const { routes } = await bootstrapFixtureRoutes();

		const server = createWebServer({ port: 0, routes: routes as AppRouteMap });

		try {
			const health = await fetch(new URL('/health', server.url));

			expect(health.status).toBe(200);
			expect(await health.json()).toEqual({ status: 'ok' });

			const fixture = await fetch(new URL('/api/fixture', server.url));

			expect(fixture.status).toBe(200);
			expect(await fixture.json()).toEqual({ fixture: true });
		} finally {
			await server.stop(true);
		}
	});
});
