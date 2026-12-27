import { defineAccountModel, field } from '#core/database/modelAuthoring';

/** The users model of an application with accounts, with the field workspaces and SCIM need. */
export class User extends defineAccountModel({ fields: { tenant_id: field.number() } }) {}
