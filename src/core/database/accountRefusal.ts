import type { TableBinding } from './definitions.ts';
import { getBindingPorts } from './ormInternal';

const REFUSALS = {
	create: () =>
		'An account is created by registration or an invitation, by accounts.create() in a seed or command, or by app.user() in a test, not by a query in the scope of a workspace.',
	update: (model: string) =>
		`An account is changed with ${model}.updateProfile(id, values), not in the scope of a workspace.`,
	delete: () =>
		'An account is not deleted in the scope of a workspace, because it can belong to others: remove the member instead.',
};

/**
 * Why the scope wrote no row of the account model, and what does: with workspaces it only reads
 * accounts. No reason for any other model.
 */
function accountRefusal<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	action: keyof typeof REFUSALS,
): Error | undefined {
	const { accounts, modelDefinition } = getBindingPorts(binding);

	return (
		accounts?.inAccount && modelDefinition && new Error(REFUSALS[action](modelDefinition.name))
	);
}

export { accountRefusal };
