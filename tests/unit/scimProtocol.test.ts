import { expect, test } from 'bun:test';

import {
	patchScimProfile,
	readScimBody,
	readScimProfile,
	SCIM_USER,
	scimFilter,
	scimTagMatches,
} from '../../src/bootstrap/auth/scimProtocol';

const sample = {
	schemas: [SCIM_USER],
	userName: 'user-name',
	externalId: 'directory-123',
	name: { givenName: 'Avery', familyName: 'Example' },
	emails: [
		{ value: 'primary@example.test', type: 'work', primary: true },
		{ value: 'alternate@example.test', type: 'home', primary: false },
	],
};

function body(data: unknown, contentType = 'application/scim+json') {
	return new Request('https://app.example.test/scim/v2/Users', {
		method: 'POST',
		headers: { 'content-type': contentType },
		body: JSON.stringify(data),
	});
}

test('SCIM stores distinct directory username, external ID, primary email and names', async () => {
	const profile = readScimProfile(await readScimBody(body(sample), SCIM_USER));

	expect(profile).toEqual({
		userName: 'user-name',
		email: 'primary@example.test',
		emailType: 'work',
		name: { givenName: 'Avery', familyName: 'Example' },
		displayName: null,
		externalId: 'directory-123',
		active: true,
	});
	await expect(readScimBody(body(sample, 'text/plain'), SCIM_USER)).rejects.toMatchObject({
		status: 415,
	});
	await expect(readScimBody(body({ userName: sample.userName }), SCIM_USER)).rejects.toMatchObject({
		scimType: 'invalidSyntax',
	});
	expect(readScimProfile({ userName: sample.userName }, profile).name).toEqual(profile.name);
	expect(scimFilter('userName eq "user-name"')).toEqual({
		attribute: 'username',
		value: 'user-name',
	});
	expect(scimFilter('externalId eq "directory-123"')).toEqual({
		attribute: 'externalid',
		value: 'directory-123',
	});
});

test('SCIM accepts Entra dotted, filtered and string active operations and Okta pathless objects', () => {
	const profile = readScimProfile(sample);

	const deactivated = patchScimProfile(
		{
			Operations: [
				{ op: 'Replace', path: 'name.givenName', value: 'Jordan' },
				{ op: 'Remove', path: 'name.familyName' },
				{ op: 'Add', path: 'emails[type eq "work"].value', value: 'new@example.test' },
				{ op: 'Add', path: 'externalId', value: 'directory-200' },
				{
					op: 'Replace',
					path: 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department',
					value: 'Operations',
				},
				{ op: 'Replace', path: 'active', value: 'False' },
			],
		},
		'resource-id',
		profile,
	);

	expect(deactivated).toMatchObject({
		userName: 'user-name',
		name: { givenName: 'Jordan' },
		email: 'new@example.test',
		externalId: 'directory-200',
		active: false,
	});
	expect(deactivated.name.familyName).toBeUndefined();
	const reactivated = patchScimProfile(
		{
			Operations: [
				{
					op: 'replace',
					value: {
						id: 'resource-id',
						userName: 'updated-name',
						active: true,
						schemas: [SCIM_USER],
					},
				},
			],
		},
		'resource-id',
		deactivated,
	);

	expect(reactivated).toMatchObject({
		userName: 'updated-name',
		active: true,
		email: 'new@example.test',
	});
	expect(() =>
		patchScimProfile(
			{
				Operations: [
					{ op: 'replace', path: 'userName', value: 'changed-name' },
					{ op: 'replace', path: 'active', value: '0' },
				],
			},
			'resource-id',
			profile,
		),
	).toThrow('active must be true or false');
	expect(profile.userName).toBe('user-name');
	expect(() =>
		patchScimProfile(
			{ Operations: [{ op: 'replace', value: { id: 'other-id' } }] },
			'resource-id',
			profile,
		),
	).toThrow('id is read-only');
	expect(scimTagMatches('W/"match", "other"', '"match"')).toBe(true);
});
