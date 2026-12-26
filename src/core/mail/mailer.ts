import { defineEnvSchema, resolveEnv } from '../config/envSchema';
import { MAIL_TOKEN } from '../contracts/serviceTokens';
import { isDevelopmentEnv, isProductionEnv } from '../runtime/appEnv';
import { smtpEhloHost } from '../runtime/appKeyPrefix';

import { type SmtpConfig, snapshotSmtpConfig } from './smtpConfig.ts';
import {
	assertSafeSmtpAddress,
	assertSafeSmtpField,
	buildSmtpPayload,
	smtpEnvelopeAddress,
} from './smtpMessage.ts';
import { defaultSmtpTransport, type SmtpTransport } from './smtpTransport.ts';

interface MailMessage {
	to: string;
	subject: string;
	body: string;
	html?: string;
	signal?: AbortSignal;
}

interface MailSender {
	send(message: MailMessage): Promise<void>;
}

/** A mail transport implements the same minimal sending capability. */
interface MailDriver extends MailSender {}

const MAIL_DRIVERS = ['log', 'smtp'] as const;

/** The typed mail variables the framework reads, with the defaults its readers apply. */
const mailEnvSchema = defineEnvSchema({
	MAIL_DRIVER: { oneOf: MAIL_DRIVERS, default: 'log' },
	MAIL_PORT: { integer: true, minimum: 1, maximum: 65535, default: '587' },
	MAIL_SECURE: { boolean: true, default: 'false' },
	MAIL_ALLOW_INSECURE_LOCAL: { boolean: true, default: 'false' },
	MAIL_TIMEOUT_MS: { integer: true, minimum: 1, maximum: 2147483647 },
});

function resolveSmtpConfig(env: Readonly<Record<string, string | undefined>>): SmtpConfig {
	const { MAIL_PORT, MAIL_SECURE, MAIL_ALLOW_INSECURE_LOCAL, MAIL_TIMEOUT_MS } = mailEnvSchema;

	const values = resolveEnv(
		{ MAIL_PORT, MAIL_SECURE, MAIL_ALLOW_INSECURE_LOCAL, MAIL_TIMEOUT_MS },
		env,
	);

	const host = env.MAIL_HOST?.trim();

	if (!host) {
		throw new Error('MAIL_DRIVER="smtp" requires MAIL_HOST to be set.');
	}

	const from = env.MAIL_FROM?.trim();

	if (!from) {
		throw new Error('MAIL_DRIVER="smtp" requires MAIL_FROM to be set.');
	}

	if (values.MAIL_ALLOW_INSECURE_LOCAL && isProductionEnv(env)) {
		throw new Error('MAIL_ALLOW_INSECURE_LOCAL is not allowed in production.');
	}

	return snapshotSmtpConfig({
		host,
		ehloHost: smtpEhloHost(env),
		port: values.MAIL_PORT,
		from,
		secure: values.MAIL_SECURE,
		allowInsecureLocal: values.MAIL_ALLOW_INSECURE_LOCAL,
		...(values.MAIL_TIMEOUT_MS !== undefined ? { timeoutMs: values.MAIL_TIMEOUT_MS } : {}),
		...(env.MAIL_USERNAME?.trim() ? { username: env.MAIL_USERNAME.trim() } : {}),
		...(env.MAIL_PASSWORD?.trim() ? { password: env.MAIL_PASSWORD.trim() } : {}),
	});
}

function redactMailBody(body: string): string {
	return body
		.replace(/https?:\/\/[^\s]+/giu, '[redacted-url]')
		.replace(/[?&](token|signature|expires|code)=[^&\s]+/giu, '[redacted-query]');
}

/** The messages of the account flows, which carry the link or code that finishes one. */
const ACCOUNT_MAIL = new WeakSet<MailMessage>();

function markAccountMail(message: MailMessage): MailMessage {
	ACCOUNT_MAIL.add(message);

	return message;
}

class LogMailDriver implements MailDriver {
	/** `showAccountMail` is for a developer's own machine: its links would grant access. */
	constructor(private readonly options: Readonly<{ showAccountMail?: boolean }> = {}) {}

	async send(message: MailMessage): Promise<void> {
		console.log(
			JSON.stringify({
				level: 'info',
				channel: 'mail',
				to: message.to,
				subject: message.subject,
				body:
					this.options.showAccountMail && ACCOUNT_MAIL.has(message)
						? message.body
						: redactMailBody(message.body),
				...(message.html ? { htmlBytes: Buffer.byteLength(message.html, 'utf8') } : {}),
			}),
		);
	}
}

class SmtpMailDriver implements MailDriver {
	private readonly config: Readonly<SmtpConfig>;
	constructor(
		config: SmtpConfig,
		private readonly transport: SmtpTransport = defaultSmtpTransport,
	) {
		this.config = snapshotSmtpConfig(config);
	}

	send(message: MailMessage): Promise<void> {
		return this.transport(snapshotSmtpConfig(this.config), message);
	}
}

class Mailer implements MailSender {
	constructor(private readonly driver: MailDriver) {}

	send(message: MailMessage): Promise<void> {
		assertSafeSmtpAddress(message.to, 'to');
		assertSafeSmtpField(message.subject, 'subject');

		return this.driver.send(message);
	}
}

function createMailDriver(env: Readonly<Record<string, string | undefined>>): MailDriver {
	const { MAIL_DRIVER } = mailEnvSchema;

	if (resolveEnv({ MAIL_DRIVER }, env).MAIL_DRIVER === 'smtp') {
		return new SmtpMailDriver(resolveSmtpConfig(env));
	}

	return new LogMailDriver({ showAccountMail: isDevelopmentEnv(env) });
}

export type { MailDriver, MailMessage, MailSender, SmtpConfig, SmtpTransport };
export {
	MAIL_DRIVERS,
	mailEnvSchema,
	assertSafeSmtpAddress,
	assertSafeSmtpField,
	buildSmtpPayload,
	MAIL_TOKEN,
	createMailDriver,
	defaultSmtpTransport,
	LogMailDriver,
	Mailer,
	markAccountMail,
	redactMailBody,
	resolveSmtpConfig,
	SmtpMailDriver,
	smtpEnvelopeAddress,
	snapshotSmtpConfig,
};

export { MailDeliveryUnavailableError } from './deliveryError';
export { transportErrorCodes } from '../logging/transportErrorCodes';
