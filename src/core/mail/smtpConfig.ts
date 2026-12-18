import { isIP } from 'node:net';

import type { TLSOptions } from 'bun';

import { assertSafeSmtpAddress, assertSafeSmtpField } from './smtpMessage.ts';

interface SmtpConfig {
	host: string;
	port: number;
	username?: string;
	password?: string;
	from: string;
	secure: boolean;
	/** Explicit plaintext exception for unauthenticated loopback development relays. */
	allowInsecureLocal?: boolean;
	timeoutMs?: number;
	ehloHost?: string;
	tls?: Pick<TLSOptions, 'ca' | 'serverName'>;
}

function isLoopbackSmtpHost(host: string): boolean {
	const name = host.toLowerCase();

	return name === 'localhost' || name === '::1' || (isIP(name) === 4 && name.startsWith('127.'));
}

function snapshotSmtpConfig(config: SmtpConfig): Readonly<SmtpConfig> {
	if (
		typeof config.host !== 'string' ||
		!config.host.trim() ||
		/[\r\n\0]/.test(config.host) ||
		!Number.isInteger(config.port) ||
		config.port < 1 ||
		config.port > 65535
	) {
		throw new RangeError('SMTP requires a host and a port between 1 and 65535.');
	}

	if (typeof config.secure !== 'boolean') {
		throw new TypeError('SMTP secure must be a boolean.');
	}

	if (Boolean(config.username) !== Boolean(config.password)) {
		throw new Error('SMTP authentication requires both username and password.');
	}

	if (config.username) {
		assertSafeSmtpField(config.username, 'username');
	}

	if (config.password) {
		assertSafeSmtpField(config.password, 'password');
	}

	if (config.allowInsecureLocal !== undefined && typeof config.allowInsecureLocal !== 'boolean') {
		throw new TypeError('SMTP allowInsecureLocal must be a boolean.');
	}

	if (
		config.allowInsecureLocal &&
		(config.secure || !isLoopbackSmtpHost(config.host) || config.username || config.password)
	) {
		throw new Error('Plaintext SMTP is allowed only for unauthenticated loopback relays.');
	}

	assertSafeSmtpAddress(config.from, 'from');
	const tls = config.tls === undefined ? undefined : Object.freeze(structuredClone(config.tls));

	if (tls && Array.isArray(tls.ca)) {
		Object.freeze(tls.ca);
	}

	return Object.freeze({
		host: config.host,
		port: config.port,
		from: config.from,
		secure: config.secure,
		allowInsecureLocal: config.allowInsecureLocal ?? false,
		timeoutMs: smtpTimeout(config.timeoutMs),
		ehloHost: (config.ehloHost ?? 'strata.local').replace(/[^a-zA-Z0-9.-]/g, '') || 'strata.local',
		...(config.username ? { username: config.username, password: config.password } : {}),
		...(tls ? { tls } : {}),
	});
}

function smtpTimeout(value = 10000): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) {
		throw new RangeError('SMTP timeoutMs must be a positive integer within the timer range.');
	}

	return value;
}

export type { SmtpConfig };
export { snapshotSmtpConfig, smtpTimeout };
