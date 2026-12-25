/** Compiled against source and installed bootstrap declarations; not executed. */
import type { ApplicationDefinition } from '@getstrata/bootstrap/application';
import { createTestApp, createTestClient } from '@getstrata/bootstrap/testing';

export async function testClientContract(app: ApplicationDefinition): Promise<void> {
	const test = await createTestApp(app, { environment: {} });

	const browser = test.client();

	browser.actingAs({ bearer: 'synthetic-credential' }).asGuest();
	await browser.withCsrf('/api/v1/auth/csrf');
	await browser.postJson('/items', { name: 'Example' });
	await browser.postForm('/login', { email: 'example@test.invalid' });
	await createTestClient(test.app, { environment: {}, origin: 'https://test.invalid' }).close();
	await test.stop();
	// @ts-expect-error Identity injection is not a test authentication capability.
	browser.actingAs({ id: 1, role: 'admin' });
}
