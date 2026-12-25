import assert from 'node:assert/strict';
import { resolve } from 'node:path';

import { bootApplication } from '@getstrata/bootstrap/application';
import type { Application } from '@getstrata/core/contracts/application';

const appDir = process.cwd();
const { default: definition } = await import(resolve(appDir, 'src/app.ts'));
let owner: Application | undefined;
const failures: unknown[] = [];
const completions: Array<{ message: string; path: string; requestId: string }> = [];

const sink = {
	write(line: string) {
		const row = JSON.parse(line);
		if (row.message === 'HTTP request completed') completions.push(row);
	},
};
try {
	// `logging` is the framework's own boot option, not one of the public ones.
	const options = {
		mode: 'http' as const,
		migrate: false,
		logging: { sink },
		environment: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
	};
	const app = await bootApplication(definition, options);
	owner = app.application;
	const server = app.server;
	assert.ok(server);
	let checks = 0;
	async function probe(
		path: string,
		expected: number,
		supplied?: string,
		{ method = 'GET', accept, type }: { method?: string; accept?: string; type?: string } = {},
	) {
		const before = completions.length;
		const response = await fetch(new URL(path, server.url), {
			method,
			headers: {
				...(supplied ? { 'x-request-id': supplied } : {}),
				...(accept ? { accept } : {}),
			},
			redirect: 'manual',
			signal: AbortSignal.timeout(10000),
		});
		const body = await response.text();
		assert.equal(response.status, expected, `${method} ${path}: ${body}`);
		if (type)
			assert.ok(
				response.headers.get('content-type')?.startsWith(type),
				`${method} ${path} (${accept ?? 'no Accept'}) answered ${response.headers.get('content-type')}`,
			);
		for (const header of [
			'content-security-policy',
			'x-frame-options',
			'x-content-type-options',
			'referrer-policy',
			'permissions-policy',
			'cross-origin-opener-policy',
		])
			assert.ok(response.headers.get(header), `${path} (${response.status}) missing ${header}`);
		const id = response.headers.get('x-request-id');
		assert.ok(id);
		if (supplied) assert.equal(id, supplied);
		const logs = completions.slice(before);
		assert.equal(logs.length, 1, 'Exactly one final response observation');
		assert.equal(logs[0]?.requestId, id);
		checks++;
		return body;
	}
	await probe('/api/v1/auth/me', 401);
	await probe('/api/v1/auth/me', 401, 'owned-http-correlation');
	if (process.env.FRONTEND_MODE === 'react') {
		const home = await probe('/', 200);

		assert.match(home, /<!DOCTYPE html>/i);
		assert.match(home, /Welcome to /);
		const login = await probe('/login', 200);
		assert.match(login, /<form noValidate="" action="\/login" method="post">/);
		assert.match(login, /name="_token" value="[^"]+"/);
		assert.match(login, /name="password"/);
		assert.ok((await probe('/assets/site.css', 200)).length > 0);
		await probe('/assets/not-a-route.css', 404);
		// Unknown pages negotiate: browsers get the HTML page, JSON clients JSON.
		await probe('/orders/not-a-route', 404, undefined, { accept: 'text/html', type: 'text/html' });
		await probe('/orders/not-a-route', 404, undefined, {
			accept: 'application/json',
			type: 'application/json',
		});
		// The bare home route serves GET and HEAD only; TRACE and writes never reach it.
		await probe('/', 200, undefined, { method: 'HEAD' });
		for (const method of ['TRACE', 'POST', 'PROPFIND'])
			await probe('/', 405, undefined, { method });
	} else {
		// An API-only application answers unknown paths in JSON, whatever the client accepts.
		for (const path of ['/', '/login', '/orders/not-a-route'])
			await probe(path, 404, undefined, { accept: 'text/html', type: 'application/json' });
	}
	await probe('/orders/not-a-route', 404);
	await probe('/api/v1/not-a-route', 404, undefined, {
		accept: 'text/html',
		type: 'application/json',
	});
	const start = completions.length;
	const concurrent = await Promise.all(
		Array.from({ length: 4 }, (_, i) => fetch(new URL(`/api/v1/auth/me?case=${i}`, server.url))),
	);
	const ids = concurrent.map((response) => response.headers.get('x-request-id'));
	await Promise.all(concurrent.map((response) => response.text()));
	assert.equal(new Set(ids).size, 4);
	assert.equal(completions.length - start, concurrent.length);
	assert.deepEqual(new Set(completions.slice(start).map((log) => log.requestId)), new Set(ids));
	console.log(
		JSON.stringify({
			checks,
			concurrent: 4,
			frontend: process.env.FRONTEND_MODE,
			consumer: 'http-policy-and-correlation',
		}),
	);
} catch (error) {
	failures.push(error);
} finally {
	if (owner) {
		try {
			const result = await owner.stop();
			assert.ok(result.successful, 'Application cleanup must succeed');
		} catch (error) {
			failures.push(error);
		}
	}
}
if (failures.length === 1) throw failures[0];
if (failures.length > 1)
	throw new AggregateError(failures, 'Installed consumer and cleanup failed');
