/** Boots an application in one mode and prints which OpenTelemetry packages the process loaded. */
import type { BootMode } from '#bootstrap/application';
import { defineRoutes, get } from '#bootstrap/routes';

import { composeApplication } from '../../src/bootstrap/application/compose';

const [mode = 'command', root = ''] = process.argv.slice(2);

const loaded = () => [
	...new Set(
		Object.keys(require.cache).flatMap(
			(file) => file.match(/@opentelemetry\/[^/]+/)?.slice(0, 1) ?? [],
		),
	),
];

const app = await composeApplication(
	{
		name: 'telemetry',
		metrics: {},
		routes: { api: defineRoutes({ here: get('/here', () => 'here') }) },
	},
	{ root },
).boot({
	mode: mode as BootMode,
	server: { port: 0, hostname: '127.0.0.1' },
});

const booted = loaded();

const ask = async (path: string) =>
	app.mode === 'http' && (await fetch(new URL(path, app.server.url)));

const response = await ask('/api/v1/here');

const metrics = await ask('/metrics');

const requested = loaded();

const { successful } = await app.application.stop();

console.log(
	JSON.stringify({
		booted,
		requested,
		successful,
		headers: response ? Object.fromEntries(response.headers) : {},
		traced: metrics ? (await metrics.text()).includes('strata_tracing_active 1') : false,
	}),
);
