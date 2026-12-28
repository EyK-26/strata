import type { Decisions } from './decisions.ts';

/** The account columns and the secrets among them are the framework's. */
function renderUserModel({ workspaces }: Pick<Decisions, 'workspaces'>): string {
	return `import { defineAccountModel, type ModelAttributes } from "@getstrata/framework/model";

${
	workspaces
		? `/**
 * Add your own \`users\` columns to \`fields\` and change them with \`User.updateProfile(id, values)\`.
 * They are the account's in every workspace: keep what one workspace stores about a member in a
 * workspace table with a \`user_id\`.
 */`
		: `/**
 * Add your own \`users\` columns to \`fields\` and change them with \`User.updateProfile(id, values)\`.
 */`
}
class User extends defineAccountModel({ fields: {} }) {}

type UserRecord = ModelAttributes<User>;

export type { UserRecord };
export { User };
`;
}

export { renderUserModel };
