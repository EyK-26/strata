import type { Decisions } from './decisions.ts';

/** The account columns and the secrets among them are the framework's. */
function renderUserModel(decisions: Decisions): string {
	const fields = decisions.rls ? '{ tenant_id: field.number() }' : '{}';

	return `import { defineAccountModel${decisions.rls ? ', field' : ''}, type ModelAttributes } from "@getstrata/framework/model";

/** Add your own \`users\` columns to \`fields\`. */
class User extends defineAccountModel({ fields: ${fields} }) {}

type UserRecord = ModelAttributes<User>;

export type { UserRecord };
export { User };
`;
}

export { renderUserModel };
