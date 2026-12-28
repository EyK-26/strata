import { expect, test } from 'bun:test';

import { enableWorkspaceRlsSql } from '#core/workspace/enableWorkspaceRls';

test('row-level security refuses a table name that is no identifier', () => {
	expect(() => enableWorkspaceRlsSql('notes; drop table users')).toThrow('Invalid SQL identifier');
	expect(() => enableWorkspaceRlsSql('1notes')).toThrow('Invalid SQL identifier');
});
