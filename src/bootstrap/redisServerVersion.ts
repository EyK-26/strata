import { transportErrorCodes } from '@getstrata/core/mail/mailer';
import { RedisClient } from 'bun';

/**
 * The oldest supported Redis, by policy the latest stable release; every later release is
 * accepted. Every command Strata sends exists in it. Keep docs/QUEUES.md in step.
 */
const MINIMUM_REDIS_VERSION = Object.freeze({ major: 8, minor: 12 });

/** The two methods the check calls; a Bun `RedisClient` satisfies it. */
interface RedisVersionClient {
	send(command: string, args: string[]): Promise<unknown>;
	close(): void;
}

interface RedisServerVersionOptions {
	readonly timeoutMs?: number;
	readonly connect?: (url: string) => RedisVersionClient;
	readonly warn: (message: string) => void;
}

/** Major and minor of a `HELLO` reply's version, or undefined when it names none. */
function redisReplyVersion(reply: unknown): { major: number; minor: number } | undefined {
	const version =
		reply !== null && typeof reply === 'object' && 'version' in reply ? reply.version : undefined;

	const match = typeof version === 'string' ? /^(\d+)\.(\d+)(?:\.|$)/.exec(version) : null;

	return match ? { major: Number(match[1]), minor: Number(match[2]) } : undefined;
}

function supported(version: { major: number; minor: number }): boolean {
	return (
		version.major > MINIMUM_REDIS_VERSION.major ||
		(version.major === MINIMUM_REDIS_VERSION.major && version.minor >= MINIMUM_REDIS_VERSION.minor)
	);
}

const REDIS_CONFIGURATION_FAILURES = new Set([
	'ERR_REDIS_AUTHENTICATION_FAILED',
	'ERR_REDIS_INVALID_DATABASE',
	'ERR_REDIS_INVALID_PASSWORD',
	'ERR_REDIS_INVALID_USERNAME',
	'ERR_REDIS_TLS_NOT_AVAILABLE',
	'ERR_REDIS_TLS_UPGRADE_FAILED',
]);

/** A boot refusal words what to fix itself; the code marks it for the CLI. */
function refusal(message: string): Error {
	return Object.assign(new Error(message), { code: 'STRATA_BOOT_REFUSAL' });
}

function unsupported(found: string): Error {
	const { major, minor } = MINIMUM_REDIS_VERSION;

	return refusal(
		`The Redis server behind REDIS_URL is ${found}; Strata requires Redis ${major}.${minor} or newer.`,
	);
}

/**
 * Refuses to boot against a Redis older than the supported minimum. An unreachable server or
 * a reply without a version only logs a warning: availability stays with readiness probes.
 */
async function assertRedisServerVersion(
	redisUrl: string,
	options: RedisServerVersionOptions,
): Promise<void> {
	const connect =
		options.connect ??
		((url: string) =>
			new RedisClient(url, { autoReconnect: false, maxRetries: 0, connectionTimeout: 2000 }));

	let client: RedisVersionClient | undefined;

	let timer: ReturnType<typeof setTimeout> | undefined;

	let reply: unknown;

	try {
		client = connect(redisUrl);
		// HELLO is in the @connection category, so restricted ACLs that deny INFO still allow it.
		reply = await Promise.race([
			client.send('HELLO', []),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() =>
						reject(
							Object.assign(new Error('Redis version check timed out.'), {
								code: 'ERR_REDIS_CONNECTION_TIMEOUT',
							}),
						),
					options.timeoutMs ?? 2000,
				);
			}),
		]);
	} catch (error) {
		// Redis before 6.0 has no HELLO, and every such version is unsupported.
		if (error instanceof Error && /^ERR unknown command .HELLO/i.test(error.message)) {
			throw unsupported('older than 6.0');
		}

		const codes = transportErrorCodes(error);

		if (codes.some((code) => REDIS_CONFIGURATION_FAILURES.has(code))) {
			throw refusal(
				`Redis rejected REDIS_URL configuration (${codes.join(', ')}). Review the Redis credentials, database and TLS mode.`,
			);
		}

		const diagnostic = codes.length ? ` (${codes.join(', ')})` : '';

		options.warn(`Redis server version could not be checked at boot${diagnostic}.`);

		return;
	} finally {
		clearTimeout(timer);
		client?.close();
	}

	const version = redisReplyVersion(reply);

	if (!version) {
		options.warn('Redis server version could not be checked at boot.');

		return;
	}

	if (!supported(version)) {
		throw unsupported(`${version.major}.${version.minor}`);
	}
}

export { assertRedisServerVersion, MINIMUM_REDIS_VERSION, redisReplyVersion };
