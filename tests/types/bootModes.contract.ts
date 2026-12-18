/** Compiled against source and packaged declarations; not executed. */
import type {
	BootstrapOptions,
	BootstrappedApp,
	CommandBootstrappedApp,
	defineApp,
	HttpBootstrappedApp,
	OutboxWorkerBootstrappedApp,
	WorkerBootstrappedApp,
} from '@getstrata/bootstrap/application';

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** Each mode's result carries the fields that mode requires. */
export async function bootModeResults(
	app: ReturnType<typeof defineApp>,
	options: BootstrapOptions,
	mode: 'http' | 'worker',
) {
	const command = await app.bootstrapApp();

	const http = await app.createAppServer();

	const worker = await app.bootstrapApp({ mode: 'worker' });

	const outbox = await app.createApp({ mode: 'outbox-worker' });

	const either = await app.bootstrapApp({ mode });

	const undecided = await app.bootstrapApp(options);

	const checks: [
		Same<typeof command, CommandBootstrappedApp>,
		Same<Awaited<ReturnType<typeof app.createApp>>, BootstrappedApp>,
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
	const assumed: HttpBootstrappedApp = await app.bootstrapApp({ migrate: false });

	void [checks, required, absent, narrowed, server, assumed];
}
