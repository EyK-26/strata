import { expect, test } from 'bun:test';

import { filteredColumns, type WhereNode } from '#core/database/whereBuilder';

type Row = { id: number; email: string; name: string };

test('the columns a predicate reads are found wherever it is written', () => {
	const reads = (node: unknown) => filteredColumns([node as WhereNode<Row>]);

	expect(reads({ kind: 'and', where: { email: 'a' } })).toEqual(['email']);
	expect(reads({ kind: 'or', group: [{ kind: 'and', where: { email: 'a' } }] })).toEqual(['email']);
	expect(reads({ kind: 'and', compareRow: { columns: ['id', 'email'] } })).toEqual(['id', 'email']);
	expect(reads({ kind: 'and', fullText: { columns: ['name'] } })).toEqual(['name']);
	expect(reads({ kind: 'and', exists: {} })).toEqual([]);
});
