import { afterEach, beforeEach, expect, type Mock, spyOn, test } from 'bun:test';

import { runWithLogger } from '#core/logging/logger';
import { Outages } from '#core/runtime/outages';

let clock: Mock<typeof performance.now>;

let time = 0;

beforeEach(() => {
	time = 5;
	clock = spyOn(performance, 'now').mockImplementation(() => time);
});

afterEach(() => {
	clock.mockRestore();
});

const refused = Object.assign(new Error('private'), { code: 'ECONNREFUSED' });

/** The lines an outage writes, whatever their level. */
function logged(work: (outages: Outages) => void): unknown[] {
	const lines: unknown[] = [];

	const write = (level: string) => (message: string, fields?: object) => {
		lines.push({ level, message, ...fields });
	};

	const outages = new Outages('Test store');

	runWithLogger(
		{ debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') },
		() => work(outages),
	);

	return lines;
}

const unavailable = (outages: number) => ({
	level: 'warn',
	message: 'Test store is unavailable',
	outages,
	errorName: 'Error',
	codes: ['ECONNREFUSED'],
});

const again = (outages: number) => ({
	level: 'warn',
	message: 'Test store is available again',
	outages,
});

test('an outage writes one warning per interval while it lasts, and one line at its end', () => {
	const lines = logged((outages) => {
		outages.answered();

		for (let second = 0; second < 65; second++) {
			outages.failed(refused);
			time += 1000;
		}

		expect(outages).toMatchObject({ count: 1, failures: 65 });
		outages.answered();
		outages.answered();
		expect(outages).toMatchObject({ count: 1, failures: 0 });
	});

	expect(lines).toEqual([unavailable(1), unavailable(1), unavailable(1), again(1)]);
});

test('outages that follow each other are counted, and share the warnings of one', () => {
	const lines = logged((outages) => {
		for (let round = 0; round < 10; round++) {
			outages.failed(refused);
			outages.answered();
			time += 1000;
		}

		expect(outages.count).toBe(10);
		time += 20_000;
		outages.failed(refused);
		outages.answered();
	});

	expect(lines).toEqual([unavailable(1), again(1), unavailable(11), again(11)]);
});

test('an outage that began without a warning gets one once it lasts', () => {
	const lines = logged((outages) => {
		outages.failed(refused);
		outages.answered();
		outages.failed(refused);
		time += 30_000;
		outages.failed(refused);
		outages.answered();
	});

	expect(lines).toEqual([unavailable(1), again(1), unavailable(2), again(2)]);
});
