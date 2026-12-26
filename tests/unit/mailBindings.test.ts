import { expect, spyOn, test } from 'bun:test';

import { MAIL_TOKEN, Mailer } from '#core/mail/mailer';
import { createApplication } from '#core/runtime/application';

import { deliverAccountMail } from '../../src/bootstrap/auth/accountDelivery';
import { createMailBindings } from '../../src/bootstrap/bindings/mail';
import { createMailDriver } from '../../src/core/mail/mailer';

test('explicit log mail binding delivers through the owned service and redacts delivery links', async () => {
	const log = spyOn(console, 'log').mockImplementation(() => {});

	const app = createApplication({ providers: [], services: createMailBindings({ driver: 'log' }) });

	try {
		await app.start();
		await app.run(async (scope) => {
			await scope.resolve(MAIL_TOKEN).send({
				to: 'recipient@example.test',
				subject: 'Verify account',
				body: 'Visit https://app.example.test/verify?token=secret',
			});
		});
		expect(log).toHaveBeenCalledTimes(1);
		expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
			channel: 'mail',
			to: 'recipient@example.test',
			body: 'Visit [redacted-url]',
		});
	} finally {
		await app.stop();
		log.mockRestore();
	}
});

test('mail bindings reject unknown drivers and missing custom capabilities instead of falling back', () => {
	for (const options of [
		{ driver: 'unknown' },
		{ driver: 'custom' },
		{ driver: 'custom', mail: null },
		{ driver: 'custom', mail: {} },
		{ driver: 'custom', mail: { send: true } },
	]) {
		expect(() => createMailBindings(options as never)).toThrow(
			'Unknown mail driver or missing custom send capability.',
		);
	}
});

test('SMTP binding validates and captures settings before startup without opening a transport', async () => {
	const smtp = { host: '127.0.0.1', port: 1, from: 'sender@example.test', secure: false };

	const bindings = createMailBindings({ driver: 'smtp', smtp });

	smtp.host = '';
	smtp.port = -1;
	const app = createApplication({ providers: [], services: bindings });

	try {
		await app.start();
		await app.run(async (scope) => {
			expect(scope.resolve(MAIL_TOKEN)).toBeInstanceOf(Mailer);
		});
	} finally {
		expect((await app.stop()).successful).toBe(true);
	}
});

test('the log driver shows the link of an account mail in development only, and no other link', async () => {
	const log = spyOn(console, 'log').mockImplementation(() => {});

	const link = 'Visit https://app.example.test/verify?token=secret';

	const message = () => ({ to: 'recipient@example.test', subject: 'Verify', body: link });

	const logged = () => JSON.parse(String(log.mock.calls.at(-1)?.[0])).body;

	try {
		for (const [environment, account] of [
			[{ APP_ENV: 'local' }, link],
			[{ APP_ENV: 'development' }, link],
			[{ APP_ENV: 'production' }, 'Visit [redacted-url]'],
			[{ APP_ENV: 'staging' }, 'Visit [redacted-url]'],
			[{ APP_ENV: 'local', NODE_ENV: 'production' }, 'Visit [redacted-url]'],
			[{ APP_ENV: 'test' }, 'Visit [redacted-url]'],
			[{}, 'Visit [redacted-url]'],
		] as const) {
			const driver = createMailDriver(environment);

			await deliverAccountMail(driver, message(), 'Registration verification');
			expect(logged()).toBe(account);
			await driver.send(message());
			expect(logged()).toBe('Visit [redacted-url]');
		}
	} finally {
		log.mockRestore();
	}
});
