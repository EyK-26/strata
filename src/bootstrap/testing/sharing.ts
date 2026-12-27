/** One booted application for the test files of a process that ask for the same one. */
import { bunTest } from './bunTest';
import {
	askedApplication,
	type Started,
	startTestApplication,
	type UseApplicationOptions,
} from './start';

let sharing = false;

/** The application the last file left. One at a time: another request boots in its place. */
let kept: Started | undefined;

async function stopKept(): Promise<void> {
	const running = kept;

	kept = undefined;
	await running?.stop();
}

/**
 * Boot once for all test files that ask `useApplication()` for the same application. Call it in a
 * file that `bunfig.toml` preloads: the application stops after the last test of the run, which
 * fails when it does not stop cleanly.
 */
export function shareApplication(): void {
	sharing = true;
	bunTest.afterAll(stopKept, 60_000);
}

/** The kept application where it is the one `options` describe, or a new one. */
export async function applicationForFile(options: UseApplicationOptions): Promise<Started> {
	const asked = await askedApplication(options);

	if (kept && !asked.services.length) {
		const { app, ...same } = kept.asked;

		const { app: wanted, ...other } = asked;

		if (app === wanted && Bun.deepEquals(same, other)) {
			const started = kept;

			kept = undefined;
			started.http.install();

			return started;
		}

		await stopKept();
	}

	return startTestApplication(asked);
}

/** The file is done: its application stays for the next one, or stops. */
export async function leaveApplication(started: Started): Promise<void> {
	let stays = false;

	try {
		// Another service in its place makes an application of that file alone.
		stays = sharing && !started.asked.services.length && (await started.rest());
	} finally {
		if (stays) {
			kept = started;
		} else {
			await started.stop();
		}
	}
}
