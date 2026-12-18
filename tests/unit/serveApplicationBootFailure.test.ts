import { expect, spyOn, test } from 'bun:test';

import { type BootstrappedApp, serveApplication } from '@getstrata/bootstrap/application';

/**
 * The generated server entrypoint passes `exitOnFailure`: a boot failure prints its message,
 * without a stack or a source frame, and exits with status 1.
 */
async function failedBoot(failure: unknown): Promise<{ printed: string[]; codes: number[] }> {
	const errors = spyOn(console, 'error').mockImplementation(() => {});

	const codes: number[] = [];

	try {
		const rejected = await serveApplication(() => Promise.reject(failure), {
			exitOnFailure: true,
			exit: (code) => {
				codes.push(code);
			},
		}).catch((error: unknown) => error);

		expect(rejected).toBe(failure);

		return { printed: errors.mock.calls.map((call) => call.map(String).join(' ')), codes };
	} finally {
		errors.mockRestore();
	}
}

test('a boot failure prints only its message and exits 1', async () => {
	expect(await failedBoot(new Error('Production startup blocked: set DATABASE_URL.'))).toEqual({
		printed: ['Production startup blocked: set DATABASE_URL.'],
		codes: [1],
	});
});

test('a boot failure that collects others prints each message', async () => {
	expect(
		await failedBoot(new AggregateError([new Error('first'), 'second'], 'Boot failed.')),
	).toEqual({ printed: ['Boot failed.\n  - first\n  - second'], codes: [1] });
});

test('a value without a string form still gets a message', async () => {
	const unprintable = {
		toString() {
			throw new Error('no string form');
		},
	};

	expect(await failedBoot(unprintable)).toEqual({
		printed: ['Unprintable boot failure.'],
		codes: [1],
	});
});

test('a server that did not start stops its application and reports it', async () => {
	let stopped = 0;

	const app = {
		application: {
			stop: async () => {
				stopped++;

				return { successful: true };
			},
		},
	} as unknown as BootstrappedApp;

	const errors = spyOn(console, 'error').mockImplementation(() => {});

	const codes: number[] = [];

	try {
		await expect(
			serveApplication(async () => app, { exitOnFailure: true, exit: (code) => codes.push(code) }),
		).rejects.toThrow('HTTP transport did not start.');
		expect(errors.mock.calls).toEqual([['HTTP transport did not start.']]);
	} finally {
		errors.mockRestore();
	}

	expect(stopped).toBe(1);
	expect(codes).toEqual([1]);
	// Without the option, the failure rejects and nothing is printed.
	await expect(serveApplication(async () => app)).rejects.toThrow('HTTP transport did not start.');
});
