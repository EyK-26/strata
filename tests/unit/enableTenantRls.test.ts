import { expect, test } from 'bun:test';

import { enableTenantRlsSql } from '#core/tenant/enableTenantRls';

test('row-level security refuses a table name that is no identifier', () => {
	expect(() => enableTenantRlsSql('notes; drop table users')).toThrow('Invalid SQL identifier');
	expect(() => enableTenantRlsSql('1notes')).toThrow('Invalid SQL identifier');
});
