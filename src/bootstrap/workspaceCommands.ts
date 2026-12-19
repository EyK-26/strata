import type { TransactionSession } from '@getstrata/core/database/session';
import type { TenantContext } from '@getstrata/core/tenant/tenantContext';

/** Workspaces use explicit stable slugs for storage and administration. */
export async function insertWorkspace(
	db: TransactionSession,
	slug: string,
): Promise<TenantContext> {
	if (typeof slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 63) {
		throw new TypeError(
			'Workspace slug must contain 1–63 lowercase letters, digits and internal hyphens.',
		);
	}

	const [workspace] = await db.execute<TenantContext>({
		text: 'INSERT INTO tenant (slug) VALUES ($1) ON CONFLICT (slug) DO NOTHING RETURNING id, slug',
		params: [slug],
	});

	if (!workspace) {
		throw new Error('A workspace with that slug already exists.');
	}

	return Object.freeze(workspace);
}
