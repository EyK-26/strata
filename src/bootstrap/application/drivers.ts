import type { ServiceProvider } from '@getstrata/core/contracts/di';
import { CORE_MAIL_TOKEN, CORE_STORAGE_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import {
	createMailDriver,
	type MailDriver,
	Mailer,
	type MailSender,
	resolveSmtpConfig,
} from '@getstrata/core/mail/mailer';
import {
	assertStorageDriver,
	type Storage,
	type StorageDriver,
} from '@getstrata/core/storage/storage';

type Environment = Readonly<Record<string, string | undefined>>;

/** Application-owned drivers, each built once from the boot's frozen environment. */
export interface ApplicationDriverFactories {
	/** Replaces the MAIL_DRIVER log or SMTP driver for every mail the application sends. */
	readonly mail?: (environment: Environment) => MailDriver;
	/** Replaces the STORAGE_DRIVER local or S3 driver. */
	readonly storage?: (environment: Environment) => StorageDriver;
}

export interface ApplicationDrivers {
	/** The one sender of the boot: auth mail and `CORE_MAIL_TOKEN` share it. */
	readonly mail: MailSender;
	/** The application's storage driver, or undefined to build the configured one. */
	readonly storage: StorageDriver | undefined;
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
		assertStorageDriver(storage);
	}

	return Object.freeze({ mail: new Mailer(mail), storage });
}

/** Binds the documented capability tokens in every boot mode. */
export function createApplicationDriverProvider(drivers: {
	readonly mail: MailSender;
	readonly storage: Storage;
}): ServiceProvider {
	return {
		name: 'application.drivers',
		register({ container }) {
			container.set(CORE_MAIL_TOKEN, drivers.mail);
			container.set(CORE_STORAGE_TOKEN, drivers.storage);
		},
	};
}
