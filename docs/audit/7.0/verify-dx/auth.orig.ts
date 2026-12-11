import { createAuthRuntimeConfig } from "@getstrata/bootstrap/auth/runtimeConfig";
import type { MetadataFactory } from "@getstrata/bootstrap/persistenceContracts";
import { createMetadataAuthManager, type MetadataAuthOptions } from "@getstrata/bootstrap/providers/auth";
import { createCookieSessionAuthManager, type CookieSessionAuthManager } from "@getstrata/bootstrap/web/session";
import { persistConsumedRecoveryHash } from "@getstrata/core/auth/passwordLogin";
import { csrfTokenOptionsFromEnvironment } from "@getstrata/core/http/csrfToken";
import { intendedUrlCookieOptionsFromEnvironment } from "@getstrata/core/auth/intendedUrlCookie";
import { flashSessionOptionsFromEnvironment } from "@getstrata/core/http/flashSession";
import { createFieldEncryptionCodec } from "@getstrata/core/crypto/fieldEncryption";
import { createMfaSecretCodec } from "@getstrata/core/crypto/mfaSecret";

import { createSamlServiceProvider, createSqlSamlAssertionReplayStore, type SamlServiceProvider } from "@getstrata/core/auth/saml/samlServiceProvider";
import { Mailer, createMailDriver } from "@getstrata/core/mail/mailer";

import { type PasswordConfirmWriteOptions } from "@getstrata/core/auth/passwordConfirmCookie";
import { createServiceToken } from "@getstrata/core/contracts/token";
import type { ExecutionPersistence } from "@getstrata/core/contracts/persistence";
import { createStarterAuthDirectory, withAuthIdentifier, type StarterAuthPersistence } from "./authDirectory.ts";


export type StarterAuthServicesOptions = Omit<MetadataAuthOptions, "mechanisms" | "sessionGuard" | "mfaSecrets"> & { readonly environment:Readonly<Record<string,string|undefined>>; readonly sessionSecret?: string; readonly signatureSecret?:string; readonly oauthStateSecret?:string; readonly passwordConfirmation?:PasswordConfirmWriteOptions };

export type StarterAuthRuntime = ReturnType<typeof createAuthRuntimeConfig>;

export interface StarterAuthServices {
  readonly config: StarterAuthRuntime;
  readonly mail: Mailer;
  readonly saml: (ports:StarterAuthPersistence) => SamlServiceProvider;
  readonly csrf: ReturnType<typeof csrfTokenOptionsFromEnvironment>;
  readonly intendedUrl: ReturnType<typeof intendedUrlCookieOptionsFromEnvironment>;
  readonly flash: ReturnType<typeof flashSessionOptionsFromEnvironment>;
  readonly fieldEncryption: ReturnType<typeof createFieldEncryptionCodec>;
  readonly mfaSecrets: ReturnType<typeof createMfaSecretCodec>;
  readonly metadata: MetadataFactory;
  readonly directory: (ports: StarterAuthPersistence) => ReturnType<typeof createStarterAuthDirectory>;
  readonly session: (ports: StarterAuthPersistence) => CookieSessionAuthManager;
}

export const STARTER_AUTH_SERVICES = createServiceToken<StarterAuthServices>("starter.auth.services");

export function createStarterAuthServices(options: StarterAuthServicesOptions): StarterAuthServices {
  const env = Object.freeze({...options.environment});

  const snapshot = Object.freeze({ ...options, abilities: Object.freeze({ admin: Object.freeze([...options.abilities.admin]), member: Object.freeze([...options.abilities.member]) }) });

  const config: StarterAuthRuntime = createAuthRuntimeConfig(options, {"users":true,"cookie":true,"token":false,"jwt":false,"signedUrls":true});

  if (!snapshot.sessionSecret?.trim()) {
    throw new TypeError("SESSION_SECRET is required for cookie authentication.");
  }

  const session = (ports: StarterAuthPersistence) => createCookieSessionAuthManager({ selected: ports.database, policy: ports.policy, secret: snapshot.sessionSecret!, production: snapshot.production, rls: false, cookieName: config.sessionCookie.cookieName, mapUser: user => ({ id: user.id, name: user.name, email: user.email, authVersion: user.auth_version, isActive: user.is_active, role: user.is_admin ? "admin" : "member", ...(user.email_verified_at !== undefined ? {emailVerifiedAt:user.email_verified_at} : {}) }) });

  const fieldEncryption=createFieldEncryptionCodec(env), mfaSecrets=createMfaSecretCodec(env);

  const metadata: MetadataFactory = (ports: ExecutionPersistence) => {
    const directory = createStarterAuthDirectory(ports);

    const auth = createMetadataAuthManager(directory, { ...snapshot, mfaSecrets, mechanisms: ["session"], sessionGuard: session(ports) }, async (record, hash) => {
      await withAuthIdentifier(ports, record.id, database => persistConsumedRecoveryHash(database, record.id, record.mfa_recovery_codes, hash));

      return true;
    });

    return {
      authenticate: request => auth.authenticate(request),
      // The starter schema has no organization-membership table.
      memberships: async () => Object.freeze([]),
      userTenantId: async () => 1,
      tenant: async id => ({id,slug:"default"}),
    };
  };

  return Object.freeze({ config, metadata, csrf:csrfTokenOptionsFromEnvironment(env), intendedUrl:intendedUrlCookieOptionsFromEnvironment(env),flash:flashSessionOptionsFromEnvironment(env),fieldEncryption,mfaSecrets, mail: new Mailer(createMailDriver(env)), saml: (ports:StarterAuthPersistence) => {
    if (!config.saml) {
      throw new Error("SAML is not configured.");
    }

    return createSamlServiceProvider({...config.saml,replayStore:createSqlSamlAssertionReplayStore(ports.database)});
  }, directory: createStarterAuthDirectory, session });
}
