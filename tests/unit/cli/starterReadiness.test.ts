import { expect, test } from 'bun:test';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../../packages/strata-starter/src/parseArgs.ts';
import { renderDockerCompose } from '../../../packages/strata-starter/src/renderEnv.ts';
import { dockerComposeUpCommand } from '../../../packages/strata-starter/src/types.ts';

test(`generated postgres and supporting services have real readiness probes`, () => {
	const layers = layersFromFlags(
		parseCreateStrataArgs([
			'--cache=redis',
			'--mail=smtp',
			`--docker-services=postgres,redis,mailpit,adminer`,
		]),
	);

	const compose = renderDockerCompose('ready-app', compileStarterFeatures(layers));

	if (!compose) {
		throw new Error('Expected selected Compose services');
	}

	expect(compose.match(/healthcheck:/g)).toHaveLength(4);
	expect(compose).toContain('SELECT 1');
	expect(compose).toContain('PGPASSWORD');
	expect(compose).toContain('127.0.0.1');
	expect(compose).toContain('service_healthy');
	expect(compose).toContain('redis-cli');
	expect(compose).toContain('PONG');
	expect(compose).toMatch(/"\/mailpit",\s*"readyz"/);
	const services = (Bun.YAML.parse(compose) as { services: Record<string, { volumes?: string[] }> })
		.services;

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
