import { resolveEnv } from '#core/config/envSchema';
import {
	createMailDriver,
	type MailDriver,
	mailEnvSchema,
	Mailer,
	type MailSender,
	resolveSmtpConfig,
} from '#core/mail/mailer';
import { smtpTimeout } from '#core/mail/smtpConfig';
import { assertStorage, type Storage } from '#core/storage/storage';

type Environment = Readonly<Record<string, string | undefined>>;

/** Application-owned drivers, each built once from the boot's frozen environment. */
export interface ApplicationDriverFactories {
	/** Replaces the MAIL_DRIVER log or SMTP driver for every mail the application sends. */
	readonly mail?: (environment: Environment) => MailDriver;
	/** Replaces the STORAGE_DRIVER local or S3 driver. */
	readonly storage?: (environment: Environment) => Storage;
}

interface ApplicationDrivers {
	/** The one sender of the boot: auth mail and `MAIL_TOKEN` share it. */
	readonly mail: MailSender;
	/** The application's storage driver, or undefined to build the configured one. */
	readonly storage: Storage | undefined;
}

/** A driver of the application gets the whole-send deadline of the SMTP driver, as its signal. */
function withDeadline(driver: MailDriver, environment: Environment): MailDriver {
	const { MAIL_TIMEOUT_MS } = mailEnvSchema;

	const timeoutMs = smtpTimeout(resolveEnv({ MAIL_TIMEOUT_MS }, environment).MAIL_TIMEOUT_MS);

	return {
		async send(message) {
			const deadline = new AbortController();

			const signal = message.signal
				? AbortSignal.any([message.signal, deadline.signal])
				: deadline.signal;

			signal.throwIfAborted();

			// A driver that does not watch the signal is given up too.
			const { promise: aborted, reject } = Promise.withResolvers<never>();

			const giveUp = () => reject(signal.reason);

			signal.addEventListener('abort', giveUp);

			const timer = setTimeout(() => {
				const late = new DOMException('Mail send deadline exceeded.', 'TimeoutError');

				// The code is what a failed account mail is logged with.
				deadline.abort(Object.assign(late, { cause: { code: 'ETIMEDOUT' } }));
			}, timeoutMs);

			try {
				await Promise.race([aborted, Promise.try(() => driver.send({ ...message, signal }))]);
			} finally {
				clearTimeout(timer);
				signal.removeEventListener('abort', giveUp);
			}
		},
	};
}

/** Validate built-in settings during preflight without invoking application factories. */
export function validateApplicationDriverSettings(
	environment: Environment,
	factories: ApplicationDriverFactories,
): void {
	if (!factories.mail && environment.MAIL_DRIVER === 'smtp') {
		resolveSmtpConfig(environment);
	}
}

/**
 * Builds the application's drivers before any resource opens, so a factory that returns no
 * driver fails the boot instead of the first send or upload.
 */
export function resolveApplicationDrivers(
	environment: Environment,
	factories: ApplicationDriverFactories,
): ApplicationDrivers {
	const mail = factories.mail ? factories.mail(environment) : createMailDriver(environment);

	if (typeof mail !== 'object' || mail === null || typeof mail.send !== 'function') {
		throw new TypeError('The application mail factory must return a driver with a send method.');
	}

	const storage = factories.storage?.(environment);

	if (factories.storage) {
		assertStorage(storage);
	}

	return Object.freeze({
		mail: new Mailer(factories.mail ? withDeadline(mail, environment) : mail),
		storage,
	});
}
