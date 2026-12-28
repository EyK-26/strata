import { createHmac, randomBytes } from 'node:crypto';

import { isAccountActive, isValidAuthVersion, matchesAuthVersion } from '#core/auth/accountState';
import type { AuthUser } from '#core/auth/authContext';
import {
	authenticateProof,
	type AuthGuard,
	AuthManager,
	type AuthManagerOptions,
	type AuthOutcome,
	authUserFromOutcome,
} from '#core/auth/guard';
import { sessionBrowserCookieName } from '#core/auth/sessionCookie';
import type { ScopedPolicy } from '#core/contracts/persistence';
import type { DatabaseSession, TransactionSession } from '#core/database/session';
import { UnauthorizedError } from '#core/errors/http';
import { readRequestCookie } from '#core/http/cookies';
import { currentRequestMeta } from '#core/http/requestMetaContext';
import { cookieHeader } from '#core/security/cookie';
import type { AuthEvents } from '#core/security/securityEvents';
import { timingSafeCompareString } from '#core/security/timingSafeCompare';

import { recordAuthEventAfterCommit } from '../auth/authEvents';

type Selected = DatabaseSession | TransactionSession;

function identifier<T>(
	sql: Selected,
	policy: ScopedPolicy,
	productionRls: boolean,
	id: string | number,
	work: (child: Selected) => T | Promise<T>,
): Promise<T> {
	return productionRls
		? policy.run(sql, { kind: 'identifier', identifier: id }, work)
		: Promise.resolve(work(sql));
}

export interface SessionUser {
	id: number;
	name: string;
	email: string;
	is_admin?: boolean;
	/** Only `true` admits; a user mapper is checked at runtime too. */
	is_active: boolean;
	/** The account's credential epoch; a session without a valid one is refused. */
	auth_version: number;
	mfa_enabled?: boolean;
	email_verified_at?: Date | string | null;
}

interface SessionRow {
	id?: string;
	user_id?: number;
	name?: string | null;
	email?: string | null;
	is_admin?: boolean | null;
	is_active?: boolean | null;
	auth_version?: number;
	mfa_enabled?: boolean;
	email_verified_at?: Date | string | null;
	expires_at?: Date;
	last_active_at?: Date | string | null;
}

interface SessionScope {
	readonly value: string;
	readonly expiresAt: number;
}

export interface SessionCreateMeta {
	/** The browser signing in again. Its previous signed session is retired on successful login. */
	request?: Request;
	userAgent?: string | null;
	ipAddress?: string | null;
	/** A trusted authentication scope, signed alongside the session identifier. */
	scope?: SessionScope;
}

interface BrowserSessionRecord {
	id: string;
	user_id: number;
	user_agent: string | null;
	ip_address: string | null;
	last_active_at: Date | string | null;
	expires_at: Date | string;
}

type MapSessionUser = (user: SessionUser) => AuthUser;

function defaultMapSessionUser(user: SessionUser): AuthUser {
	return {
		id: user.id,
		isActive: user.is_active,
		authVersion: user.auth_version,
		role: user.is_admin ? 'admin' : 'member',
		...(user.email_verified_at !== undefined ? { emailVerifiedAt: user.email_verified_at } : {}),
	};
}

function mapSessionUserRow(row: SessionRow & { auth_version: number }): SessionUser {
	const email = typeof row.email === 'string' ? row.email : '';

	return {
		id: Number(row.user_id ?? row.id),
		name: typeof row.name === 'string' && row.name.trim() !== '' ? row.name : email,
		email,
		auth_version: row.auth_version,
		is_admin: Boolean(row.is_admin),
		...(row.mfa_enabled !== undefined ? { mfa_enabled: row.mfa_enabled === true } : {}),
		// A row without a boolean status is inactive; read() refuses it.
		is_active: row.is_active === true,
		...(row.email_verified_at !== undefined ? { email_verified_at: row.email_verified_at } : {}),
	};
}

const DEFAULT_IDLE_SECONDS = 2 * 60 * 60;

const LIVE_SESSION = `expires_at > NOW()
       AND COALESCE(last_active_at, created_at) > NOW() - make_interval(secs => $2::double precision)`;

function redirectWithCookie(location: string, setCookie: string, status: number): Response {
	return new Response(null, {
		status,
		headers: {
			Location: location,
			'Set-Cookie': setCookie,
		},
	});
}

export interface CookieSessionStoreOptions {
	readonly selected: Selected;
	readonly policy: ScopedPolicy;
	readonly secret: string;
	readonly production: boolean;
	readonly workspaces: boolean;
	readonly cookieName?: string;
	readonly maxAgeSeconds?: number;
	readonly idleSeconds?: number;
}

export class CookieSessionStore {
	private readonly selected: Selected;
	private readonly policy: ScopedPolicy;
	private readonly secret: string;
	private readonly production: boolean;
	private readonly workspaces: boolean;
	private readonly cookieName: string;
	private readonly maxAgeSeconds: number;
	private readonly idleSeconds: number;

	constructor(options: CookieSessionStoreOptions) {
		this.selected = options.selected;
		this.policy = options.policy;
		this.secret = options.secret;
		this.production = options.production;
		this.workspaces = options.workspaces;
		this.cookieName = options.cookieName ?? 'strata_session';
		this.maxAgeSeconds = options.maxAgeSeconds ?? 60 * 60 * 24 * 14;
		this.idleSeconds = options.idleSeconds ?? DEFAULT_IDLE_SECONDS;

		for (const seconds of [this.maxAgeSeconds, this.idleSeconds]) {
			if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 2_147_483_647) {
				throw new TypeError('Session lifetimes must be positive whole seconds.');
			}
		}
	}

	private browserCookieName(): string {
		return sessionBrowserCookieName(this.cookieName, this.production);
	}

	cookieHeader(sessionId: string, meta: SessionCreateMeta = {}): string {
		const scope = meta.scope;

		const credential = scope ? `${sessionId}.${scope.value}.${scope.expiresAt}` : sessionId;

		const payload = `${credential}.${this.sign(credential)}`;

		const maxAge = scope
			? Math.max(0, Math.ceil((scope.expiresAt - Date.now()) / 1000))
			: this.maxAgeSeconds;

		return cookieHeader(this.cookieName, payload, { maxAge, production: this.production });
	}

	clearCookieHeader(): string {
		return cookieHeader(this.cookieName, '', { maxAge: 0, production: this.production });
	}

	hasCredential(request: Request): boolean {
		// Check presence before decoding/signature validation: malformed supplied cookies
		// are invalid credentials, never an excuse to try a weaker guard.
		return (
			readRequestCookie(request, this.browserCookieName()) !== null ||
			(request.headers
				.get('cookie')
				?.split(';')
				.some((part) => {
					const separator = part.indexOf('=');

					return (
						(separator === -1 ? part : part.slice(0, separator)).trim() === this.browserCookieName()
					);
				}) ??
				false)
		);
	}

	sessionIdFromRequest(request: Request): string | null {
		return this.credential(request)?.sessionId ?? null;
	}

	sessionScopeFromRequest(request: Request): SessionScope | undefined {
		return this.credential(request)?.scope;
	}

	private credential(request: Request) {
		const raw = readRequestCookie(request, this.browserCookieName());

		if (!raw) {
			return null;
		}

		const parts = raw.split('.');

		const signature = parts.pop();

		const [sessionId, value, expiry] = parts;

		const expiresAt = Number(expiry);

		const scoped =
			parts.length === 3 &&
			value &&
			/^[a-f0-9]{64}$/u.test(value) &&
			Number.isSafeInteger(expiresAt) &&
			expiresAt > 0;

		if (
			!sessionId ||
			!(parts.length === 1 || scoped) ||
			!signature ||
			!timingSafeCompareString(signature, this.sign(parts.join('.')))
		) {
			return null;
		}

		return { sessionId, scope: scoped ? { value, expiresAt } : undefined };
	}

	async create(user: SessionUser, meta: SessionCreateMeta = {}): Promise<string> {
		// The type requires both flags; a value from a custom mapper is still checked here.
		if (!isAccountActive(user)) {
			throw new UnauthorizedError();
		}

		const id = randomBytes(32).toString('hex');

		const maximumExpiry = Date.now() + this.maxAgeSeconds * 1000;

		const scope = meta.scope;

		if (
			scope &&
			(!/^[a-f0-9]{64}$/u.test(scope.value) ||
				!Number.isSafeInteger(scope.expiresAt) ||
				scope.expiresAt < 1 ||
				scope.expiresAt > maximumExpiry)
		) {
			throw new TypeError(
				'Session scope requires a SHA-256 digest and an expiry within the configured maximum lifetime.',
			);
		}

		const expires = new Date(scope?.expiresAt ?? maximumExpiry);

		const previous = meta.request && this.sessionIdFromRequest(meta.request);

		const insert = (selected: Selected) =>
			identifier(selected, this.policy, this.workspaces, user.id, async (sql) => {
				await sql.execute({
					text: `INSERT INTO sessions (id, user_id, expires_at, user_agent, ip_address, last_active_at, created_at, auth_version)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), $6)`,
					params: [
						id,
						user.id,
						expires.toISOString(),
						meta.userAgent ?? null,
						meta.ipAddress ?? null,
						user.auth_version,
					],
				});
			});

		if (previous) {
			await this.selected.transaction(async (selected) => {
				await identifier(selected, this.policy, this.workspaces, previous, async (sql) => {
					await sql.execute({ text: 'DELETE FROM sessions WHERE id = $1', params: [previous] });
				});
				await insert(selected);
			});
		} else {
			await insert(this.selected);
		}

		return id;
	}

	async destroy(sessionId: string, events?: AuthEvents): Promise<void> {
		await identifier(this.selected, this.policy, this.workspaces, sessionId, async (sql) => {
			const returning = events ? ' RETURNING id' : '';

			const rows = await sql.execute({
				text: `DELETE FROM sessions WHERE id = $1${returning}`,
				params: [sessionId],
			});

			if (events && rows.length) {
				recordAuthEventAfterCommit(sql, events, 'logout', 'success', 'session');
			}
		});
	}

	async destroyAllSessions(userId: number): Promise<void> {
		await identifier(this.selected, this.policy, this.workspaces, userId, async (sql) => {
			await sql.execute({ text: 'DELETE FROM sessions WHERE user_id = $1', params: [userId] });
		});
	}

	async destroyOtherSessions(userId: number, keepSessionId: string): Promise<void> {
		await identifier(this.selected, this.policy, this.workspaces, userId, async (sql) => {
			await sql.execute({
				text: 'DELETE FROM sessions WHERE user_id = $1 AND id <> $2',
				params: [userId, keepSessionId],
			});
		});
	}

	async listForUser(userId: number): Promise<readonly BrowserSessionRecord[]> {
		return await identifier(this.selected, this.policy, this.workspaces, userId, (sql) =>
			sql.execute<BrowserSessionRecord>({
				text: `SELECT id, user_id, user_agent, ip_address, last_active_at, expires_at
       FROM sessions
       WHERE user_id = $1 AND ${LIVE_SESSION}
       ORDER BY last_active_at DESC NULLS LAST, expires_at DESC`,
				params: [userId, this.idleSeconds],
			}),
		);
	}

	/** Display handles are purpose-bound and cannot be used as cookies. */
	async devices(userId: number, request: Request) {
		const current = this.sessionIdFromRequest(request);

		const rows = await this.listForUser(userId);

		return rows.map((row) => ({
			device: this.sign(`device:${userId}:${row.id}`),
			current: row.id === current,
			userAgent: row.user_agent,
			ipAddress: row.ip_address,
			lastActiveAt: row.last_active_at,
			expiresAt: row.expires_at,
		}));
	}

	async revokeDevice(userId: number, device: string): Promise<boolean> {
		const rows = await this.listForUser(userId);

		const match = rows.find((row) => this.sign(`device:${userId}:${row.id}`) === device);

		if (!match) {
			return false;
		}

		return identifier(this.selected, this.policy, this.workspaces, userId, async (sql) => {
			const removed = await sql.execute({
				text: 'DELETE FROM sessions WHERE user_id = $1 AND id = $2 RETURNING id',
				params: [userId, match.id],
			});

			return removed.length === 1;
		});
	}

	/** The account of a live session, read and touched in one statement. */
	private async load(sessionId: string): Promise<SessionUser | null> {
		const sessionRows = await identifier(
			this.selected,
			this.policy,
			this.workspaces,
			sessionId,
			// PostgreSQL executes the data-modifying CTE even when the outer query only
			// reads live. The second predicate prevents concurrent touches going backwards.
			(sql) =>
				sql.execute<SessionRow>({
					text: `WITH live AS MATERIALIZED (
       SELECT * FROM sessions
       WHERE id = $1 AND ${LIVE_SESSION}
     ), touched AS (
       UPDATE sessions AS s SET last_active_at = NOW()
       FROM live WHERE s.id = live.id
       AND COALESCE(s.last_active_at, s.created_at) <= NOW() - make_interval(secs => LEAST(60, $2::double precision / 4))
     )
     SELECT * FROM live`,
					params: [sessionId, this.idleSeconds],
				}),
		);

		const session = sessionRows[0];

		if (!session) {
			return null;
		}

		const userId = Number(session.user_id);

		if (!Number.isInteger(userId) || userId <= 0) {
			return null;
		}

		const rows = await identifier(this.selected, this.policy, this.workspaces, userId, (sql) =>
			sql.execute<SessionRow>({ text: 'SELECT * FROM users WHERE id = $1', params: [userId] }),
		);

		const row = rows[0];

		// A users row without a valid epoch, or a session issued under another, is refused.
		if (
			!row ||
			!isValidAuthVersion(row.auth_version) ||
			!matchesAuthVersion(session.auth_version, row.auth_version)
		) {
			return null;
		}

		return mapSessionUserRow({ ...row, user_id: userId, auth_version: row.auth_version });
	}

	async read(request: Request): Promise<SessionUser | null> {
		const sessionId = this.sessionIdFromRequest(request);

		if (!sessionId) {
			return null;
		}

		const user = await this.load(sessionId);

		return user && isAccountActive(user) ? user : null;
	}

	private sign(value: string): string {
		return createHmac('sha256', this.secret).update(value).digest('hex').slice(0, 32);
	}
}

export class CookieSessionGuard implements AuthGuard {
	constructor(
		private readonly store: CookieSessionStore,
		private readonly mapUser: MapSessionUser = defaultMapSessionUser,
	) {}

	authenticate(request: Request): Promise<AuthOutcome> {
		return authenticateProof(
			'session',
			() => this.store.hasCredential(request),
			() => this.resolveUser(request),
		);
	}
	async resolve(request: Request): Promise<AuthUser | null> {
		return authUserFromOutcome(await this.authenticate(request));
	}
	private async resolveUser(request: Request): Promise<AuthUser | null> {
		const user = await this.store.read(request);

		if (!user) {
			return null;
		}

		return this.mapUser(user);
	}
}

export class CookieSessionAuthManager extends AuthManager {
	private readonly authEvents: AuthEvents | undefined;

	constructor(
		readonly store: CookieSessionStore,
		mapUser: MapSessionUser = defaultMapSessionUser,
		options: AuthManagerOptions & { readonly authEvents?: AuthEvents } = {},
	) {
		const guard = new CookieSessionGuard(store, mapUser);

		super(guard, options);
		this.authEvents = options.authEvents;
	}

	async signIn(
		user: SessionUser,
		meta: SessionCreateMeta = {},
	): Promise<{ sessionId: string; setCookie: string }> {
		const current = currentRequestMeta();

		const sessionId = await this.store.create(user, {
			...meta,
			userAgent: meta.userAgent ?? current.userAgent ?? null,
			ipAddress: meta.ipAddress ?? current.ipAddress ?? null,
		});

		return { sessionId, setCookie: this.store.cookieHeader(sessionId, meta) };
	}

	async signOut(request: Request): Promise<{ setCookie: string }> {
		const sessionId = this.store.sessionIdFromRequest(request);

		if (sessionId) {
			await this.store.destroy(sessionId, this.authEvents);
		}

		return { setCookie: this.store.clearCookieHeader() };
	}

	async signInRedirect(
		user: SessionUser,
		location: string,
		status = 302,
		meta: SessionCreateMeta = {},
	): Promise<Response> {
		const { setCookie } = await this.signIn(user, meta);

		return redirectWithCookie(location, setCookie, status);
	}

	async signOutRedirect(request: Request, location: string, status = 302): Promise<Response> {
		const { setCookie } = await this.signOut(request);

		return redirectWithCookie(location, setCookie, status);
	}
}

type CreateCookieSessionAuthManagerOptions = CookieSessionStoreOptions &
	AuthManagerOptions & {
		readonly authEvents?: AuthEvents;
		readonly mapUser?: MapSessionUser;
	};

export function createCookieSessionAuthManager(
	options: CreateCookieSessionAuthManagerOptions,
): CookieSessionAuthManager {
	if (!options.secret) {
		throw new TypeError('An explicit session secret is required.');
	}

	return new CookieSessionAuthManager(new CookieSessionStore(options), options.mapUser, options);
}
