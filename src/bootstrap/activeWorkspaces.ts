import type { ExecutionEnvelope } from '@getstrata/core/contracts/application';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';

/**
 * Visit every active workspace in turn, listed a page at a time over the operations connection.
 * `check` runs before each page and each visit, and stops the walk by throwing.
 */
export async function forEachActiveWorkspace(
	operations: PersistenceInvocation,
	envelope: ExecutionEnvelope,
	check: () => unknown,
	visit: (workspace: { readonly id: number; readonly slug: string }) => Promise<void>,
): Promise<void> {
	let cursor = 0;

	for (;;) {
		await check();

		const page = await operations(envelope, ({ database }) =>
			database.execute<{ id: number; slug: string }>({
				text: "SELECT id, slug FROM tenant WHERE status = 'active' AND id > $1 ORDER BY id LIMIT 100",
				params: [cursor],
			}),
		);

		for (const workspace of page) {
			await check();
			await visit(workspace);
			cursor = workspace.id;
		}

		if (page.length < 100) {
			return;
		}
	}
}
