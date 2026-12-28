import { defineAccountModel, field } from '#core/database/modelAuthoring';

/** The users model of an application without workspaces. */
export class User extends defineAccountModel() {}

/** The users model of an application with workspaces: an account has a home workspace. */
export class WorkspaceUser extends defineAccountModel({
	fields: { tenant_id: field.number() },
}) {}
