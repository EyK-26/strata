import { expect, test } from 'bun:test';

import { createFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';
import { orderedColumns, TableCipher } from '#core/database/encryptedColumns';
import { encryptedStores } from '#core/database/encryptedStores';
import { encrypted } from '#core/database/modelAuthoring';
import { op } from '#core/database/queryExpression';
import { defineTable } from '#core/database/table';

type Row = { id: number; secret: string; secret_lookup: string; name: string };

const keyring = createFieldEncryptionKeyring({
	activeKeyId: 'first',
	encryptionKeys: { first: Buffer.alloc(32, 17) },
	lookupKey: Buffer.alloc(32, 51),
});

const cipher = new TableCipher('t', 'id', { secret: { lookup: 'secret_lookup' } }, keyring);

const hash = cipher.lookup('secret', 'a');

test('ordered columns are read from every form of orderBy', () => {
	expect(orderedColumns<Row>(undefined)).toEqual([]);
	expect(orderedColumns<Row>([{ column: 'name', direction: 'ASC' }])).toEqual(['name']);
	expect(orderedColumns<Row>({ column: 'secret', direction: 'ASC' })).toEqual(['secret']);
	expect(orderedColumns<Row>({ name: 'asc' })).toEqual(['name']);
});

test('only a string or null is stored', () => {
	expect(() => cipher.seal({ secret: 7 })).toThrow('takes a string or null');
	expect(cipher.seal({ secret: undefined, name: 'x' })).toEqual({ secret: undefined, name: 'x' });
});

test('equality filters read the lookup, wherever they are written', () => {
	const filter = (where: object) => cipher.filters<Row>(where, []).where;

	expect(filter({ secret: 'a' })).toEqual({ secret_lookup: hash });
	expect(filter({ 't.secret': null })).toEqual({ 't.secret': null });
	expect(filter({ 't.secret': 'a' })).toEqual({ 't.secret_lookup': hash });
	expect(filter({ 'other.secret': 'a' })).toEqual({ 'other.secret': 'a' });
	expect(filter({ secret: op({ eq: 'a' }) })).toEqual({ secret_lookup: op({ eq: hash }) });
	expect(filter({ secret: op({ eq: 'a', in: ['a'] }) })).toEqual({
		secret_lookup: op({ eq: hash, in: [hash] }),
	});
	expect(filter({ secret: op({ in: [null, 'a'] }) })).toEqual({
		secret_lookup: op({ in: [null, hash] }),
	});
	expect(cipher.filters<Row>(undefined, [{ kind: 'and', exists: {} } as never]).whereNodes).toEqual(
		[{ kind: 'and', exists: {} } as never],
	);
	expect(() => filter({ secret: 7 })).toThrow('takes a string or null');
	expect(
		cipher.filters<Row>(undefined, [
			{ kind: 'or', group: [{ kind: 'and', where: { secret: 'a' } }] },
		]).whereNodes,
	).toEqual([{ kind: 'or', group: [{ kind: 'and', where: { secret_lookup: hash } }] }]);
	for (const node of [
		{ kind: 'and', fullText: { columns: ['secret'], query: 'a' } },
		{ kind: 'and', compareRow: { columns: ['id', 'secret'], values: [1, 'a'], operator: 'gt' } },
	]) {
		expect(() => cipher.filters<Row>(undefined, [node as never])).toThrow('compare or search');
	}
});

test('every other read of a stored value is refused', () => {
	const column = { table: 't', column: 'secret' };

	for (const [options, use] of [
		[{ having: { secret: 1 } }, 'filter groups by'],
		[{ joins: [{ on: [{ left: column, right: { table: 'o', column: 'id' } }] }] }, 'join on'],
		[{ joins: [{ on: [{ left: { table: 'o', column: 'id' }, right: column }] }] }, 'join on'],
		[{ select: [{ kind: 'column', ...column, as: 'other' }] }, 'select an expression of'],
		[{ select: [{ kind: 'textColumn', ...column }] }, 'select an expression of'],
	] as const) {
		expect(() => cipher.check<Row>(options as never)).toThrow(use);
	}

	cipher.check<Row>({ select: [{ kind: 'column', ...column }] } as never);
});

test('a declaration the table cannot honour is refused', () => {
	const table = (columns: Record<string, unknown>) => () =>
		defineTable<Row, 'id'>({
			name: 't',
			primaryKey: 'id',
			columns: ['id', 'secret', 'secret_lookup', 'name'],
			encrypted: columns as never,
		});

	for (const columns of [
		{ id: {} },
		{ missing: {} },
		{ secret: { other: true } },
		{ secret: { normalize: 'lower' } },
	]) {
		expect(table(columns)).toThrow('Invalid encrypted column');
	}

	for (const columns of [
		{ secret: { lookup: 'id' } },
		{ secret: { lookup: 'missing' } },
		{ secret: { lookup: 7 } },
		{ secret: { lookup: 'name' }, name: {} },
	]) {
		expect(table(columns)).toThrow('must be a column of its own');
	}

	expect(() => encrypted({ search: true } as never)).toThrow('Unknown encrypted() option');
	expect(() => keyring.lookup('a', 'bad purpose')).toThrow('Invalid field encryption purpose');
	expect(() =>
		encryptedStores({} as never, { mfa: false, webhooks: false, workspaces: false }),
	).toThrow('Unattached database session');
});

test('a lookup column is computed, so a write that names it is refused', () => {
	for (const values of [{ secret_lookup: hash }, { secret: 'a', secret_lookup: null }]) {
		expect(() => cipher.seal(values)).toThrow(
			't.secret_lookup is computed from t.secret: write secret.',
		);
	}
});
