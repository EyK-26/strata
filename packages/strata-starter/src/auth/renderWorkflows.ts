import type { AuthRenderingContext } from './renderingContext.ts';

export function renderAuthHelpers({
	plan,
	cookie,
	htmlAuth,
	mfa,
	verify,
	tenantCreateField,
	samlTenantCreateField,
}: Pick<
	AuthRenderingContext,
	'plan' | 'cookie' | 'htmlAuth' | 'mfa' | 'verify' | 'tenantCreateField' | 'samlTenantCreateField'
>) {
	const helpers = `
function withAuthDatabase<Ports extends AccountPersistence>(ports: Ports, database: SelectedSession): Ports {
  return { ...ports, database };
}

function runAuthTransaction<T>(ports: BusinessRequestPorts, work: (child: BusinessRequestPorts) => T | Promise<T>): Promise<T> {
  return ports.database.transaction(database => work(withAuthDatabase(ports, database)));
}

function runWithLockedAccount<T>(ports: BusinessRequestPorts, services: StarterAuthServices, id: number, work: (record: StarterAuthUserRecord | null, child: BusinessRequestPorts) => Promise<T>): Promise<T> {
  return services.accounts.runWithLockedAuthUser(ports, id, (record, child) => work(record, withAuthDatabase(ports, child.database)));
}

function authTimestamp(ports: AccountPersistence, value = new Date()): string {
  return ports.database.dialect.timestampValue(value);
}

async function deferAuthEffect(ports: BusinessRequestPorts, work: () => void | Promise<void>): Promise<void> {
  if ("afterCommit" in ports.database) {
    ports.database.afterCommit(work);
  } else {
    await work();
  }
}

${
	!plan.decisions.schemaTenants
		? ''
		: `function establishedTenantId(ports: BusinessRequestPorts): number {
  const id = ports.established.tenant?.id;

  if (!Number.isSafeInteger(id) || id! <= 0) {
    throw new Error("Established tenant identity is required.");
  }

  return id!;
}
`
}
function recordAuthRefusal(services: StarterAuthServices, refusal: Response, mechanism: "password" | "mfa") {
  services.events.record("login", refusal.status === 429 ? "rate-limited" : "unavailable", mechanism);
}

async function reserveCredential(services: StarterAuthServices, request: Request, account: string | null | undefined) {
  let refund: () => Promise<void> = async () => {};

  const refused = await services.credentialAdmission(request, account, release => {
    refund = release;
  });

  return { refused, refund };
}

function recordAuthSuccess(
  ports: BusinessRequestPorts,
  services: StarterAuthServices,
  action: Parameters<StarterAuthServices["events"]["record"]>[0],
  mechanism: Parameters<StarterAuthServices["events"]["record"]>[2],
) {
  recordAuthEventAfterCommit(ports.database, services.events, action, "success", mechanism);
}

function authenticatePasswordUser(ports: BusinessRequestPorts, services: StarterAuthServices, user: StarterAuthUserRecord | null, password: string, mfaCode: string | undefined, verification: (hash: string | null | undefined) => boolean) {
  return authenticatePasswordAccount(user, password, mfaCode, services.mfaSecrets,
    (account, hash) => persistAuthRecovery(ports, account.id, account.mfa_recovery_codes, hash),
    { tokenPepper: services.config.tokenPepper, verification, persistTotp: (account, step) => persistAuthTotp(ports, account.id, account.mfa_secret, step) });
}

function runWithLoginUser<T>(ports: BusinessRequestPorts, services: StarterAuthServices, email: string, password: string, operation: (record: StarterAuthUserRecord | null, child: BusinessRequestPorts, verification: (hash: string | null | undefined) => boolean) => Promise<T>): Promise<T> {
  return withLoginAccount(ports, email, (ports) => services.accounts.createAccountDirectory(ports), (ports, id, work) => runWithLockedAccount(ports, services, id, work), (record, child, verification) => {
    if (!verification) {
      throw new Error("Missing password verification.");
    }

    return operation(record, child, verification);
  }, password);
}

async function runAuthWrite<Ports extends AccountPersistence, T>(ports: Ports, identifier: string | number, callback: (ports: Ports) => Promise<T>): Promise<T> {
  return withAuthIdentifier(ports, identifier, database => callback(withAuthDatabase(ports, database)));
}

async function prepareSignedAuthMail(ports: AccountPersistence, services: StarterAuthServices, to: string, subject: string, path: string, purpose: string, userId: number, extra: Record<string, string> = {}) {
  return prepareAccountMail(ports, { to, subject, path, purpose, userId, extra: purpose === AUTH_ONE_TIME_PURPOSES.emailVerify ? { ...extra, address: hashOneTimeToken(to, services.config.tokenPepper) } : extra }, {
    issue: () => generateOneTimeToken(services.config.tokenPepper),
    store: (ports, token) => runAuthWrite(ports, token.userId, async (ports) => {
      await ports.database.model(AuthOneTimeToken).repository().deleteWhere({ where: { user_id: token.userId, purpose: token.purpose } });
      await ports.database.model(AuthOneTimeToken).create({ purpose: token.purpose, user_id: token.userId, token_hash: token.hash, expires_at: authTimestamp(ports, token.expiresAt) });
    }),
    sign: (path, ttl, parameters) => absoluteTemporarySignedUrl(path, ttl, parameters, services.config.appUrl, services.config.signatureSecret),
  });
}

async function requestPasswordReset(ports: BusinessRequestPorts, services: StarterAuthServices, request: Request, email: string, path: string) {
  const refusal = await services.credentialAdmission(request, email, undefined, "recovery-request");

  if (refusal) {
    return refusal;
  }

  services.dispatchPasswordReset(ports.established.tenant.id, async persistence => {
    const candidate = await services.accounts.createAccountDirectory(persistence).findByEmail(email);

    if (!candidate) {
      return;
    }

    const message = await services.accounts.runWithLockedAuthUser(persistence, candidate.id, (account, child) =>
      account?.is_active && account.email === email
        ? prepareSignedAuthMail(child, services, email, "Reset your password", path, AUTH_ONE_TIME_PURPOSES.passwordReset, account.id, { email })
        : Promise.resolve(undefined)
    );

    if (message) {
      await deliverPasswordResetMail(services.mail, message);
    }
  });

  return undefined;
}

function issueSignedAuthMail(ports: BusinessRequestPorts, services: StarterAuthServices, request: Request, target: { id: string | number; authVersion?: number }, path: string) {
  return requestAccountMail<BusinessRequestPorts>(request, target, {
    admit: services.credentialAdmission,
    lookup: email => services.accounts.createAccountDirectory(ports).findByEmail(email),
    lock: (id, work) => runWithLockedAccount(ports, services, id, work),
    issue: async (child, id, email) => {
      const message = await prepareSignedAuthMail(child, services, email, "Verify your email", path, AUTH_ONE_TIME_PURPOSES.emailVerify, id, { id: String(id) });

      await deferAuthEffect(child, () => services.mail.send(message));
    },
  });
}

async function createRegistration(ports: BusinessRequestPorts, services: StarterAuthServices, credentials: { name: string; email: string; password: string }${verify ? ', verificationPath: string' : ''}) {
  const { email } = credentials;

  return registerAccount<BusinessRequestPorts, ${verify ? 'Awaited<ReturnType<typeof prepareSignedAuthMail>>' : 'void'}>(ports, email, {
    write: (ports, email, callback) => runAuthWrite(ports, services.accounts.emailIdentifier(email), callback), transaction: runAuthTransaction,
    create: async (ports) => {
      ${verify ? 'const created = ' : ''}await ports.database.model(User).create({
        ...credentials,
        ...services.accounts.emailColumns(email),
        is_admin: false,${tenantCreateField}
      });

      ${verify ? `return prepareSignedAuthMail(ports, services, email, "Verify your email", verificationPath, AUTH_ONE_TIME_PURPOSES.emailVerify, Number(created.get("id")), { id: String(created.get("id")) });` : ''}
    },
    isUniqueViolation: isUniqueConstraintError,
    accountExists: async (ports, email) => Boolean(await services.accounts.createAccountDirectory(ports).findByEmail(email)),
  });
}

async function consumeSignedAuthToken(ports: BusinessRequestPorts, services: StarterAuthServices, request: Request, purpose: string): Promise<number | null> {
  const token = new URL(request.url).searchParams.get("token") ?? "";

  if (!token) {
    return null;
  }

  return runAuthWrite(ports, hashOneTimeToken(token, services.config.tokenPepper), async (ports) => {
    const candidate = await ports.database.model(AuthOneTimeToken).where({ purpose, token_hash: hashOneTimeToken(token, services.config.tokenPepper) }).first();

    if (!candidate) {
      return null;
    }

    return runWithLockedAccount(ports, services, Number(candidate.get("user_id")), async (account, ports) => {
      const parameters = new URL(request.url).searchParams;

      const verification = purpose === AUTH_ONE_TIME_PURPOSES.emailVerify;

      if (!account?.is_active || !account.email || (verification
        ? account.email_verified_at || parameters.get("address") !== hashOneTimeToken(account.email, services.config.tokenPepper)
        : parameters.get("email") !== account.email)) {
        return null;
      }

      const userId = await consumeOneTimeToken(ports.database, purpose, token, services.config.tokenPepper);

      if (userId !== null) {
        await ports.database.model(AuthOneTimeToken).repository().deleteWhere({ where: { purpose, user_id: userId, ...(verification ? { consumed_at: null } : {}) } });
      }

      return userId;
    });
  });
}

${
	mfa
		? `async function revokeUserSessions(ports: BusinessRequestPorts, userId: number) {
  await runAuthWrite(ports, userId, async (ports) => {
    await revokeStoredUserSessions(ports.database, userId, { incrementAuthVersion: true });
  });
}`
		: ''
}

${
	verify
		? `
async function completeSignedEmailVerification(ports: BusinessRequestPorts, services: StarterAuthServices, request: Request): Promise<boolean> {
  const completed = await completeAccountToken(ports, request, AUTH_ONE_TIME_PURPOSES.emailVerify, {
    transaction: runAuthTransaction, consume: (ports, request, purpose) => consumeSignedAuthToken(ports, services, request, purpose),
    update: (ports, userId) => runAuthWrite(ports, userId, async (ports) => {
      const user = await ports.database.model(User).find(userId);

      if (!user) {
        throw new Error("Verification account no longer exists.");
      }

      await user.update({ email_verified_at: authTimestamp(ports) });
    }),
  });

  if (completed) {
    recordAuthSuccess(ports, services, "email-verification", "signed-link");
  } else {
    services.events.record("email-verification", "denied", "signed-link");
  }

  return completed;
}
`
		: ''
}

async function completeSignedPasswordReset(ports: BusinessRequestPorts, services: StarterAuthServices, request: Request, password: unknown): Promise<boolean> {
  if (typeof password !== "string" || password.length < 8) {
    services.events.record("password-reset", "denied", "signed-link");

    return false;
  }

  const hashed = await hashPassword(password);

  const completed = await completeAccountToken(ports, request, AUTH_ONE_TIME_PURPOSES.passwordReset, {
    transaction: runAuthTransaction, consume: (ports, request, purpose) => consumeSignedAuthToken(ports, services, request, purpose),
    update: (ports, userId) => runAuthWrite(ports, userId, async (ports) => {
      const user = await ports.database.model(User).where({ id: userId }).lockForUpdate().first();

      if (!user) {
        throw new Error("Reset account no longer exists.");
      }

${plan.layers.passkeys ? '      await forgetPasskeys(ports.database, userId);\n' : ''}      await user.update({ password: hashed });
      await revokeStoredUserSessions(ports.database, userId, { incrementAuthVersion: true });
    }),
  });

  if (completed) {
    recordAuthSuccess(ports, services, "password-reset", "signed-link");
  } else {
    services.events.record("password-reset", "denied", "signed-link");
  }

  return completed;
}

async function persistAuthTotp(ports: BusinessRequestPorts,
  userId: number,
  currentSecret: string | null | undefined,
  consumedStep: number | undefined,
) {
  await runAuthWrite(ports, userId, async (ports) => {
    await persistAcceptedTotpStep(ports.database, userId, currentSecret, consumedStep);
  });
}

async function persistAuthRecovery(ports: BusinessRequestPorts,
  userId: number,
  currentRaw: string | null | undefined,
  consumedHash: string | undefined,
) {
  await runAuthWrite(ports, userId, async (ports) => {
    await persistConsumedRecoveryHash(ports.database, userId, currentRaw, consumedHash);
  });
}
${
	cookie
		? `
function sessionUser(user: StarterAuthUserRecord) {
  return {
    id: user.id,
    name: user.name ?? user.email ?? "",
    email: user.email ?? "",
    is_admin: user.role === "admin",
    is_active: user.is_active,
    auth_version: user.auth_version,
  };
}

`
		: ''
}
${
	htmlAuth
		? `
function redirectTo(path: string, status = 302): Response {
  return new Response(null, { status, headers: { location: path } });
}

async function signInBrowser(request: Request, ports: BusinessRequestPorts, services: StarterAuthServices, record: StarterAuthUserRecord) {
  const location = readIntendedUrl(request, services.intendedUrl) ?? "/";

  const signed = await services.session(ports).signInRedirect(sessionUser(record), location, 302, { request });

  signed.headers.append("set-cookie", clearIntendedUrlCookie(services.intendedUrl));

  return signed;
}
`
		: ''
}
${
	plan.decisions.saml || plan.decisions.github || plan.decisions.oidc
		? `
async function completeBrowserSsoLogin(
  ports: BusinessRequestPorts,
  services: StarterAuthServices,
  profile: { email: string; name: string },
  label: "SAML" | "GitHub" | "OIDC",
  request: Request,
): Promise<Response> {
  const mechanism = ({ SAML: "saml", GitHub: "github", OIDC: "oidc" } as const)[label];

  // Every provider hands over an address its IdP verified (OIDC email_verified, GitHub's
  // verified primary address, the configured SAML IdP's assertion).
  const email = profile.email.trim().toLowerCase();

  let record = await services.accounts.createAccountDirectory(ports).findByEmail(email);

  if (!record) {
    if (!services.config.registrationEnabled) {
      services.events.record("login", "denied", mechanism);

      return privateJsonResponse({ error: \`\${label} user is not provisioned.\` }, { status: 403 });
    }

    const hashed = await hashPassword(randomBytes(18).toString("hex"));

    try {
      await runAuthWrite(ports, services.accounts.emailIdentifier(email), async (ports) => {
        await ports.database.model(User).create({
          name: profile.name,
          ...services.accounts.emailColumns(email),
          password: hashed,
          is_admin: false,
          email_verified_at: authTimestamp(ports),${samlTenantCreateField}
        });
      });
    } catch (error) {
      // Only a verified uniqueness race is neutral; transaction failures propagate.
      if (!isUniqueConstraintError(error)) {
        throw error;
      }
    }
    record = await services.accounts.createAccountDirectory(ports).findByEmail(email);
  }

  if (!record) {
    services.events.record("login", "unavailable", mechanism);

    return privateJsonResponse({ error: \`Could not complete \${label} login.\` }, { status: 500 });
  }

  return runWithLockedAccount(ports, services, record.id, async (record, ports) => {
    if (!record?.is_active || record.email !== email) {
      services.events.record("login", "denied", mechanism);

      return privateJsonResponse({ error: "Account unavailable." }, { status: 403 });
    }

    if (!record.email_verified_at) {
      // Nobody proved this address before: whoever registered it may not own it. The IdP
      // now has, so the IdP user takes the account over and every credential the earlier
      // party could hold stops working.
      record = await claimUnverifiedAccount(ports, services, record);
      recordAuthEventAfterCommit(ports.database, services.events, "account-claim", "success", mechanism);
    }

  ${
		mfa
			? `  if (record.mfa_enabled) {
      const pending = redirectTo("/login/mfa");

      pending.headers.append("set-cookie", services.pendingMfa.setCookie(record.id, record.auth_version));
      services.events.record("login", "challenge", mechanism);

      return pending;
    }

  `
			: ''
	}  const signed = await signInBrowser(request, ports, services, record);

    recordAuthSuccess(ports, services, "login", mechanism);

    return signed;
  });
}

/** Under the account lock: replace every credential of an unverified account, then verify it. */
async function claimUnverifiedAccount(ports: BusinessRequestPorts, services: StarterAuthServices, record: StarterAuthUserRecord): Promise<StarterAuthUserRecord> {
  const unusable = await hashPassword(randomBytes(18).toString("hex"));

${plan.layers.passkeys ? '  await forgetPasskeys(ports.database, record.id);\n' : ''}  await ports.database.model(User).repository().updateWhere({
    password: unusable,
    email_verified_at: authTimestamp(ports),${mfa ? '\n    mfa_enabled: false,\n    mfa_secret: null,\n    mfa_recovery_codes: null,\n    mfa_last_totp_step: null,' : ''}
  }, { where: { id: record.id } });
  await ports.database.model(AuthOneTimeToken).repository().deleteWhere({ where: { user_id: record.id } });
  await revokeStoredUserSessions(ports.database, record.id, { incrementAuthVersion: true });

  return services.accounts.createAccountDirectory(ports).findByIdOrThrow(record.id);
}
`
		: ''
}`;

	return helpers;
}

export function renderMfaEnrollment(mfa: boolean): string {
	return mfa
		? `
async function enrollMfa(ports: BusinessRequestPorts, services: StarterAuthServices, user: { id: string | number; authVersion?: number }, secret: string, step: number) {
  const recoveryCodes = generateRecoveryCodes();

  const stored = services.mfaSecrets.protectMfaSecret(secret);

  const previous = await runAuthWrite(ports, Number(user.id), (ports) => ports.database.model(User).find(Number(user.id)));

  if (!previous || previous.get("auth_version") !== user.authVersion || !(previous.get("is_active") === true || previous.get("is_active") === 1)) {
    throw new ConflictError("MFA configuration changed. Reload and confirm again.");
  }

  await runAuthTransaction(ports, async (ports) => {
    await runAuthWrite(ports, Number(user.id), async (ports) => {
      // Trusted, pre-protected security fields: atomically replace only the state we read.
      const changed = await ports.database.model(User).repository().updateWhere({
        mfa_secret: stored,
        mfa_last_totp_step: String(step),
        mfa_enabled: true,
        mfa_recovery_codes: JSON.stringify(recoveryCodes.map((item) => hashRecoveryCode(item, services.config.tokenPepper))),
      }, { where: {
        id: Number(user.id),
        is_active: previous.get("is_active"),
        auth_version: previous.get("auth_version"),
        mfa_enabled: previous.get("mfa_enabled"),
        mfa_secret: previous.get("mfa_secret"),
        mfa_recovery_codes: previous.get("mfa_recovery_codes"),
        session_valid_after: previous.get("session_valid_after"),
      } });

      if (changed !== 1) {
        throw new ConflictError("MFA configuration changed. Reload and confirm again.");
      }
    });
    await revokeUserSessions(ports, Number(user.id));
  });

  recordAuthSuccess(ports, services, "mfa-enrollment", "mfa");

  return recoveryCodes;
}
`
		: '';
}
