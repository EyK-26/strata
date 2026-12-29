/** A process loads OpenTelemetry only for a collector; its requests have ids either way. */
import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withMigrationPostgres } from '../helpers/migrationPostgres';

interface Report {
	readonly booted: readonly string[];
	readonly requested: readonly string[];
	readonly successful: boolean;
	readonly headers: Readonly<Record<string, string>>;
	/** Whether `/metrics` reports the state of the exporter. */
	readonly traced: boolean;
}

const COLLECTOR = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1' };

const reports = new Map<string, Report>();

const report = (name: string): Report => {
	const found = reports.get(name);

	if (!found) {
		throw new Error(`No report of ${name}.`);
	}

	return found;
};

beforeAll(async () => {
	await withMigrationPostgres(async ({ runtimeUrl }) => {
		const root = await mkdtemp(join(tmpdir(), 'strata-telemetry-'));

		const boot = async (name: string, mode: string, collector: Record<string, string> = {}) => {
			const child = Bun.spawn(
				[process.execPath, join(import.meta.dir, '../fixtures/telemetryModules.ts'), mode, root],
				{
					env: {
						PATH: process.env.PATH,
						REDIS_URL: process.env.REDIS_URL,
						APP_ENV: 'development',
						APP_URL: 'http://localhost:3000',
						APP_KEY_PREFIX: `telemetry-${crypto.randomUUID()}`,
						APP_KEY: 'test-application-key-of-sufficient-length',
						DATABASE_URL: runtimeUrl,
						QUEUE_DRIVER: 'redis',
						MAIL_DRIVER: 'log',
						...collector,
					},
					stdout: 'pipe',
					stderr: 'pipe',
				},
			);

			const [output, errors, code] = await Promise.all([
				child.stdout.text(),
				child.stderr.text(),
				child.exited,
			]);

			if (code !== 0) {
				throw new Error(`${name} exited with ${code}.\n${errors}`);
			}

			reports.set(name, JSON.parse(output.trim().split('\n').at(-1) ?? ''));
		};

		try {
			await Promise.all([
				boot('command', 'command'),
				boot('worker', 'worker'),
				boot('server', 'http'),
				boot('disabled server', 'http', { ...COLLECTOR, OTEL_SDK_DISABLED: 'true' }),
			]);
			await Promise.all([
				boot('worker with a collector', 'worker', COLLECTOR),
				boot('server with a collector', 'http', COLLECTOR),
			]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}, 'telemetry_modules');
});

describe('OpenTelemetry', () => {
	test.each(['command', 'worker'])('a %s without a collector never loads it', (name) => {
		expect(report(name)).toEqual({
			booted: [],
			requested: [],
			successful: true,
			headers: {},
			traced: false,
		});
	});

	test.each(['server', 'disabled server', 'server with a collector'])(
		'a %s answers with ids',
		(name) => {
			const { requested, successful, headers, traced } = report(name);

			const collected = name === 'server with a collector';

			expect(requested.length > 0).toBe(collected);
			expect(traced).toBe(collected);
			// Nothing listens at the collector's address, so that server loses its last span.
			expect(successful).toBe(!collected);
			expect(headers['x-trace-id']).toMatch(/^(?!0+$)[0-9a-f]{32}$/);
			expect(headers['x-span-id']).toMatch(/^(?!0+$)[0-9a-f]{16}$/);
			expect(headers.traceparent).toBe(`00-${headers['x-trace-id']}-${headers['x-span-id']}-01`);
		},
	);

	test.each(['worker with a collector', 'server with a collector'])(
		'a %s has it ready when it starts',
		(name) => {
			expect(report(name).booted).toContain('@opentelemetry/sdk-trace');
			expect(report(name).booted).toContain('@opentelemetry/exporter-trace-otlp-http');
		},
	);
});
