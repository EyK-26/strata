/**
 * Child process of the installer test: serves a generated application and prints the status of
 * each `METHOD /path` given as an argument. Run it as `routeInventoryProbe.ts` is run.
 */
import { join } from 'node:path';

const { createAppServer } = await import(join(process.cwd(), 'src/bootstrap/createApp.ts'));

const { server } = await createAppServer({
	server: { port: 0, native: { hostname: '127.0.0.1' } },
});

const statuses: Record<string, number> = {};

for (const route of process.argv.slice(2)) {
	const [method, path = ''] = route.split(' ');

	const response = await fetch(new URL(path, server.url), {
		method,
		headers: { accept: 'application/json' },
	});

	statuses[route] = response.status;
}

console.log(`STATUSES ${JSON.stringify(statuses)}`);
process.exit(0);
