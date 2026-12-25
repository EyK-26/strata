import { describe, expect, test } from 'bun:test';

import type { TransportDefinition } from '@getstrata/core/contracts/application';
import { createServiceToken } from '@getstrata/core/contracts/token';
import type { SqlOutbox } from '@getstrata/core/events/outbox';
import type { JobRegistry } from '@getstrata/core/queue/jobRegistry';

import type { BootMode } from '../../src/bootstrap/application/compose';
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

	test('only command boots publish operator surfaces', () => {
		expect(
			Object.fromEntries(
				Object.values(BOOT_PROFILES).map((profile) => [profile.mode, profile.operator]),
			),
		).toEqual({ http: false, command: true, worker: false, 'outbox-worker': false });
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

	test('an HTTP boot whose transport opened no server has no result', () => {
		const assembly = BOOT_PROFILES.http.prepare({})(parts());

		expect(() => assembly.fields({ outbox: {} as SqlOutbox, operations: undefined })).toThrow(
			'HTTP transport did not start.',
		);
	});
});
