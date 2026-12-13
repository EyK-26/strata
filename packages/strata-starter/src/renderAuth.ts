import type { StarterFeaturePlan } from './featurePlan.ts';

function renderAuthDirectory(plan: StarterFeaturePlan): string | null {
	const layers = plan.layers;

	if (!plan.decisions.users) {
		return null;
	}

	const tokenLookup = plan.decisions.token
		? `
  async resolveUserFromToken(token: string) {
    if (!token || token.split(".").length === 3) {
      return null;
    }

    const hashed = hashApiToken(token, tokenPepper ?? "");

    const tokenRow = await withAuthIdentifier(ports, hashed, async (database) => {
      return await database.model(ApiToken).where({ token_hash: hashed }).first();
    });

    if (!tokenRow) {
      return null;
    }

    const expiresAt = tokenRow.get("expires_at");

    const expiry = expiresAt instanceof Date ? expiresAt.getTime() : Date.parse(String(expiresAt));

    if (!Number.isFinite(expiry) || expiry <= Date.now()) {
      return null;
    }

    let abilities: string[];

    try {
      const claims: unknown = JSON.parse(String(tokenRow.get("abilities")));

      if (!Array.isArray(claims) || claims.some((item) => typeof item !== "string" || !item || item === "*")) {
        return null;
      }

      abilities = claims;
    } catch {
      return null;
    }

    const user_id = Number(tokenRow.get("user_id"));

    const user = await withAuthIdentifier(ports, user_id, async (database) => {
      const account = await database.model(User).find(user_id);

      if (!account || !mapUserRow(account).is_active) {
        return null;
      }

      // Coalesce writes during bursts. A concurrent touch must never move the timestamp backwards.
      const last = tokenRow.get("last_used_at");

      if (!last || Date.now() - (last instanceof Date ? last.getTime() : Date.parse(String(last))) >= 60_000) {
        await database.model(ApiToken).repository().updateWhere({
          last_used_at: database.dialect.timestampValue(new Date()),
        }, { where: { id: tokenRow.get("id"), user_id, token_hash: hashed, last_used_at: last } });
      }

      return account;
    });

    if (!user) {
      return null;
    }

    const record = mapUserRow(user);

    return {
      id: user_id,
      isActive: record.is_active,
      authVersion: record.auth_version,
      role: record.role,
      mfaEnabled: record.mfa_enabled === true,
      abilities,
      tokenId: Number(tokenRow.get("id")),
      emailVerifiedAt: asTimestamp(user.get("email_verified_at")),
    };
  },`
		: `
  async resolveUserFromToken() {
    return null;
  },`;

	const hashImport = plan.decisions.token
		? `import { hashApiToken } from "@getstrata/core/auth/tokenHash";\n`
		: '';

	const apiTokenImport = plan.decisions.token
		? `import { ApiToken } from "../models/ApiToken.ts";\n`
		: '';

	const mfaReturn = layers.extras.mfa
		? `
    mfa_enabled: user.get("mfa_enabled") === true || user.get("mfa_enabled") === 1,
    mfa_secret: asNullableString(user.get("mfa_secret")),
    mfa_recovery_codes: asNullableString(user.get("mfa_recovery_codes")),`
		: '';

	const sessionReturn = `
    session_valid_after: asTimestamp(user.get("session_valid_after")),`;

	const nullableStringHelper = layers.extras.mfa
		? `
function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
`
		: '';

	const mfaKeys = layers.extras.mfa ? ` | "mfa_enabled" | "mfa_secret" | "mfa_recovery_codes"` : '';

	return `import type { AuthUser } from "@getstrata/core/auth/authContext";
import { verifyAccountPassword } from "@getstrata/core/auth/password";
import type { SelectedSession, ScopedPolicy } from "@getstrata/core/contracts/persistence";
${hashImport}import { AuthAccountNotFoundError, type AuthUserDirectory, type AuthUserRecord } from "@getstrata/core/contracts/authUserDirectory";

${apiTokenImport}import { User } from "../models/User.ts";

type LoadedUser = {
  get(key: "id" | "name" | "email" | "is_admin" | "email_verified_at" | "password" | "session_valid_after" | "is_active" | "auth_version"${mfaKeys}): unknown;
};

function mapRole(${layers.extras.mfa ? 'user' : '_user'}: LoadedUser): string {
  ${layers.extras.mfa ? 'return user.get("is_admin") === true && user.get("mfa_enabled") === true && user.get("email_verified_at") ? "admin" : "member";' : 'return "member";'}
}

function asTimestamp(value: unknown): Date | string | null {
  return value instanceof Date || typeof value === "string" ? value : null;
}
${nullableStringHelper}
export type StarterAuthUserRecord = AuthUserRecord & { is_active: boolean; auth_version: number };

function mapUserRow(user: LoadedUser): StarterAuthUserRecord {
  const active = user.get("is_active");

  const version = user.get("auth_version");

  if ((active !== true && active !== false && active !== 0 && active !== 1) || typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
    throw new Error("Account state missing or invalid. Apply the account-state migration before deploying auth readers.");
  }

  return {
    is_active: active === true || active === 1,
    auth_version: version,
    id: Number(user.get("id")),
    name: String(user.get("name") ?? ""),
    email: String(user.get("email") ?? ""),
    role: mapRole(user),
    email_verified_at: asTimestamp(user.get("email_verified_at")),
    password: String(user.get("password") ?? ""),${mfaReturn}${sessionReturn}
  };
}

export interface StarterAuthPersistence { readonly database: SelectedSession; readonly policy: ScopedPolicy }

export function withAuthIdentifier<T>(ports: StarterAuthPersistence, identifier: string | number, work: (database: SelectedSession) => T | Promise<T>): Promise<T> {
  if (!(typeof identifier === "number" ? Number.isSafeInteger(identifier) && identifier > 0 : typeof identifier === "string" && identifier.trim().length > 0)) {
    throw new TypeError("Auth operation requires a validated row identifier.");
  }

  return ${plan.decisions.rls ? 'ports.policy.run(ports.database, {kind: "identifier", identifier}, work)' : 'ports.database.transaction(work)'};
}

export function createStarterAuthDirectory(ports: StarterAuthPersistence${plan.decisions.token ? ', tokenPepper?: string' : ''}) {
async function findUserById(id: number) {
  return await withAuthIdentifier(ports, id, async (database) => {
    const user = await database.model(User).find(id);

    if (!user) {
      throw new AuthAccountNotFoundError();
    }

    return mapUserRow(user);
  });
}

async function findUserByEmail(email: string) {
  email = email.trim().toLowerCase();

  return await withAuthIdentifier(ports, email, async (database) => {
    const user = await database.model(User).where({ email }).first();

    return user ? mapUserRow(user) : null;
  });
}

return {
${tokenLookup}

  findByIdOrThrow: findUserById,

  findByEmail: findUserByEmail,

  async verifyCredentials(email: string, password: string): Promise<AuthUser | null> {
    const user = await findUserByEmail(email);

    const verified = await verifyAccountPassword(password, user?.password);

    if (!user?.is_active || !verified) {
      return null;
    }

    if ("mfa_enabled" in user && user.mfa_enabled) {
      return null;
    }

    return {
      id: user.id,
      isActive: user.is_active,
      authVersion: user.auth_version,
      role: user.role,
      emailVerifiedAt: user.email_verified_at ?? null,
    };
  },
} satisfies AuthUserDirectory;
}

export async function runWithLockedAuthUser<T>(ports: StarterAuthPersistence, id: number, operation: (record: StarterAuthUserRecord | null, child: StarterAuthPersistence) => Promise<T>): Promise<T> {
  return withAuthIdentifier(ports, id, async (database) => {
    const user = await database.model(User).where({ id }).lockForUpdate().first();

    return operation(user ? mapUserRow(user) : null, { ...ports, database });
  });
}
`;
}

function renderAuthConfig(plan: StarterFeaturePlan): string {
	const d = plan.decisions;

	return `import type { AuthRuntimeFeatures } from "@getstrata/bootstrap/auth/runtimeConfig";
import type { MetadataAuthOptions } from "@getstrata/bootstrap/providers/auth";
${d.saml ? 'import { readSamlEnvOptions } from "@getstrata/core/auth/saml/samlServiceProvider";\n' : ''}
export default {
  guards: ${JSON.stringify(d.authMechanisms)},
  users: ${d.users},
  cookie: ${d.cookie},
  token: ${d.token},
  jwt: ${d.jwt},
  signedUrls: ${d.signedUrls},${d.github ? '\n  github: true,' : ''}${d.oidc ? '\n  oidc: true,' : ''}${d.saml ? '\n  saml: readSamlEnvOptions,' : ''}${d.scim ? '\n  scim: true,' : ''}
} as const satisfies AuthRuntimeFeatures & { guards: MetadataAuthOptions["mechanisms"] };
`;
}

function renderAuthProvider(plan: StarterFeaturePlan): string {
	const views = plan.decisions.serverViews;

	const users = plan.decisions.users;

	const cookie = plan.decisions.cookie;

	const saml = plan.decisions.saml;

	return `import authConfig from "../config/auth.ts";
import { createAuthRuntimeConfig } from "@getstrata/bootstrap/auth/runtimeConfig";
import { AuthEvents } from "@getstrata/core/security/securityEvents";
import type { MetadataFactory } from "@getstrata/bootstrap/persistenceContracts";
${users ? 'import { createMetadataAuthManager, type MetadataAuthOptions } from "@getstrata/bootstrap/providers/auth";' : 'import type { MetadataAuthOptions } from "@getstrata/bootstrap/providers/auth";'}
${cookie ? 'import { createCookieSessionAuthManager, type CookieSessionAuthManager } from "@getstrata/bootstrap/web/session";\n' : ''}${users ? 'import { persistAcceptedTotpStep, persistConsumedRecoveryHash } from "@getstrata/core/auth/passwordLogin";\n' : 'import { AuthManager, GuestGuard } from "@getstrata/core/auth/guard";\n'}import { csrfTokenOptionsFromEnvironment } from "@getstrata/core/http/csrfToken";
import { intendedUrlCookieOptionsFromEnvironment } from "@getstrata/core/auth/intendedUrlCookie";
${views ? 'import { flashSessionOptionsFromEnvironment } from "@getstrata/core/http/flashSession";\n' : ''}${users ? 'import { throttleUnavailableResponse } from "@getstrata/core/http/throttleMiddleware";\n' : ''}
${users ? 'import { createFieldEncryptionCodec } from "@getstrata/core/crypto/fieldEncryption";\nimport { createMfaSecretCodec } from "@getstrata/core/crypto/mfaSecret";\n' : ''}
${saml ? 'import { createSamlServiceProvider, createSqlSamlAssertionReplayStore, type SamlServiceProvider } from "@getstrata/core/auth/saml/samlServiceProvider";\n' : ''}${users ? 'import { Mailer, createMailDriver } from "@getstrata/core/mail/mailer";\n' : ''}
import { type PasswordConfirmWriteOptions } from "@getstrata/core/auth/passwordConfirmCookie";
${plan.decisions.pendingMfa ? 'import { createPendingMfaHelpers } from "./pendingMfa.ts";\n' : ''}import { createServiceToken } from "@getstrata/core/contracts/token";
import type { ExecutionPersistence } from "@getstrata/core/contracts/persistence";
${plan.decisions.tenantTable ? 'import { resolveTenant } from "@getstrata/core/tenant/resolveTenant";\n' : ''}${users ? 'import { createStarterAuthDirectory, withAuthIdentifier, type StarterAuthPersistence } from "./authDirectory.ts";\n' : ''}${plan.decisions.tenantUsers ? 'import { workspaceMetadata } from "@getstrata/bootstrap/membershipService";\n' : ''}

export type StarterAuthServicesOptions = Omit<MetadataAuthOptions, "mechanisms" | "sessionGuard" | "mfaSecrets"> & { readonly environment:Readonly<Record<string,string|undefined>>; readonly sessionSecret?: string; readonly signatureSecret?:string; readonly oauthStateSecret?:string; readonly passwordConfirmation?:PasswordConfirmWriteOptions };

export type StarterAuthRuntime = ReturnType<typeof createAuthRuntimeConfig>;

export interface StarterAuthServices {
  readonly roleAbilities: StarterAuthServicesOptions["roleAbilities"];
  readonly events: AuthEvents;
  readonly config: StarterAuthRuntime;${users ? '\n  readonly mail: Mailer;\n  readonly credentialAdmission: NonNullable<MetadataAuthOptions["credentialAdmission"]>;' : ''}${saml ? '\n  readonly saml: (ports:StarterAuthPersistence) => SamlServiceProvider;' : ''}${plan.decisions.pendingMfa ? '\n  readonly pendingMfa: ReturnType<typeof createPendingMfaHelpers>;' : ''}
  readonly csrf: ReturnType<typeof csrfTokenOptionsFromEnvironment>;
  readonly intendedUrl: ReturnType<typeof intendedUrlCookieOptionsFromEnvironment>;${views ? '\n  readonly flash: ReturnType<typeof flashSessionOptionsFromEnvironment>;' : ''}${users ? '\n  readonly fieldEncryption: ReturnType<typeof createFieldEncryptionCodec>;\n  readonly mfaSecrets: ReturnType<typeof createMfaSecretCodec>;' : ''}
  readonly metadata: MetadataFactory;${users ? '\n  readonly directory: (ports: StarterAuthPersistence) => ReturnType<typeof createStarterAuthDirectory>;' : ''}${cookie ? '\n  readonly session: (ports: StarterAuthPersistence) => CookieSessionAuthManager;' : ''}
}

export const STARTER_AUTH_SERVICES = createServiceToken<StarterAuthServices>("starter.auth.services");

export function createStarterAuthServices(options: StarterAuthServicesOptions): StarterAuthServices {
  const env = Object.freeze({...options.environment});
${saml ? '' : '\n  if (env.FEATURE_SAML === "true") {\n    throw new Error("SAML was not selected. Generate this feature with --saml before enabling it.");\n  }\n'}

  const events = options.authEvents ?? new AuthEvents();

  const snapshot = Object.freeze({ ...options, abilities: Object.freeze({ admin: Object.freeze([...options.abilities.admin]), member: Object.freeze([...options.abilities.member]) }) });

  const config: StarterAuthRuntime = createAuthRuntimeConfig(options, authConfig);

  ${
		cookie
			? `if (!snapshot.sessionSecret?.trim()) {
    throw new TypeError("SESSION_SECRET is required for cookie authentication.");
  }

  const session = (ports: StarterAuthPersistence) => createCookieSessionAuthManager({ authEvents: events, roleAbilities: snapshot.roleAbilities, selected: ports.database, policy: ports.policy, secret: snapshot.sessionSecret!, production: snapshot.production, rls: ${String(plan.decisions.rls)}, cookieName: config.sessionCookie.cookieName, mapUser: user => ({ id: user.id, name: user.name, email: user.email, authVersion: user.auth_version, isActive: user.is_active, mfaEnabled: user.mfa_enabled === true, role: user.is_admin && user.mfa_enabled && user.email_verified_at ? "admin" : "member", ...(user.email_verified_at !== undefined ? {emailVerifiedAt:user.email_verified_at} : {}) }) });`
			: ''
	}

  ${users ? 'const fieldEncryption=createFieldEncryptionCodec(env), mfaSecrets=createMfaSecretCodec(env);\n\n  const credentialAdmission = snapshot.credentialAdmission ?? (async () => throttleUnavailableResponse());' : ''}

  const metadata: MetadataFactory = (${users || plan.decisions.tenantTable ? 'ports' : '_ports'}: ExecutionPersistence) => {
    ${
			users
				? `const directory = createStarterAuthDirectory(ports${plan.decisions.token ? ', config.tokenPepper' : ''});

    const auth = createMetadataAuthManager(directory, { ...snapshot, authEvents: events, jwt: config.jwt, tokenPepper: config.tokenPepper, credentialAdmission, mfaSecrets, mechanisms: ${plan.decisions.bearerApi ? 'env.AUTH_BASIC_ENABLED === "true" ? [...authConfig.guards, "basic"] : authConfig.guards' : 'authConfig.guards'}${cookie ? ', sessionGuard: session(ports)' : ''} }, async (record, hash) => {
      await withAuthIdentifier(ports, record.id, database => persistConsumedRecoveryHash(database, record.id, record.mfa_recovery_codes, hash));

      return true;
    }, async (record, step) => {
      await withAuthIdentifier(ports, record.id, database => persistAcceptedTotpStep(database, record.id, record.mfa_secret, step));

      return true;
    });`
				: 'const auth = new AuthManager(new GuestGuard(snapshot), {roleAbilities: snapshot.roleAbilities});'
		}

    return {
      authenticate: request => auth.authenticate(request),
      ${
				plan.decisions.tenantUsers
					? '...workspaceMetadata(ports, () => snapshot.roleAbilities("member")),'
					: 'memberships: async () => Object.freeze([]),\n      userTenantId: async () => 1,'
			}
      tenant: ${plan.decisions.tenantTable ? 'id => resolveTenant(ports.database, id)' : 'async id => ({id,slug:"default"})'},
    };
  };

  return Object.freeze({ config, events, roleAbilities: snapshot.roleAbilities, metadata, csrf:csrfTokenOptionsFromEnvironment(env), intendedUrl:intendedUrlCookieOptionsFromEnvironment(env)${views ? ',flash:flashSessionOptionsFromEnvironment(env)' : ''}${users ? ',fieldEncryption,mfaSecrets,credentialAdmission' : ''}${users ? ', mail: new Mailer(createMailDriver(env))' : ''}${
		saml
			? `, saml: (ports:StarterAuthPersistence) => {
    if (!config.saml) {
      throw new Error("SAML is not configured.");
    }

    return createSamlServiceProvider({...config.saml,replayStore:createSqlSamlAssertionReplayStore(ports.database)});
  }`
			: ''
	}${plan.decisions.pendingMfa ? ', pendingMfa: createPendingMfaHelpers({secret:snapshot.sessionSecret!,production:snapshot.production})' : ''}${users ? `, directory: (ports: StarterAuthPersistence) => createStarterAuthDirectory(ports${plan.decisions.token ? ', config.tokenPepper' : ''})` : ''}${cookie ? ', session' : ''} });
}
`;
}

export { renderAuthModule, renderPendingMfaTs, renderSiteModule } from './renderAuthFlows.ts';
export { renderReactPages, renderSiteCss } from './renderAuthViews.ts';
export { renderAuthConfig, renderAuthDirectory, renderAuthProvider };
