/** Fixture-owned resources and events; not a startup validator or runtime adapter. */
import type { Server } from 'bun';

export const events: string[] = [];

export const resources: { server: Server<unknown>; port: number; closed: number }[] = [];

export const cleanupError = new Error('owned cleanup');

export const built = { controllers: 0 };

export function acquire(label: string): (typeof resources)[number] {
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: () => new Response(`owned-${label}`),
	});

	if (!server.port) {
		throw new Error('Owned resource did not bind.');
	}

	const resource = { server, port: server.port, closed: 0 };

	resources.push(resource);
	events.push(`${label}.acquire`);

	return resource;
}
