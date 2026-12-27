import { afterEach, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SQL } from 'bun';

import type { Application } from '#core/contracts/application';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { declared } from '../helpers/compileRoutes';
import { type DefinedApplication, defineTestApplication } from '../helpers/definedApplication';

const fixtures: DefinedApplication[] = [];

const owners: Application[] = [];

const roles: { role: string; url: string }[] = [];

afterEach(async () => {
	for (const owner of owners.splice(0)) {
		await owner.stop({ reason: 'TEST_DONE' });
	}

	for (const fixture of fixtures.splice(0)) {
		await fixture.cleanup();
	}

	for (const { role, url } of roles.splice(0)) {
		const server = new SQL(url);

		await server.unsafe(`DROP ROLE ${role}`);
		await server.close();
	}
});

/**
 * The database behind `url` under a role of its own: an environment treated as production
 * refuses the test server's placeholder password.
 */
async function deployableUrl(url: string): Promise<string> {
	const role = `exposure_${crypto.randomUUID().replaceAll('-', '')}`;

	const password = `Vq7n${crypto.randomUUID()}`;

	const owner = new SQL(url);

	await owner.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' IN ROLE CURRENT_USER`);
	await owner.close();
	roles.push({ role, url: process.env.MIGRATION_DATABASE_URL ?? '' });
	const connection = new URL(url);

	connection.username = role;
	connection.password = password;

	return connection.toString();
}

/** The application's own web server, listening where the environment alone puts it. */
async function serve(environment: Record<string, string | undefined>) {
	let fail: () => Response = () => new Response('not loaded', { status: 599 });

	let connectionUrl = '';

	const fixture = await defineTestApplication(
		{
			frontend: 'react',
			// A web route: a page for a browser, JSON for a client that asks for it.
			routes: (dependencies) =>
				declared({
					'/boom': createHttpKernel(dependencies).route(() => fail(), { surface: 'web' }),
				}),
			database: () => ({ url: connectionUrl, max: 2 }),
		},
		'error_exposure',
	);

	fixtures.push(fixture);
	connectionUrl = await deployableUrl(fixture.database.url);
	const source = join(fixture.root, 'boom.ts');

	await writeFile(
		source,
		"export function boom(): never {\n\tthrow new Error('exposed-detail'); // application-source\n}\n",
	);
	fail = (await import(source)).boom;

	const booted = await fixture.app.boot({
		mode: 'http',
		environment: { ...fixture.environment, FRONTEND_MODE: 'react', ...environment },
		server: { port: 0 },
	});

	owners.push(booted.application);
	const server = booted.server;

	assert.ok(server);

	const bound: unknown = Reflect.get(server, 'address');

	return {
		address: (bound as { address: string }).address,
		async bodies(host: string) {
			const bodies: string[] = [];

			for (const accept of ['text/html', 'application/json']) {
				const response = await fetch(`http://${host}:${server.port}/boom`, {
					headers: { accept },
				});

				expect(response.status).toBe(500);
				bodies.push(await response.text());
			}

			return bodies;
		},
	};
}

for (const appEnv of ['local', 'development']) {
	test(`APP_ENV=${appEnv} describes a failure and listens on loopback only`, async () => {
		const server = await serve({ APP_ENV: appEnv });

		expect(server.address).toBe('127.0.0.1');

		for (const host of ['127.0.0.1', 'localhost']) {
			const [page, json] = await server.bodies(host);

			expect(json).toContain('"message":"exposed-detail"');
			// Both need the application's root: the relative path and the excerpt read from it.
			expect(json).toContain('"file":"boom.ts"');
			expect(page).toContain('application-source');
		}
	});
}

/** What an environment treated as production requires before it boots. */
const DEPLOYABLE = {
	APP_URL: 'https://app.example.test',
	DATABASE_URL: 'postgresql://app:Vq7n2kLmZx9rT4sW@db.example.test/app',
	TOKEN_HASH_PEPPER: 'exposure-test-pepper-Vq7n2kLmZx9rT4sW8bYc',
	SESSION_SECRET: 'exposure-test-session-Vq7n2kLmZx9rT4sW8bYc',
	SIGNED_URL_SECRET: 'exposure-test-signed-Vq7n2kLmZx9rT4sW8bYc',
	FEATURE_MFA: 'false',
	CACHE_DRIVER: 'array',
	QUEUE_DRIVER: 'sync',
	STORAGE_DRIVER: 'local',
	MAIL_DRIVER: 'log',
	MAIL_ALLOW_LOG_IN_PRODUCTION: 'true',
	AUTH_DEV_HEADERS: 'false',
};

for (const [label, environment] of Object.entries({
	test: { APP_ENV: 'test' },
	unset: { ...DEPLOYABLE, APP_ENV: undefined },
	production: { ...DEPLOYABLE, APP_ENV: 'production' },
})) {
	test(`APP_ENV ${label} answers without details and keeps the default interface`, async () => {
		const server = await serve(environment);

		expect(server.address).toBe('0.0.0.0');

		for (const body of await server.bodies('127.0.0.1')) {
			expect(body).not.toContain('exposed-detail');
			expect(body).not.toContain('application-source');
		}
	});
}

test('HOST chooses the interface of a development application', async () => {
	const server = await serve({ APP_ENV: 'local', HOST: '0.0.0.0' });

	expect(server.address).toBe('0.0.0.0');
});
