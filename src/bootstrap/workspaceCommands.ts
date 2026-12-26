import type { TransactionSession } from '#core/database/session';
import type { TenantContext } from '#core/tenant/tenantContext';

/** One DNS label, so that a slug can name a subdomain. */
function isWorkspaceSlug(slug: unknown): slug is string {
	return typeof slug === 'string' && slug.length <= 63 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug);
}

/** How many workspaces an account can own before `services.workspaces` refuses another. */
export const WORKSPACES_PER_ACCOUNT = 10;

/** Workspaces use explicit stable slugs for storage and administration. */
export { isWorkspaceSlug };

export async function insertWorkspace(
	db: TransactionSession,
	slug: string,
): Promise<TenantContext> {
	if (!isWorkspaceSlug(slug)) {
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
