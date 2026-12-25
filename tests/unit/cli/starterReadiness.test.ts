import { expect, test } from 'bun:test';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../../packages/strata-starter/src/parseArgs.ts';
import {
	renderDockerCompose,
	renderDockerfile,
} from '../../../packages/strata-starter/src/renderEnv.ts';
import { dockerComposeUpCommand } from '../../../packages/strata-starter/src/types.ts';

test(`generated postgres and supporting services have real readiness probes`, () => {
	const layers = layersFromFlags(
		parseCreateStrataArgs([
			'--cache=redis',
			'--queue=redis',
			'--mail=smtp',
			`--docker-services=postgres,redis,mailpit,adminer`,
		]),
	);

	const compose = renderDockerCompose('ready-app', compileStarterFeatures(layers));

	if (!compose) {
		throw new Error('Expected selected Compose services');
	}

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
	expect(services.adminer?.healthcheck?.test.join(' ')).toContain('http://127.0.0.1:8080/');
	expect(services.adminer?.depends_on?.postgres).toEqual({ condition: 'service_healthy' });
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
	expect(dockerComposeUpCommand(layers)).toBe(
		'docker compose --profile debug up -d --wait --wait-timeout 180',
	);
});

test('required services without Adminer also wait and Local never adds services', () => {
	const flags = ['--docker'];

	const layers = layersFromFlags(parseCreateStrataArgs(flags));

	expect(dockerComposeUpCommand(layers)).toBe('docker compose up -d --wait --wait-timeout 180');
	expect(renderDockerCompose('ready-app', compileStarterFeatures(layers))).not.toContain(
		'adminer:',
	);
	expect(
		renderDockerCompose(
			'ready-app',
			compileStarterFeatures(layersFromFlags(parseCreateStrataArgs(['--no-docker']))),
		),
	).toBeNull();
});
