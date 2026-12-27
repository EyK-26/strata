import { expect, test } from 'bun:test';

import { decide } from '../../../packages/create-strata/src/decisions.ts';
import {
	renderDockerCompose,
	renderDockerfile,
} from '../../../packages/create-strata/src/renderDocker.ts';

test(`generated postgres and supporting services have real readiness probes`, () => {
	const decisions = decide({ cache: 'redis', queue: 'redis', mail: 'smtp' });

	const compose = renderDockerCompose('ready-app', decisions);

	const { services } = Bun.YAML.parse(compose) as {
		services: Record<
			string,
			{
				volumes?: string[];
				healthcheck?: { test: string[] };
				depends_on?: Record<string, { condition: string }>;
			}
		>;
	};

	const postgresProbe = services.postgres?.healthcheck?.test.join(' ');

	expect(postgresProbe).toContain('SELECT 1');
	expect(postgresProbe).toContain('PGPASSWORD');
	expect(postgresProbe).toContain('-h 127.0.0.1');
	expect(services.redis?.healthcheck?.test.join(' ')).toContain('redis-cli');
	expect(services.redis?.healthcheck?.test.join(' ')).toContain('PONG');
	expect(services.mailpit?.healthcheck?.test).toEqual(['CMD', '/mailpit', 'readyz']);
	expect(services.app?.healthcheck?.test.join(' ')).toContain('/ready');

	for (const name of ['migrate', 'queue', 'outbox']) {
		expect(services[name]).toBeDefined();
		expect(services[name]?.healthcheck).toBeUndefined();
	}

	expect(renderDockerfile(true)).not.toContain('HEALTHCHECK');

	// Redis 8 images no longer declare VOLUME /data; a named volume keeps it across `down`.
	expect(services.redis?.volumes).toEqual(['redisdata:/data']);
	// The tests' own server, which .env names in TEST_REDIS_URL: nothing is kept.
	expect(services['redis-test']?.healthcheck?.test).toEqual(['CMD', 'redis-cli', 'ping']);
	expect(services['redis-test']?.volumes).toBeUndefined();
});

test('Compose holds exactly the services the application needs', () => {
	const names = (flags: Parameters<typeof decide>[0]) =>
		Object.keys(
			(Bun.YAML.parse(renderDockerCompose('ready-app', decide(flags))) as { services: object })
				.services,
		);

	const production = ['migrate', 'app', 'outbox'];

	expect(names({})).toEqual(['postgres', ...production]);
	expect(names({ cache: 'redis' })).toEqual(['postgres', 'redis', 'redis-test', ...production]);
	expect(names({ mail: 'smtp' })).toEqual(['postgres', 'mailpit', ...production]);
	expect(names({ queue: 'redis' })).toEqual([
		'postgres',
		'redis',
		'redis-test',
		...production.slice(0, 2),
		'queue',
		'outbox',
	]);
});
