import { verifyAccountPassword } from '#core/auth/password';
import {
	completePasswordLogin,
	type PasswordLoginResult,
	preparePasswordVerification,
} from '#core/auth/passwordLogin';
import { defineEnvSchema, resolveEnv } from '#core/config/envSchema';
import type { AuthUserRecord } from '#core/contracts/authUserDirectory';
import type { ExecutionPersistence, PersistenceInvocation } from '#core/contracts/persistence';
import type { MfaSecretCodec } from '#core/crypto/mfaSecret';
import type { TransactionSession } from '#core/database/session';
import { ConflictError, ValidationError } from '#core/errors/http';
import { FormRequest, type FormRequestClass } from '#core/http/formRequest';
import { frameworkText } from '#core/language/language';
import type { FrameworkText } from '#core/language/translate';
import type { Logger } from '#core/logging/logger';
import { type MailMessage, type MailSender, transportErrorCodes } from '#core/mail/mailer';
import { rule } from '#core/validation/rules';

import { deliverAccountMail } from './accountDelivery';
import { newPasswordRule, optionalPasswordProofRule, passwordProofRule } from './accountPassword';

export {
	MAX_NEW_PASSWORD_BYTES as ACCOUNT_PASSWORD_CHANGE_MAX_BYTES,
	MAX_PASSWORD_PROOF_CODE_POINTS as PASSWORD_MAX_LENGTH,
	MIN_NEW_PASSWORD_CODE_POINTS as ACCOUNT_PASSWORD_CHANGE_MIN_LENGTH,
	MIN_NEW_PASSWORD_CODE_POINTS as PASSWORD_MIN_LENGTH,
} from './accountPassword';
export { recordAuthEventAfterCommit } from './authEvents';

const emailField = [rule.required(), rule.string(), rule.maxLength(254), rule.email()] as const;

const nameField = [rule.required(), rule.string(), rule.maxLength(200)] as const;

const loginRules = {
	email: emailField,
	password: [passwordProofRule],
	mfa_code: [rule.string(), rule.maxLength(128)],
} as const;

const tokenRules = {
	token_name: [rule.string(), rule.minLength(1), rule.maxLength(80), rule.pattern(/^[^\p{Cc}]+$/u)],
	abilities: [],
	expires_in_days: [],
} as const;

const tokenAbility = /^[\w][\w.:-]{0,99}$/;

const maximumTokenAbilities = 64;

const LoginCredentialsRequest = FormRequest.rules(loginRules);

const newPasswordFields = { password: [newPasswordRule] } as const;

const RegisterCredentialsRequest = FormRequest.rules({
	name: nameField,
	email: emailField,
	...newPasswordFields,
});

const ResetPasswordRequest = FormRequest.rules(newPasswordFields);

const ForgotPasswordRequest = FormRequest.rules({ email: emailField });

const TokenRequestBase = FormRequest.rules({ ...loginRules, ...tokenRules });

class TokenCredentialsRequest extends TokenRequestBase {
	static override get schema() {
		return {
			allOf: [
				TokenRequestBase.schema ?? {},
				{
					properties: {
						abilities: {
							type: 'array',
							maxItems: maximumTokenAbilities,
							items: { type: 'string', pattern: tokenAbility.source },
						},
						expires_in_days: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
					},
				},
			],
		};
	}
}

const revokeField = [
	rule.string(),
	rule.pattern(/^(?:device:[a-f0-9]{32}|token:[1-9]\d{0,9})$/),
] as const;

const CookieCredentialRequest = FormRequest.rules({
	password: [optionalPasswordProofRule],
	revoke: revokeField,
});

const BearerCredentialRequest = FormRequest.rules({
	password: [passwordProofRule],
	revoke: revokeField,
});

const AccountNameRequest = FormRequest.rules({ name: nameField });

type AccountRequest =
	| 'login'
	| 'register'
	| 'forgotPassword'
	| 'token'
	| 'credentialsCookie'
	| 'credentialsBearer'
	| 'resetPassword'
	| 'changeName'
	| 'changeEmail'
	| 'changePassword';

const ChangeEmailBody = FormRequest.rules({
	current_password: [passwordProofRule],
	email: [rule.required(), rule.string()],
});

/** The workflow checks the address after it normalizes it; the schema names the format. */
class ChangeEmailRequest extends ChangeEmailBody {
	static override get schema() {
		return {
			allOf: [ChangeEmailBody.schema ?? {}, { properties: { email: rule.email().schema } }],
		};
	}
}

const ChangePasswordRequest = FormRequest.rules({
	current_password: [passwordProofRule],
	password: [newPasswordRule],
});

export const accountRequestContracts: Readonly<
	Record<AccountRequest, Pick<FormRequestClass, 'schema'>>
> = Object.freeze({
	login: LoginCredentialsRequest,
	register: RegisterCredentialsRequest,
	forgotPassword: ForgotPasswordRequest,
	token: TokenCredentialsRequest,
	credentialsCookie: CookieCredentialRequest,
	credentialsBearer: BearerCredentialRequest,
	// Reset checks the shared policy after admission and records denied attempts in the workflow.
	resetPassword: ResetPasswordRequest,
	changeName: AccountNameRequest,
	changeEmail: ChangeEmailRequest,
	changePassword: ChangePasswordRequest,
});

export function parseAccountName(payload: unknown) {
	return new AccountNameRequest().validatePayload(payload);
}

export function parseChangeEmail(payload: unknown) {
	return new ChangeEmailRequest().validatePayload(payload);
}

export function parseChangePassword(payload: unknown) {
	return new ChangePasswordRequest().validatePayload(payload);
}

export function parseLoginCredentials(payload: unknown) {
	const body = new LoginCredentialsRequest().validatePayload(payload);

	return {
		email: body.email.toLowerCase(),
		password: body.password,
		mfa_code: body.mfa_code,
	};
}

/** Omitted abilities issue an identity-only credential. Never infer a wildcard. */
export function parseTokenCredentials(payload: unknown) {
	const {
		email,
		password,
		mfa_code,
		token_name,
		abilities = [],
		expires_in_days,
	} = new TokenCredentialsRequest().validatePayload(payload);

	if (!Array.isArray(abilities) || abilities.length > maximumTokenAbilities) {
		throw new ValidationError('Expected an array of up to 64 token abilities.');
	}

	const requested = new Set<string>();

	for (const item of abilities) {
		if (typeof item !== 'string' || !tokenAbility.test(item)) {
			throw new ValidationError('Expected a named token ability.');
		}

		requested.add(item);
	}

	if (
		expires_in_days !== undefined &&
		(typeof expires_in_days !== 'number' ||
			!Number.isSafeInteger(expires_in_days) ||
			expires_in_days < 1)
	) {
		throw new ValidationError('Expected a positive whole number of days for token expiry.');
	}

	return {
		email: email.toLowerCase(),
		password,
		mfa_code,
		tokenName: token_name ?? 'api',
		abilities: [...requested],
		...(expires_in_days === undefined ? {} : { expiresInDays: expires_in_days }),
	};
}

export function grantTokenAbilities(requested: readonly string[], granted: readonly string[]) {
	if (!granted.includes('*') && requested.some((ability) => !granted.includes(ability))) {
		throw new ValidationError('Requested token abilities are unavailable.');
	}

	return requested;
}

export function parseCredentialManagement(payload: unknown, allowConfirmation = false) {
	const RequestClass = allowConfirmation ? CookieCredentialRequest : BearerCredentialRequest;

	const { password, revoke } = new RequestClass().validatePayload(payload);

	return {
		password,
		device: revoke?.startsWith('device:') ? revoke.slice(7) : undefined,
		tokenId: revoke?.startsWith('token:') ? Number(revoke.slice(6)) : undefined,
	};
}

export function parseRegisterCredentials(payload: unknown) {
	const body = new RegisterCredentialsRequest().validatePayload(payload);

	return {
		name: body.name,
		email: String(body.email).toLowerCase(),
		password: body.password,
	};
}

export function parseForgotPasswordEmail(payload: unknown) {
	const body = new ForgotPasswordRequest().validatePayload(payload);

	return String(body.email).toLowerCase();
}

/**
 * Lock target for a login whose email matches no account: the largest 32-bit id, valid for every
 * supported key type. Even if a row has this id, the email recheck hands the operation `null`.
 */
export const MISSING_ACCOUNT_LOCK_ID = 2_147_483_647;

/**
 * Directory and locking callbacks retain the application's established tenant and cancellation
 * scope. Every login performs the lookup and one locked read, whether or not the account exists.
 */
export async function withLoginAccount<
	Ports,
	Record extends { id: number; email?: string | null; password?: string | null },
	Result,
>(
	ports: Ports,
	email: string,
	directory: (ports: Ports) => { findByEmail(email: string): Promise<Record | null> },
	lock: (
		ports: Ports,
		id: number,
		work: (record: Record | null, child: Ports) => Promise<Result>,
	) => Promise<Result>,
	operation: (
		record: Record | null,
		child: Ports,
		verified?: (currentHash: string | null | undefined) => boolean,
	) => Promise<Result>,
	password?: string,
): Promise<Result> {
	const candidate = await directory(ports).findByEmail(email);

	const verified =
		password === undefined
			? undefined
			: await preparePasswordVerification(password, candidate?.password);

	// A missing account takes the same locked read as an existing one (on an id no account
	// uses), so the response time does not reveal whether the email is registered.
	return lock(ports, candidate?.id ?? MISSING_ACCOUNT_LOCK_ID, (record, child) =>
		operation(
			candidate && record?.email === email.trim().toLowerCase() ? record : null,
			child,
			verified,
		),
	);
}

export type PasswordAccountResult<User> =
	{ ok: false; error: 'invalid_credentials' } | (PasswordLoginResult & { user: User });

export async function authenticatePasswordAccount<
	User extends Pick<
		AuthUserRecord,
		'is_active' | 'auth_version' | 'mfa_enabled' | 'mfa_secret' | 'mfa_recovery_codes'
	> & { password?: string | null },
>(
	user: User | null,
	password: string,
	mfaCode: string | undefined,
	secrets: MfaSecretCodec,
	persistRecovery: (user: User, consumedHash: string | undefined) => Promise<void>,
	{
		verification,
		persistTotp,
		tokenPepper,
	}: {
		tokenPepper?: string;
		verification?: (currentHash: string | null | undefined) => boolean;
		persistTotp?: (user: User, step: number) => Promise<void>;
	} = {},
): Promise<PasswordAccountResult<User>> {
	const verified = verification
		? verification(user?.password)
		: await verifyAccountPassword(password, user?.password);

	if (!user || !verified) {
		return { ok: false, error: 'invalid_credentials' };
	}

	const result = completePasswordLogin(user, { mfaCode }, secrets, tokenPepper);

	if (!result.ok) {
		return { ...result, user };
	}

	if (result.consumedTotpStep !== undefined) {
		if (!persistTotp) {
			throw new TypeError('TOTP authentication requires atomic step persistence.');
		}

		await persistTotp(user, result.consumedTotpStep);
	}

	await persistRecovery(user, result.consumedRecoveryHash);

	return { ...result, user };
}

/** A uniqueness race is neutral only after rollback and a scoped account readback. */
export async function registerAccount<Ports, Result>(
	ports: Ports,
	email: string,
	options: {
		write: <T>(ports: Ports, identifier: string, work: (child: Ports) => Promise<T>) => Promise<T>;
		transaction: <T>(ports: Ports, work: (child: Ports) => Promise<T>) => Promise<T>;
		create: (child: Ports) => Promise<Result>;
		isUniqueViolation: (error: unknown) => boolean;
		accountExists: (ports: Ports, email: string) => Promise<boolean>;
	},
): Promise<Result | undefined> {
	try {
		return await options.write(ports, email, (child) => options.transaction(child, options.create));
	} catch (error) {
		if (!options.isUniqueViolation(error) || !(await options.accountExists(ports, email))) {
			throw error;
		}

		return undefined;
	}
}

/** Return the changed account after an atomic update. A failed update leaves the token usable. */
export async function completeAccountToken<Ports, Claim>(
	ports: Ports,
	request: Request,
	purpose: string,
	options: {
		transaction: <T>(ports: Ports, work: (child: Ports) => Promise<T>) => Promise<T>;
		consume: (child: Ports, request: Request, purpose: string) => Promise<Claim | null>;
		update: (child: Ports, claim: Claim) => Promise<void>;
	},
): Promise<Claim | null> {
	return options.transaction(ports, async (child) => {
		const claim = await options.consume(child, request, purpose);

		if (!claim) {
			return null;
		}

		await options.update(child, claim);

		return claim;
	});
}

export async function prepareAccountMail<Ports>(
	ports: Ports,
	message: {
		to: string;
		subject: FrameworkText;
		path: string;
		purpose: string;
		userId: number;
		extra?: Record<string, string>;
		/** What to do with the link, when following it is not enough. */
		note?: FrameworkText;
	},
	options: {
		issue: () => { plain: string; hash: string };
		store: (
			ports: Ports,
			token: { purpose: string; userId: number; hash: string; expiresAt: Date },
		) => Promise<void>;
		sign: (path: string, ttl: number, parameters: Record<string, string>) => string;
	},
) {
	const issued = options.issue();

	await options.store(ports, {
		purpose: message.purpose,
		userId: message.userId,
		hash: issued.hash,
		expiresAt: new Date(Date.now() + 3600 * 1000),
	});
	const link = options.sign(message.path, 3600, { ...message.extra, token: issued.plain });

	// Made now, in the language of the request: delivery may come after it.
	const subject = frameworkText(message.subject);

	const note = message.note ? `${frameworkText(message.note)}\n\n` : '';

	return { to: message.to, subject, body: `${subject}\n\n${note}${link}\n` };
}

/** Delivery runs only after the prepared token commits. */
export async function deliverPasswordResetMail(
	sender: MailSender,
	message: MailMessage,
): Promise<void> {
	await deliverAccountMail(sender, message, 'Password reset');
}

/** Takes the account mail that no request waits for. */
export interface AccountMailDispatcher {
	/** Looks an account up and writes to it, in an execution of its own after the response. */
	(tenantId: number, work: (ports: ExecutionPersistence) => Promise<void>): void;
	/** Sends a mail that is written already. It starts no execution, which a stop would refuse. */
	send(work: () => Promise<unknown>): void;
}

/** Account work that must run in a workspace after the request's transaction has ended. */
export type TenantRunner = (
	tenantId: number,
	work: (database: TransactionSession) => Promise<void>,
) => Promise<void>;

export function createTenantRunner(invoke: PersistenceInvocation): TenantRunner {
	return (tenantId, work) =>
		invoke(
			{
				kind: 'command',
				tenant: { id: tenantId },
				actor: { kind: 'system', policy: 'auth.invitation-mail' },
			},
			(ports) => ports.policy.run(ports.database, { kind: 'tenant', tenantId }, work),
		);
}

/** Process-local account mail observations for the metrics endpoint. */
export interface AccountMailDispatchSnapshot {
	/** Account mails waiting or being sent, and how many of them the process holds. */
	readonly pending: number;
	readonly maxPending: number;
	/** Account mails refused because the process held that many. */
	readonly dropped: number;
}

export type ObservedAccountMailDispatcher = AccountMailDispatcher & {
	snapshot(): AccountMailDispatchSnapshot;
	/** Resolves once the mail accepted so far is over: a stop waits for it, and so do tests. */
	settled(): Promise<void>;
};

const DEFAULT_MAX_PENDING = 256;

/** The typed account mail variables the framework reads, with their defaults. */
export const accountMailEnvSchema = defineEnvSchema({
	ACCOUNT_MAIL_MAX_PENDING: {
		integer: true,
		minimum: 1,
		maximum: 1024,
		default: String(DEFAULT_MAX_PENDING),
	},
});

/** Account mails one process holds, waiting or being sent, before it drops new ones. */
export function accountMailMaxPending(env: Readonly<Record<string, string | undefined>>): number {
	return resolveEnv(accountMailEnvSchema, env).ACCOUNT_MAIL_MAX_PENDING;
}

/** Each mail opens a connection of its own, and a mail server refuses too many at once. */
export const ACCOUNT_MAIL_MAX_IN_FLIGHT = 8;

const DROP_WARNING_INTERVAL_MS = 30_000;

/** Account mail is sent after the HTTP response, a few at a time, and may outlive the client. */
export function createAccountMailDispatcher(
	invoke: PersistenceInvocation,
	logger: Pick<Logger, 'error' | 'warn'>,
	options: {
		readonly maxPending?: number;
		readonly now?: () => number;
		/** `false` logs a failure's message as well as its name. */
		readonly production?: boolean;
	} = {},
): ObservedAccountMailDispatcher {
	const maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;

	const now = options.now ?? (() => performance.now());

	if (!Number.isSafeInteger(maxPending) || maxPending < 1) {
		throw new TypeError('Account mail maxPending must be a positive integer.');
	}

	const pending = new Set<Promise<void>>();

	const waiting: (() => void)[] = [];

	let inFlight = 0;

	let dropped = 0;

	let warnedAt: number | undefined;

	const report = (error: unknown) => {
		try {
			const failure = error instanceof Error ? error : undefined;

			logger.error('Account mail work unavailable', {
				codes: transportErrorCodes(error),
				error: failure?.name ?? typeof error,
				...(options.production === false ? { message: failure?.message } : {}),
			});
		} catch {
			// A logging failure cannot alter the accepted response.
		}
	};

	// A full process drops the mail; the client still gets the neutral response.
	const drop = () => {
		dropped = Math.min(Number.MAX_SAFE_INTEGER, dropped + 1);

		const at = now();

		if (warnedAt !== undefined && at - warnedAt < DROP_WARNING_INTERVAL_MS) {
			return;
		}

		warnedAt = at;

		try {
			logger.warn('Account mail dispatcher full; mail dropped', {
				maxPending,
				strata_account_mail_dropped_total: dropped,
			});
		} catch {
			// A logging failure cannot alter the accepted response.
		}
	};

	/** Runs the work when one of the few places is free, in order of arrival. */
	const inTurn = async (work: () => Promise<unknown>) => {
		// Leave the request's microtask continuation first, so the neutral response is complete
		// before any account-specific work runs.
		await Bun.sleep(0);

		if (inFlight >= ACCOUNT_MAIL_MAX_IN_FLIGHT) {
			// Whoever ends hands its place over.
			await new Promise<void>((resolve) => waiting.push(resolve));
		} else {
			inFlight++;
		}

		try {
			await work();
		} finally {
			const next = waiting.shift();

			if (next) {
				next();
			} else {
				inFlight--;
			}
		}
	};

	const accept = (run: () => Promise<void>) => {
		if (pending.size >= maxPending) {
			drop();

			return;
		}

		const settle = async () => {
			try {
				await run();
			} catch (error) {
				report(error);
			}
		};

		const running: Promise<void> = settle().finally(() => pending.delete(running));

		pending.add(running);
	};

	const dispatch = (tenantId: number, work: (ports: ExecutionPersistence) => Promise<void>) =>
		accept(() =>
			invoke(
				{
					kind: 'command',
					tenant: { id: tenantId },
					actor: { kind: 'system', policy: 'auth.account-mail' },
				},
				(ports) => inTurn(() => work(ports)),
				// Shutdown waits for accepted mail, which keeps its database access meanwhile.
				{ drainOnStop: true },
			),
		);

	return Object.assign(dispatch, {
		send: (work: () => Promise<unknown>) => accept(() => inTurn(work)),
		snapshot: (): AccountMailDispatchSnapshot =>
			Object.freeze({ pending: pending.size, maxPending, dropped }),
		settled: async () => void (await Promise.all(pending)),
	});
}

/** A reset is neutral even for an unknown account. Verification requires a trusted principal.
 * Never rely on bearer credentials carrying an email address. Read it under the account lock.
 */
export async function requestAccountMail<Ports>(
	request: Request,
	target: string | { id: number; authVersion: number },
	options: {
		admit: (request: Request, email: string) => Promise<Response | undefined>;
		lookup: (email: string) => Promise<{ id: number } | null>;
		lock: (
			id: number,
			work: (account: AuthUserRecord | null, child: Ports) => Promise<Response | undefined>,
		) => Promise<Response | undefined>;
		issue: (child: Ports, id: number, email: string, verification: boolean) => Promise<void>;
	},
): Promise<Response | undefined> {
	let id: number;

	if (typeof target === 'string') {
		const refusal = await options.admit(request, target);

		if (refusal) {
			return refusal;
		}

		const candidate = await options.lookup(target);

		if (!candidate) {
			return undefined;
		}

		id = candidate.id;
	} else {
		id = target.id;
	}

	return options.lock(id, async (account, child) => {
		if (typeof target === 'string') {
			if (!account?.is_active || account.email !== target) {
				return undefined;
			}
		} else {
			if (!account?.is_active || !account.email || account.auth_version !== target.authVersion) {
				throw new ConflictError('Account changed. Sign in again.');
			}

			const refusal = await options.admit(request, account.email);

			if (refusal || account.email_verified_at) {
				return refusal;
			}
		}

		await options.issue(child, id, account.email, typeof target !== 'string');

		return undefined;
	});
}
