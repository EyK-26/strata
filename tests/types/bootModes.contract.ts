/** Compiled against source and packaged declarations; not executed. */
import type {
	BootstrapOptions,
	BootstrappedApp,
	CommandBootstrappedApp,
	HttpBootstrappedApp,
	OutboxWorkerBootstrappedApp,
	WorkerBootstrappedApp,
} from '../../src/bootstrap/application/boot';
import type { composeApplication } from '../../src/bootstrap/application/compose';

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** Each mode's result carries the fields that mode requires. */
export async function bootModeResults(
	app: ReturnType<typeof composeApplication>,
	options: BootstrapOptions,
	mode: 'http' | 'worker',
) {
	const command = await app.boot();

	const http = await app.boot({ mode: 'http' });

	const worker = await app.boot({ mode: 'worker' });

	const outbox = await app.boot({ mode: 'outbox-worker' });

	const either = await app.boot({ mode });

	const undecided = await app.boot(options);

	const checks: [
		Same<typeof command, CommandBootstrappedApp>,
		Same<Awaited<ReturnType<typeof app.boot>>, BootstrappedApp>,
		Same<typeof http, HttpBootstrappedApp>,
		Same<typeof worker, WorkerBootstrappedApp>,
		Same<typeof outbox, OutboxWorkerBootstrappedApp>,
		Same<typeof either, HttpBootstrappedApp | WorkerBootstrappedApp>,
		Same<typeof undecided, BootstrappedApp>,
	] = [true, true, true, true, true, true, true];

	const required = [
		command.outboxOperations.replay,
		http.server.url,
		worker.worker.start,
		outbox.outboxWorker.start,
	];

	// A mode's own field is absent from every other mode.
	const absent: undefined[] = [command.server, http.worker, worker.outboxOperations];

	// Narrowing an undecided boot by its mode reaches that mode's fields.
	const narrowed = undecided.mode === 'http' ? undecided.server.url : undecided.server;

	// @ts-expect-error A worker boot has no server.
	const server: HttpBootstrappedApp['server'] = worker.server;

	// @ts-expect-error The HTTP overload needs `mode: 'http'`; an omitted mode is a command boot.
	const assumed: HttpBootstrappedApp = await app.boot({ migrate: false });

	void [checks, required, absent, narrowed, server, assumed];
}
