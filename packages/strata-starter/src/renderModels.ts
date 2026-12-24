/** A single typed field declaration supplies the row type and runtime column metadata. */
import type { StarterFeaturePlan } from './featurePlan.ts';

function renderModel(
	name: string,
	table: string,
	fields: Record<string, string>,
	fillable: readonly string[],
	hidden: readonly string[] = [],
): string {
	return `import { defineModel, field, type ModelAttributes } from "@getstrata/core/database/model";

class ${name} extends defineModel({
  table: "${table}",
  fields: {
${Object.entries(fields)
	.map(([column, type]) => `    ${column}: ${type},`)
	.join('\n')}
  },
  defaultOrderBy: { column: "id", direction: "ASC" },
}) {
  static $fillable = ${JSON.stringify(fillable)} as const;
${hidden.length ? `  static $hidden = ${JSON.stringify(hidden)} as const;\n` : ''}  // Timestamp columns use database defaults; no client timestamp is sent.
  static $timestamps = false;
}

type ${name}Record = ModelAttributes<${name}>;

export type { ${name}Record };
export { ${name} };
`;
}

function renderUserModel(plan: StarterFeaturePlan): string {
	return renderModel(
		'User',
		'users',
		{
			id: 'field.number()',
			name: 'field.string()',
			email: 'field.string()',
			email_lookup: 'field.string()',
			password: 'field.string()',
			is_admin: 'field.boolean()',
			is_active: 'field.boolean()',
			auth_version: 'field.number()',
			...(plan.decisions.schemaTenants ? { tenant_id: 'field.number()' } : {}),
			mfa_secret: 'field.nullable(field.string())',
			mfa_enabled: 'field.boolean()',
			mfa_recovery_codes: 'field.nullable(field.string())',
			mfa_last_totp_step: 'field.nullable(field.string())',
			session_valid_after: 'field.nullable(field.timestamp())',
			email_verified_at: 'field.nullable(field.timestamp())',
			created_at: 'field.timestamp()',
			updated_at: 'field.timestamp()',
		},
		['name'],
		['password', 'email_lookup', 'mfa_secret', 'mfa_recovery_codes', 'mfa_last_totp_step'],
	);
}

function renderUserFactory(plan: StarterFeaturePlan): string {
	return `import { hashPassword } from "@getstrata/core/auth/password";
import { createFactory, type FactoryPersist } from "@getstrata/core/database/factory";
import type { User, UserRecord } from "../../models/User.ts";

type EmailColumns = (email: string) => { email: string; email_lookup?: string };

function plaintextEmailColumns(email: string) {
  const normalized = email.trim().toLowerCase();

  return { email: normalized, email_lookup: normalized };
}

/**
 * Explicit credentials and persistence keep test data local to its invocation. Persisted rows
 * store the email through \`emailColumns\`; pass the account services' \`accounts.emailColumns\`
 * when field encryption is on.
 */
export async function createUserFactory(password: string, ${plan.decisions.schemaTenants ? 'tenantId: number, ' : ''}persist?: FactoryPersist<UserRecord, User>, emailColumns: EmailColumns = plaintextEmailColumns) {
  const hashedPassword = await hashPassword(password);

  const definition = () => {
    const email = \`user-\${crypto.randomUUID()}@example.test\`;

    return {
      name: "Test User",
      email,
      email_lookup: email,
      password: hashedPassword,
      is_admin: false,
      is_active: true,
      auth_version: 0,
${plan.decisions.schemaTenants ? '        tenant_id: tenantId,\n' : ''}      mfa_secret: null,
      mfa_enabled: false,
      mfa_recovery_codes: null,
      mfa_last_totp_step: null,
      session_valid_after: null,
      email_verified_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
  };

  type FactoryRecord = Pick<UserRecord, keyof ReturnType<typeof definition>> & Partial<UserRecord>;

  return createFactory<FactoryRecord, User>({
    definition,
    persist: persist && (values => persist({ ...values, ...emailColumns(String(values.email ?? "")) })),
  });
}
`;
}

function renderModelsRegister(): string {
	return `import { User } from "./User.ts";

/** The application's models. The framework registers the account models itself. */
export const modelDefinitions = Object.freeze([User]);
`;
}

export { renderModelsRegister, renderUserFactory, renderUserModel };
