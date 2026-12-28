import { expect, test } from 'bun:test';

import { MAX_FAILED_OUTBOX_DELIVERIES, SqlOutbox } from '#core/events/outbox/index';

/** Every public member of SqlOutbox; adding or removing one must update this list. */
const PUBLIC_API = [
	'asPublisher',
	'forget',
	'getDelivery',
	'hasListener',
	'listFailed',
	'listUnregistered',
	'processNext',
	'publish',
	'pruneCompleted',
	'retry',
	'work',
] as const satisfies readonly (keyof SqlOutbox)[];

// Compile-time: the list names every public member, not only some of them.
const exhaustive: Exclude<keyof SqlOutbox, (typeof PUBLIC_API)[number]> extends never
	? true
	: false = true;

test('SqlOutbox keeps its public methods and constants', () => {
	expect(exhaustive).toBe(true);

	for (const name of PUBLIC_API) {
		expect({ name, type: typeof SqlOutbox.prototype[name] }).toEqual({ name, type: 'function' });
	}

	expect(MAX_FAILED_OUTBOX_DELIVERIES).toBe(100);
});

test('SqlOutbox validates its tenancy before anything else', () => {
	for (const tenancy of ['other', undefined]) {
		expect(() => new SqlOutbox({ tenancy, owner: undefined, listeners: [] } as never)).toThrow(
			'Outbox tenancy must be none or rls.',
		);
	}

	expect(() => new SqlOutbox({ tenancy: 'none', owner: {}, listeners: [] } as never)).toThrow(
		'Outbox requires its original graph-owned identity.',
	);
});
