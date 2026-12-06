import { test } from 'bun:test';
import { existsSync } from 'node:fs';

const IN_CI = process.env.CI === 'true';

const reported = new Set<string>();

/**
 * `test` when the infrastructure a test needs is present. Locally a missing service skips
 * the test and names what is missing, so failures in a partial environment mean something.
 * CI always runs it: there a missing service is a broken pipeline and must fail loudly.
 */
function testWithInfrastructure(available: boolean, missing: string): typeof test {
	if (available || IN_CI) {
		return test;
	}

	if (!reported.has(missing)) {
		reported.add(missing);
		console.warn(`[skip] ${missing}. These tests still run in CI.`);
	}

	return test.skip;
}

const DEFAULT_PORTS: Readonly<Record<string, number>> = {
	'redis:': 6379,
	'rediss:': 6379,
	'postgres:': 5432,
	'postgresql:': 5432,
	'mysql:': 3306,
	'mariadb:': 3306,
};

/**
 * Whether a service URL accepts TCP connections. A configured URL is not enough: a stopped
 * server otherwise surfaces as a client timeout or a fail-closed 503 far from the cause.
 */
async function serviceReachable(url: string | undefined, timeoutMs = 500): Promise<boolean> {
	if (!url) {
		return false;
	}

	let target: URL;

	try {
		target = new URL(url);
	} catch {
		return false;
	}

	const port = Number(target.port) || DEFAULT_PORTS[target.protocol];

	if (!port || !target.hostname) {
		return false;
	}

	const hostname = target.hostname.replace(/^\[|\]$/g, '');

	let timer: ReturnType<typeof setTimeout> | undefined;

	const connect = Bun.connect({ hostname, port, socket: { data() {} } }).then(
		(socket) => {
			socket.end();

			return true;
		},
		() => false,
	);

	const timeout = new Promise<boolean>((resolve) => {
		timer = setTimeout(() => resolve(false), timeoutMs);
	});

	try {
		return await Promise.race([connect, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/** Disposable local Postgres administrator connection for provisioning and RLS acceptance. */
const postgresAdminReachable = await serviceReachable(process.env.MIGRATION_DATABASE_URL);

const postgresAdminTest = testWithInfrastructure(
	postgresAdminReachable,
	'MIGRATION_DATABASE_URL (disposable Postgres administrator) is not set or not reachable',
);

/** The local Redis fixture for queue, throttle and cache acceptance. */
const redisReachable = await serviceReachable(process.env.REDIS_URL);

const redisTest = testWithInfrastructure(
	redisReachable,
	'Redis at REDIS_URL is not set or not reachable',
);

/** A Chromium the installed Playwright can launch. */
async function chromiumAvailable(): Promise<boolean> {
	if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
		return existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH);
	}

	try {
		const { chromium } = await import('playwright');

		return existsSync(chromium.executablePath());
	} catch {
		return false;
	}
}

export {
	chromiumAvailable,
	postgresAdminReachable,
	postgresAdminTest,
	redisReachable,
	redisTest,
	serviceReachable,
	testWithInfrastructure,
};
