import { expect, test } from 'bun:test';

import { filtersColumn, type WhereNode } from '#core/database/whereBuilder';

type Row = { id: number; email: string; name: string };

test('a predicate that reads a column is found wherever it is written', () => {
	const reads = (node: WhereNode<Row>) => filtersColumn([node], ['email']);

	expect(reads({ kind: 'and', where: { email: 'a' } })).toBe(true);
	expect(reads({ kind: 'or', group: [{ kind: 'and', where: { email: 'a' } }] })).toBe(true);
	expect(reads({ kind: 'and', compareRow: { columns: ['id', 'email'] } } as never)).toBe(true);
	expect(reads({ kind: 'and', fullText: { columns: ['name'] } } as never)).toBe(false);
	expect(reads({ kind: 'and', exists: {} } as never)).toBe(false);
});
