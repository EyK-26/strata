import { expect, test } from 'bun:test';

import { applyCasts, defineModel, dehydrateValue, field, hydrateValue } from '#core/database/model';

import { withBoundDatabase } from '../../helpers/boundTableHarness';
import { UNOPENED_POSTGRES } from '../../helpers/isolatedPostgres';

test('public model casts preserve nullish values, date identity and JSON values', () => {
	for (const value of [null, undefined]) {
		expect(hydrateValue(value, 'json')).toBe(value);
		expect(dehydrateValue(value, 'json')).toBe(value);
		expect(hydrateValue(value, 'json-text')).toBe(value);
		expect(dehydrateValue(value, 'json-text')).toBe(value);
	}

	const date = new Date('2026-01-02T03:04:05Z');

	for (const cast of ['date', 'datetime'] as const) {
		expect(hydrateValue(date, cast)).toBe(date);
		expect(dehydrateValue(date, cast)).toBe(date);
		expect(hydrateValue(date.toISOString(), cast)).toEqual(date);
	}

	expect(dehydrateValue(date.toISOString(), 'datetime')).toEqual(date);
	expect(dehydrateValue('2026-01-02', 'date')).toEqual(new Date('2026-01-02T00:00:00Z'));

	const data = { count: 2 };

	expect(hydrateValue(data, 'json')).toBe(data);
	expect(hydrateValue(JSON.stringify(data), 'json')).toBe(JSON.stringify(data));
	expect(hydrateValue(JSON.stringify(data), 'json-text')).toEqual(data);
	expect(dehydrateValue(data, 'json')).toBe(data);
	expect(dehydrateValue(JSON.stringify(data), 'json')).toBe(JSON.stringify(data));
	expect(hydrateValue('existing-password-value', 'hashed')).toBe('existing-password-value');
});

test('public integer and boolean casts preserve their existing conversion rules', () => {
	for (const cast of ['int', 'integer'] as const) {
		expect(hydrateValue('', cast)).toBeNull();
		expect(dehydrateValue('', cast)).toBeNull();
		expect(hydrateValue('42', cast)).toBe(42);
		expect(dehydrateValue('42', cast)).toBe(42);
	}

	for (const cast of ['bool', 'boolean'] as const) {
		for (const value of [true, 1, '1', 'true']) {
			expect(hydrateValue(value, cast)).toBe(true);
		}

		for (const value of [false, 0, '0', 'false']) {
			expect(hydrateValue(value, cast)).toBe(false);
		}

		expect(dehydrateValue('false', cast)).toBe(true);
		expect(dehydrateValue(0, cast)).toBe(false);
	}
});

test('untyped callers retain the existing pass-through for unrecognized cast tags', () => {
	const data = { preserved: true };

	// Reflect models a JavaScript caller; the public CastType union remains narrow.
	expect(Reflect.apply(hydrateValue, undefined, [data, 'unrecognized'])).toBe(data);
	expect(Reflect.apply(dehydrateValue, undefined, [data, 'unrecognized'])).toBe(data);
});

test('cast maps preserve an uncast input and do not add absent columns', async () => {
	const input = { id: 1, count: '2' };

	expect(applyCasts(input, {}, 'hydrate')).toBe(input);
	expect(await applyCasts(input, {}, 'dehydrate')).toBe(input);
	const casts = { count: 'int', absent: 'json', unspecified: undefined } as const;

	expect(applyCasts(input, casts, 'hydrate')).toEqual({ id: 1, count: 2 });
	expect(await applyCasts(input, casts, 'dehydrate')).toEqual({ id: 1, count: 2 });
	expect(input).toEqual({ id: 1, count: '2' });
});

test('nested model serialization applies visibility and rejects cycles', async () => {
	class Member extends defineModel({
		table: 'serializable_members',
		fields: { id: field.number(), name: field.string(), private_note: field.string() },
	}) {
		static $timestamps = false;
		static $hidden = ['private_note'] as const;
	}

	await withBoundDatabase(
		{
			definition: { default: 'main', connections: { main: UNOPENED_POSTGRES }, models: [Member] },
			connection: {
				async unsafe() {
					throw new Error('No SQL expected for hydrated records.');
				},
			},
		},
		async (database) => {
			expect(() => Reflect.construct(Member, [])).toThrow('Models require a database session');
			const Members = database.model(Member);

			const lead = Members.hydrate({ id: 1, name: 'Lead', private_note: 'hidden parent' });

			const staff = Members.hydrate({ id: 2, name: 'Staff', private_note: 'hidden child' });

			const snapshot = lead.data;

			expect(snapshot).toEqual({ id: 1, name: 'Lead', private_note: 'hidden parent' });
			expect(lead.data).not.toBe(snapshot);
			lead.append('private_note');
			lead.setLoaded('primaryContact', staff);
			lead.setLoaded('group', [staff, null]);
			expect(lead.toArray()).toEqual({
				id: 1,
				name: 'Lead',
				primaryContact: { id: 2, name: 'Staff' },
				group: [{ id: 2, name: 'Staff' }, null],
			});
			expect(lead.toJSON()).toEqual(lead.toArray());
			expect(lead.makeVisible('private_note').toJSON()).toEqual({
				id: 1,
				name: 'Lead',
				private_note: 'hidden parent',
				primaryContact: { id: 2, name: 'Staff' },
				group: [{ id: 2, name: 'Staff' }, null],
			});
			expect(lead.makeHidden('private_note').toObject()).toEqual(snapshot);

			const when = new Date();

			const bytes = new Uint8Array([5, 6]);

			lead.setLoaded(
				'roster',
				Object.assign(Object.create(null), { entry: { contact: staff, when, bytes } }),
			);
			expect(lead.toJSON().roster).toEqual({
				entry: { contact: { id: 2, name: 'Staff' }, when, bytes },
			});
			for (const invalid of [new Map(), Symbol('private'), () => staff]) {
				lead.setLoaded('roster', { entry: invalid });
				expect(() => lead.toArray()).toThrow('unsupported');
			}

			lead.setLoaded('roster', null);
			staff.setLoaded('lead', lead);
			expect(() => lead.toArray()).toThrow('cyclic model relationship');
			staff.setLoaded('lead', null);
			expect(lead.toJSON().primaryContact).toEqual({ id: 2, name: 'Staff', lead: null });
		},
	);
});

test('one visibility policy applies to attributes, appends, and loaded relationships', async () => {
	const visible = ['id', 'label', 'caption'];

	const hidden = ['label', 'caption'];

	let captionReads = 0;

	class Entry extends defineModel({
		table: 'serializable_entries',
		fields: { id: field.number(), label: field.string(), detail: field.string() },
	}) {
		static $visible = visible;
		static $hidden = hidden;
		static $appends = ['caption', 'always_omitted'] as const;
		getCaptionAttribute() {
			captionReads++;

			return `Entry ${this.get('label')}`;
		}
		getAlwaysOmittedAttribute() {
			throw new Error('Filtered accessors must not run.');
		}
	}

	class Child extends defineModel({
		table: 'serializable_children',
		fields: { id: field.number(), confidential: field.string() },
	}) {
		static $visible = [] as const;
		static $hidden = ['confidential'] as const;
		override toJSON(): Record<string, unknown> {
			return { ...super.toJSON(), kind: 'child' };
		}
	}

	await withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
				models: [Entry, Child],
			},
			connection: {
				async unsafe() {
					throw new Error('Unexpected SQL.');
				},
			},
		},
		async (database) => {
			const entries = database.model(Entry);

			const values = { id: 1, label: 'one', detail: 'internal' };

			const first = entries.hydrate(values);

			const second = entries.hydrate({ ...values, id: 2 });

			const child = database.model(Child).hydrate({ id: 3, confidential: 'hidden' });

			first.setLoaded('child', child);
			first.append('child', 'caption');
			expect(first.makeHidden().makeVisible().toArray()).toEqual({ id: 1 });
			expect(captionReads).toBe(0);
			expect(first.makeVisible('label', 'caption', 'child').toJSON()).toEqual({
				id: 1,
				label: 'one',
				caption: 'Entry one',
				child: { id: 3, kind: 'child' },
			});
			expect(captionReads).toBe(1);
			expect(first.makeHidden('label', 'caption', 'child').toJSON()).toEqual({ id: 1 });
			expect(first.makeVisible('caption', 'detail').toJSON()).toEqual({
				id: 1,
				detail: 'internal',
				caption: 'Entry one',
			});
			await database.transaction(async (branch) => {
				const rebound = branch.model(Entry).bind(first);

				expect(rebound.toJSON()).toEqual(first.toJSON());
				rebound.makeHidden('detail').makeVisible('label');
				expect(rebound.toJSON()).toEqual({ id: 1, label: 'one', caption: 'Entry one' });
			});
			expect(first.toObject()).toEqual(values);
			expect(first.toJSON()).toEqual({ id: 1, detail: 'internal', caption: 'Entry one' });
			expect(second.toJSON()).toEqual({ id: 2 });
			expect(child.makeVisible('confidential').toJSON()).toEqual({
				id: 3,
				confidential: 'hidden',
				kind: 'child',
			});
			expect(visible).toEqual(['id', 'label', 'caption']);
			expect(hidden).toEqual(['label', 'caption']);
		},
	);
});
