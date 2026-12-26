import { expect, spyOn, test } from 'bun:test';

import { deliverAccountMail } from '../../src/bootstrap/auth/accountDelivery';
import { createMailDriver } from '../../src/core/mail/mailer';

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
