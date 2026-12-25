import type { StarterFeaturePlan } from './featurePlan.ts';

/** The account columns and the secrets among them are the framework's. */
function renderUserModel(plan: StarterFeaturePlan): string {
	const fields = plan.decisions.schemaTenants ? '{ tenant_id: field.number() }' : '{}';

	return `import { defineAccountModel${plan.decisions.schemaTenants ? ', field' : ''}, type ModelAttributes } from "@getstrata/core/database/model";

/** Add your own \`users\` columns to \`fields\`. */
class User extends defineAccountModel({ fields: ${fields} }) {}

type UserRecord = ModelAttributes<User>;

export type { UserRecord };
export { User };
`;
}

export { renderUserModel };
