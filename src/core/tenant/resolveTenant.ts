import { quoteIdentifier } from '../database/querySql';
import type { DatabaseSession, TransactionSession } from '../database/session';

import type { TenantContext } from './tenantContext';

/** The workspace with that id, unless it is suspended. */
export async function resolveTenant(
	selected: DatabaseSession | TransactionSession,
	tenantId: number,
): Promise<TenantContext | null> {
	const q = quoteIdentifier;

	const rows = await selected.execute<{ id: number; slug: string }>({
		text: `SELECT ${q('id')}, ${q('slug')} FROM ${q('tenant')} WHERE ${q('id')} = $1 AND ${q('status')} = 'active'`,
		params: [tenantId],
	});

	const row = rows[0];

	return row ? { id: row.id, slug: row.slug } : null;
}
