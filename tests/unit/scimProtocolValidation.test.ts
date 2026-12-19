import { expect, test } from 'bun:test';

import {
	patchScimProfile,
	readScimBody,
	readScimProfile,
	SCIM_ENTERPRISE,
	SCIM_PATCH,
	SCIM_USER,
	scimDisplayName,
	scimFilter,
	scimPage,
	scimTag,
	scimTagMatches,
} from '../../src/bootstrap/auth/scimProtocol';

const origin = 'https://directory.example.test/scim/v2/Users';

function fromJson(body: string, mediaType = 'application/scim+json') {
	return new Request(origin, { method: 'POST', headers: { 'content-type': mediaType }, body });
}

const original = {
	userName: 'avery@example.test',
	email: 'alternate@example.test',
	emailType: 'home',
	name: { givenName: 'Avery', familyName: 'Example' },
	displayName: 'Avery E.',
	externalId: 'directory-42',
	active: true,
};

function patch(...Operations: unknown[]) {
	return patchScimProfile({ Operations }, 'resource-id', original);
}

test('SCIM accepts its JSON media types and requires the applicable schema', async () => {
	const body = { schemas: [SCIM_USER, SCIM_ENTERPRISE], userName: 'avery@example.test' };

	await expect(
		readScimBody(fromJson(JSON.stringify(body), 'Application/JSON; charset=UTF-8'), SCIM_USER),
	).resolves.toEqual(body);
	await expect(readScimBody(fromJson('{'), SCIM_USER)).rejects.toMatchObject({
		status: 400,
		scimType: 'invalidSyntax',
		message: 'Invalid JSON body.',
	});
	await expect(readScimBody(fromJson('{}', 'text/plain'), SCIM_USER)).rejects.toMatchObject({
		status: 415,
		message: 'Use application/scim+json or application/json.',
	});

	for (const input of [
		null,
		[],
		{},
		{ schemas: SCIM_PATCH },
		{ schemas: [SCIM_PATCH] },
		{ schemas: [SCIM_USER, 7] },
	]) {
		await expect(readScimBody(fromJson(JSON.stringify(input)), SCIM_USER)).rejects.toMatchObject({
			status: 400,
			scimType: 'invalidSyntax',
			message: 'The applicable SCIM schema is required.',
		});
	}
});

test('SCIM validates profile values and selects exactly one normalized provisioning email', () => {
	expect(readScimProfile({ userName: '  Avery@Example.Test ' })).toEqual({
		userName: 'Avery@Example.Test',
		email: 'avery@example.test',
		emailType: null,
		name: {},
		displayName: null,
		externalId: null,
		active: true,
	});
	const home = { value: 'HOME@Example.test' };

	const work = { value: ' WORK@Example.test ', type: ' WORK ' };

	const explicit = { value: 'EXPLICIT@Example.test', type: 'other', primary: true };

	expect(readScimProfile({ userName: 'avery', emails: [home, work, explicit] })).toMatchObject({
		email: 'explicit@example.test',
		emailType: 'other',
	});
	expect(readScimProfile({ userName: 'avery', emails: [home, work] })).toMatchObject({
		email: 'work@example.test',
		emailType: 'work',
	});
	expect(readScimProfile({ userName: 'avery', emails: [home] })).toMatchObject({
		email: 'home@example.test',
		emailType: null,
	});
	expect(readScimProfile({ userName: 'avery@example.test', emails: [] }, original)).toMatchObject({
		email: 'avery@example.test',
		emailType: null,
	});
	expect(
		readScimProfile(
			{ userName: 'avery-42', active: 'TRUE', displayName: ' Avery ', externalId: ' A-42 ' },
			{ ...original, active: false },
		),
	).toEqual({
		...original,
		userName: 'avery-42',
		displayName: 'Avery',
		externalId: 'A-42',
		active: true,
	});

	for (const [change, detail] of [
		[{ userName: 'unqualified' }, 'A valid primary email address is required.'],
		[
			{ userName: 'x'.repeat(255) },
			'userName must be a non-empty string of at most 254 characters.',
		],
		[{ displayName: '   ' }, 'displayName must be a non-empty string of at most 254 characters.'],
		[{ externalId: 'a\nb' }, 'externalId must be a non-empty string of at most 254 characters.'],
		[{ name: [] }, 'name must be an object.'],
		[
			{ name: { middleName: null } },
			'name.middleName must be a non-empty string of at most 254 characters.',
		],
		[{ active: 1 }, 'active must be true or false.'],
		[{ emails: {} }, 'emails must be an array of at most 32 entries.'],
		[
			{ emails: Array.from({ length: 33 }, () => home) },
			'emails must be an array of at most 32 entries.',
		],
		[{ emails: [null] }, 'Each email must contain a value and an optional boolean primary.'],
		[
			{ emails: [{ ...home, primary: 'true' }] },
			'Each email must contain a value and an optional boolean primary.',
		],
		[
			{ emails: [{ ...home, type: 'x'.repeat(65) }] },
			'Email type must be a non-empty string of at most 64 characters.',
		],
		[{ emails: [explicit, { ...work, primary: true }] }, 'At most one email can be primary.'],
	] as const) {
		expect(() => readScimProfile({ userName: original.userName, ...change })).toThrow(detail);
	}

	expect(scimDisplayName(original)).toBe('Avery E.');
	expect(
		scimDisplayName({
			...original,
			displayName: null,
			name: { ...original.name, formatted: 'Dr. Example' },
		}),
	).toBe('Dr. Example');
	expect(scimDisplayName({ ...original, displayName: null })).toBe('Avery Example');
	expect(scimDisplayName({ ...original, displayName: null, name: {} })).toBe('avery@example.test');
});

test('SCIM patch preserves unaddressed fields and applies name and email operations in order', () => {
	const changed = patch(
		{ op: 'add', path: 'name', value: { honorificPrefix: 'Dr.' } },
		{ op: 'replace', path: 'displayName', value: ' Doctor Avery ' },
		{ op: 'remove', path: 'externalId' },
		{ op: 'replace', path: 'id', value: 'resource-id' },
		{ op: 'replace', path: 'username', value: ' new@example.test ' },
		{ op: 'remove', path: 'emails[type eq "work"].value' },
	);

	expect(changed).toEqual({
		...original,
		name: { ...original.name, honorificPrefix: 'Dr.' },
		displayName: 'Doctor Avery',
		externalId: null,
		userName: 'new@example.test',
	});
	expect(patch({ op: 'replace', path: 'name', value: { formatted: 'Dr. Avery' } }).name).toEqual({
		formatted: 'Dr. Avery',
	});
	expect(patch({ op: 'remove', path: 'name' }, { op: 'remove', path: 'displayName' })).toEqual({
		...original,
		name: {},
		displayName: null,
	});
	expect(patch({ op: 'replace', path: 'emails', value: [{ value: 'new@example.test' }] })).toEqual({
		...original,
		email: 'new@example.test',
		emailType: null,
	});
	expect(patch({ op: 'remove', path: 'emails' })).toEqual({
		...original,
		email: original.userName,
		emailType: null,
	});
	expect(
		patch({ op: 'replace', path: 'emails[type eq "home"]', value: { value: 'NEW@Example.Test' } }),
	).toEqual({ ...original, email: 'new@example.test' });
	expect(
		patch({ op: 'add', path: 'emails[type eq "work"]', value: [{ value: 'new@example.test' }] }),
	).toEqual({ ...original, email: 'new@example.test', emailType: 'work' });
	expect(patch({ op: 'remove', path: 'emails[type eq "home"].value' })).toEqual({
		...original,
		email: original.userName,
		emailType: null,
	});
	expect(patch({ op: 'replace', path: 'emails.value', value: 'new@example.test' })).toEqual({
		...original,
		email: 'new@example.test',
	});
	expect(
		patch({
			op: 'add',
			value: {
				schemas: [SCIM_USER],
				title: 'Director',
				meta: { resourceType: 'User' },
				[SCIM_ENTERPRISE]: { department: 'Engineering' },
			},
		}),
	).toEqual(original);
	expect(original.name).toEqual({ givenName: 'Avery', familyName: 'Example' });
});

test('SCIM rejects invalid patch operations without changing the prior profile', () => {
	for (const Operations of [
		undefined,
		[],
		Array.from({ length: 101 }, () => ({ op: 'remove', path: 'meta' })),
	]) {
		expect(() => patchScimProfile({ Operations }, 'resource-id', original)).toThrow(
			'Supply between one and 100 patch operations.',
		);
	}

	expect(patch(...Array.from({ length: 100 }, () => ({ op: 'remove', path: 'meta' })))).toEqual(
		original,
	);

	for (const [operation, detail] of [
		[null, 'Each patch operation requires an op.'],
		[{ op: 'move', path: 'name' }, 'Use the add, replace, or remove patch operation.'],
		[{ op: 'replace', value: [] }, 'Supply a path or a profile object.'],
		[{ op: 'remove', value: { displayName: 'Avery' } }, 'Supply a path or a profile object.'],
		[
			{ op: 'add', path: 'x'.repeat(513) },
			'Patch path must be a non-empty string of at most 512 characters.',
		],
		[{ op: 'remove', path: 'id' }, 'id is read-only.'],
		[{ op: 'remove', path: 'active' }, 'The attribute cannot be removed.'],
		[
			{ op: 'replace', path: 'emails[type eq "work"].value', value: 'new@example.test' },
			'No matching email needs replacement.',
		],
		[{ op: 'add', path: 'name.unknown', value: 'Example' }, 'Unsupported patch path.'],
	] as const) {
		expect(() =>
			patch({ op: 'replace', path: 'name.givenName', value: 'Changed' }, operation),
		).toThrow(detail);
	}

	expect(original.name).toEqual({ givenName: 'Avery', familyName: 'Example' });
});

test('SCIM validates filters and clamps integer page bounds', () => {
	expect(scimFilter(null)).toBeNull();
	expect(scimFilter('   ')).toBeNull();
	expect(scimFilter(' EXTERNALID EQ " directory-\\"42 " ')).toEqual({
		attribute: 'externalid',
		value: 'directory-"42',
	});

	for (const filter of ['active eq "true"', 'id eq "\\q"', 'externalId eq ""']) {
		expect(() => scimFilter(filter)).toThrow(
			expect.objectContaining({ status: 400, scimType: 'invalidFilter' }),
		);
	}

	expect(scimPage(new URL(origin))).toEqual({ startIndex: 1, count: 200 });
	expect(scimPage(new URL(`${origin}?startIndex=-7&count=-1`))).toEqual({
		startIndex: 1,
		count: 0,
	});
	expect(scimPage(new URL(`${origin}?startIndex=%2B12&count=201`))).toEqual({
		startIndex: 12,
		count: 200,
	});

	for (const query of ['count=1e2', 'startIndex=2.5', 'count=9007199254740992']) {
		expect(() => scimPage(new URL(`${origin}?${query}`))).toThrow(
			expect.objectContaining({ status: 400, scimType: 'invalidValue' }),
		);
	}
});

test('SCIM resource tags identify a representation and match conditional request lists', () => {
	const version = scimTag({ id: 'resource-id', active: true });

	expect(version).toMatch(/^"[\w-]{43}"$/);
	expect(scimTag({ id: 'resource-id', active: true })).toBe(version);
	expect(scimTag({ id: 'resource-id', active: false })).not.toBe(version);
	expect(scimTagMatches(`"different", W/${version}`, version)).toBeTrue();
	expect(scimTagMatches('*', version)).toBeTrue();
	expect(scimTagMatches('"different"', version)).toBeFalse();
	expect(scimTagMatches(null, version)).toBeFalse();
});
