import { expect, test } from 'bun:test';

import { establishedAuthReader, runWithEstablishedAuth } from '#core/auth/authReader';
import { absentAuth, authenticatedAuth } from '#core/auth/guard';

test('established authentication outcomes retain the installed request and never invent a principal', async () => {
	const request = new Request('http://scope.test/');

	const other = new Request('http://scope.test/');

	const user = { id: 19, role: 'viewer', isActive: true, authVersion: 0 };

	await expect(establishedAuthReader.authenticate(request)).rejects.toThrow('scope mismatch');
	await runWithEstablishedAuth(request, { user, credentialSource: 'bearer' }, async () => {
		await Promise.resolve();
		expect(await establishedAuthReader.authenticate(request)).toEqual(
			authenticatedAuth(user, 'bearer'),
		);
		await expect(establishedAuthReader.authenticate(other)).rejects.toThrow('scope mismatch');
		await runWithEstablishedAuth(other, { user: null, credentialSource: null }, async () => {
			expect(await establishedAuthReader.authenticate(other)).toEqual(absentAuth);
		});
		expect(await establishedAuthReader.authenticate(request)).toEqual(
			authenticatedAuth(user, 'bearer'),
		);
	});
	await expect(establishedAuthReader.authenticate()).rejects.toThrow('scope mismatch');
});
