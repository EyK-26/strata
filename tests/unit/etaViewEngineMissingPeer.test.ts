import { afterAll, describe, expect, mock, test } from 'bun:test';

// Restore the real peer afterwards: module mocks outlive this file in non-isolated runs.
const realEta = await import('eta');

afterAll(() => {
	mock.module('eta', () => realEta);
});

const loadFailure = new Error("Cannot find package 'eta'");

let loads = 0;

mock.module('eta', () => ({
	Eta: class {
		constructor() {
			loads++;
			throw loadFailure;
		}
	},
}));

const { EtaViewEngine } = await import('@getstrata/core/view/etaViewEngine');

describe('EtaViewEngine without the eta peer', () => {
	test('reports the missing optional peer and retries on the next render', async () => {
		const engine = new EtaViewEngine('resources/views');

		const first = await engine
			.render('home', {}, { layout: false })
			.catch((error: unknown) => error);

		expect(first).toBeInstanceOf(Error);
		expect((first as Error).message).toBe('Install eta to render HTML views (`bun add eta`).');
		expect((first as Error).cause).toBe(loadFailure);

		await expect(engine.render('home', {}, { layout: false })).rejects.toThrow(
			'Install eta to render HTML views (`bun add eta`).',
		);
		expect(loads).toBe(2);
	});
});
