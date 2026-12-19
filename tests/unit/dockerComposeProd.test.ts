import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

describe('docker-compose.prod.yml', () => {
	test('app runtime DATABASE_URL is strata_app, not POSTGRES_USER', async () => {
		const text = await readFile(join(import.meta.dir, '../../docker-compose.prod.yml'), 'utf8');

		expect(text).toContain('APP_DATABASE_URL: postgresql://strata_app:${STRATA_APP_PASSWORD');
		expect(text).toContain('STRATA_APP_PASSWORD:?STRATA_APP_PASSWORD is required');
		expect(text).toContain(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: compose variable interpolation, not a JS template.
			'MIGRATION_DATABASE_URL: postgresql://${POSTGRES_USER:-app}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-app}',
		);
		expect(text).toContain(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: compose variable interpolation, not a JS template.
			'DATABASE_URL: postgresql://strata_app:${STRATA_APP_PASSWORD}@postgres:5432/${POSTGRES_DB:-app}',
		);
		expect(text).not.toMatch(/(?:^|\n)\s+DATABASE_URL: postgresql:\/\/\$\{POSTGRES_USER/);
		const compose = Bun.YAML.parse(text) as { services: { app: { ports: string[] } } };

		expect(compose.services.app.ports).toContain('127.0.0.1:3000:3000');
		expect(text).not.toContain('0.0.0.0:3000');
	});

	test('production app and worker stop grace defaults cover the shutdown budget', async () => {
		const text = await readFile(join(import.meta.dir, '../../docker-compose.prod.yml'), 'utf8');

		const compose = Bun.YAML.parse(text) as {
			services: Record<
				'app' | 'worker',
				{ stop_grace_period: string; environment: Record<string, string> }
			>;
		};

		for (const name of ['app', 'worker'] as const) {
			const { stop_grace_period, environment } = compose.services[name];

			// biome-ignore lint/suspicious/noTemplateCurlyInString: compose interpolation.
			expect(stop_grace_period).toBe('${STOP_GRACE_PERIOD:-35s}');
			// biome-ignore lint/suspicious/noTemplateCurlyInString: compose interpolation.
			expect(environment.SHUTDOWN_TIMEOUT_MS).toBe('${SHUTDOWN_TIMEOUT_MS:-30000}');
		}
	});

	test('starter images do not require a JWT secret', async () => {
		const text = await readFile(join(import.meta.dir, '../../docker-compose.prod.yml'), 'utf8');

		// Starters generate no JWT guard; JWT_SECRET is only for one an application registers.
		expect(text).not.toContain('JWT_SECRET');
	});

	test('the monitoring overlay publishes on loopback and authenticates scrapes from a Compose secret', async () => {
		const base = join(import.meta.dir, '../..');

		const compose = Bun.YAML.parse(
			await readFile(join(base, 'docker-compose.monitoring.yml'), 'utf8'),
		);

		const prometheus = Bun.YAML.parse(
			await readFile(join(base, 'infra/prometheus/prometheus.yml'), 'utf8'),
		);

		expect(compose).toMatchObject({
			services: {
				'otel-collector': { ports: ['127.0.0.1:4318:4318'] },
				prometheus: { ports: ['127.0.0.1:9090:9090'], secrets: ['metrics_token'] },
			},
			secrets: { metrics_token: { environment: 'METRICS_TOKEN' } },
		});
		expect(prometheus).toMatchObject({
			scrape_configs: [
				{
					metrics_path: '/metrics',
					authorization: { type: 'Bearer', credentials_file: '/run/secrets/metrics_token' },
					static_configs: [{ targets: ['app:3000'] }],
				},
			],
		});
	});

	test('Redis keeps /data in a volume, which Redis 8 images no longer declare', async () => {
		for (const file of ['docker-compose.prod.yml', 'docker-compose.yml']) {
			const compose = Bun.YAML.parse(
				await readFile(join(import.meta.dir, '../..', file), 'utf8'),
			) as { services: { redis: { image: string; volumes?: string[] } } };

			expect(compose.services.redis.image, file).toMatch(/^redis:8\.12[.-]/);
			expect(compose.services.redis.volumes, file).toEqual(['/data']);
		}
	});
});
