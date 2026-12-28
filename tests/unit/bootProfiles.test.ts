import { describe, expect, test } from 'bun:test';

import type { TransportDefinition } from '#core/contracts/application';
import { createServiceToken } from '#core/contracts/token';
import type { SqlOutbox } from '#core/events/outbox/index';
import type { JobRegistry } from '#core/queue/jobRegistry';

import type { BootMode } from '../../src/bootstrap/application/boot';
import {
	BOOT_PROFILES,
	type BootModeParts,
	bootProfile,
} from '../../src/bootstrap/application/profiles';

const httpTransport: TransportDefinition = { name: 'application.http', setup() {} };

function parts(server?: BootModeParts['http']['server']): BootModeParts {
	return {
		logger: { debug() {}, info() {}, warn() {}, error() {} },
		http: { transport: httpTransport, server },
		outboxToken: createServiceToken<SqlOutbox>('test.outbox'),
		queueWorker: {
			// Never called: a profile only builds its transport here.
			queueServices: {} as BootModeParts['queueWorker']['queueServices'],
			registry: () => ({}) as JobRegistry,
			runtime: { visibilityMs: 30_000, queueKeys: ['high', 'default', 'low'] },
		},
	};
}

describe('boot profiles', () => {
	test('an unknown mode is refused before the boot opens anything', () => {
		for (const mode of ['', 'HTTP', 'toString', '__proto__']) {
			expect(() => bootProfile(mode as BootMode)).toThrow(
				new TypeError('Boot mode must be one of http, command, worker, outbox-worker.'),
			);
		}
	});

	test('each mode adds its own transport, and command none', () => {
		const transports = (mode: BootMode) =>
			bootProfile(mode)
				.prepare({ REDIS_URL: 'redis://127.0.0.1:1' })(parts())
				.transports.map((transport) => transport.name);

		expect(transports('http')).toEqual(['application.http']);
		expect(transports('command')).toEqual([]);
		expect(transports('worker')).toHaveLength(1);
		expect(transports('outbox-worker')).toHaveLength(1);
	});

	test('a worker boot without REDIS_URL is refused before its transport is made', () => {
		for (const REDIS_URL of [undefined, '']) {
			expect(() => BOOT_PROFILES.worker.prepare({ REDIS_URL })).toThrow(
				'queue:work requires REDIS_URL.',
			);
		}
	});

	test('an outbox worker boot takes a concurrency from 1 to 256 and refuses any other', () => {
		for (const OUTBOX_CONCURRENCY of [undefined, '1', '256']) {
			expect(() => BOOT_PROFILES['outbox-worker'].prepare({ OUTBOX_CONCURRENCY })).not.toThrow();
		}

		for (const OUTBOX_CONCURRENCY of ['0', '-1', '1.5', 'many', '257']) {
			expect(() => BOOT_PROFILES['outbox-worker'].prepare({ OUTBOX_CONCURRENCY })).toThrow(
				'OUTBOX_CONCURRENCY',
			);
		}
	});

	test('an HTTP boot whose transport opened no server has no result', () => {
		const assembly = BOOT_PROFILES.http.prepare({})(parts());

		expect(() => assembly.fields({ outbox: {} as SqlOutbox, operations: undefined })).toThrow(
			'HTTP transport did not start.',
		);
	});
});
