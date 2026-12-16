import { createHmac, randomBytes } from 'node:crypto';

import {
	isAccountActive,
	isValidAuthVersion,
	matchesAuthVersion,
} from '@getstrata/core/auth/accountState';
import type { AuthUser } from '@getstrata/core/auth/authContext';
import {
	authenticateProof,
	type AuthGuard,
	AuthManager,
	type AuthManagerOptions,
	type AuthOutcome,
	authUserFromOutcome,
} from '@getstrata/core/auth/guard';
import { isSessionInvalidated, sessionBrowserCookieName } from '@getstrata/core/auth/sessionCookie';
import type { ScopedPolicy } from '@getstrata/core/contracts/persistence';
import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';
import { UnauthorizedError } from '@getstrata/core/errors/http';
import { readRequestCookie } from '@getstrata/core/http/cookies';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';
import type { AuthEvents } from '@getstrata/core/security/securityEvents';
import { timingSafeCompareString } from '@getstrata/core/security/timingSafeCompare';

import { recordAuthEventAfterCommit } from '../auth/authEvents';

type Selected = DatabaseSession | TransactionSession;

function sqlPlaceholder(sql: Selected, index: number): string {
	return sql.dialect.placeholder(index);
}

function sqlNow(sql: Selected): string {
	return sql.dialect.nowExpression();
}

function executeSql<Row>(
	sql: Selected,
	text: string,
	params: readonly unknown[] = [],
): Promise<readonly Row[]> {
	return sql.execute<Row>({ text, params });
}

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
	learn_subscriber?: boolean;
	is_admin?: boolean;
	is_active?: boolean;
	auth_version?: number;
	mfa_enabled?: boolean;
	email_verified_at?: Date | string | null;
}

interface SessionRow {
	id?: string;
	user_id?: number;
	name?: string | null;
	first_name?: string | null;
	last_name?: string | null;
	email?: string | null;
	learn_subscriber?: boolean | null;
	is_admin?: boolean | null;
	is_active?: boolean | number | string | null;
	auth_version?: number;
	mfa_enabled?: boolean;
	email_verified_at?: Date | string | null;
	session_valid_after?: Date | string | null;
	expires_at?: Date;
	created_at?: Date | string | null;
	session_created_at?: Date | string | null;
	last_active_at?: Date | string | null;
}

export type LoadSessionUser = (
	sql: Selected,
	policy: ScopedPolicy,
	rls: boolean,
	sessionId: string,
	idleSeconds: number,
) => Promise<SessionUser | null>;

export interface SessionCreateMeta {
	/** The browser signing in again. Its previous same-account cookie is retired on successful login. */
	request?: Request;
	userAgent?: string | null;
	ipAddress?: string | null;
}

export interface BrowserSessionRecord {
	id: string;
	user_id: number;
	user_agent: string | null;
	ip_address: string | null;
	last_active_at: Date | string | null;
	expires_at: Date | string;
}

export type MapSessionUser = (user: SessionUser) => AuthUser;

function defaultMapSessionUser(user: SessionUser): AuthUser {
	return {
		id: user.id,
		...(user.auth_version !== undefined ? { authVersion: user.auth_version } : {}),
		role: user.is_admin ? 'admin' : 'member',
		...(user.email_verified_at !== undefined ? { emailVerifiedAt: user.email_verified_at } : {}),
	};
}

function sessionDisplayName(row: SessionRow, email: string): string {
	if (typeof row.name === 'string' && row.name.trim() !== '') {
		return row.name;
	}

	const first = typeof row.first_name === 'string' ? row.first_name.trim() : '';

	const last = typeof row.last_name === 'string' ? row.last_name.trim() : '';

	const composed = `${first} ${last}`.trim();

	return composed || email;
}

function mapSessionUserRow(row: SessionRow): SessionUser {
	const email = typeof row.email === 'string' ? row.email : '';

	return {
		id: Number(row.user_id ?? row.id),
		name: sessionDisplayName(row, email),
		email,
		...(row.auth_version !== undefined ? { auth_version: row.auth_version } : {}),
		learn_subscriber: Boolean(row.learn_subscriber),
		is_admin: Boolean(row.is_admin),
		...(row.mfa_enabled !== undefined ? { mfa_enabled: row.mfa_enabled === true } : {}),
		...(row.is_active !== undefined
			? { is_active: row.is_active === true || row.is_active === 1 || row.is_active === '1' }
			: {}),
		...(row.email_verified_at !== undefined ? { email_verified_at: row.email_verified_at } : {}),
	};
}

const DEFAULT_IDLE_SECONDS = 2 * 60 * 60;

function liveSession(sql: Selected): string {
	return `expires_at > ${sqlNow(sql)}
       AND COALESCE(last_active_at, created_at) > ${sqlNow(sql)} - make_interval(secs => $2::double precision)`;
}

async function defaultLoadSessionUser(
	sql: Selected,
	policy: ScopedPolicy,
	rls: boolean,
	sessionId: string,
	idleSeconds: number,
): Promise<SessionUser | null> {
	const sessionRows = await identifier(sql, policy, rls, sessionId, async (sql) => {
		// PostgreSQL executes the data-modifying CTE even when the outer query only
		// reads live. The second predicate prevents concurrent touches going backwards.
		return await executeSql<SessionRow>(
			sql,
			`WITH live AS MATERIALIZED (
       SELECT *, created_at AS session_created_at FROM sessions
       WHERE id = $1 AND ${liveSession(sql)}
     ), touched AS (
       UPDATE sessions AS s SET last_active_at = NOW()
       FROM live WHERE s.id = live.id
       AND COALESCE(s.last_active_at, s.created_at) <= NOW() - make_interval(secs => LEAST(60, $2::double precision / 4))
     )
     SELECT * FROM live`,
			[sessionId, idleSeconds],
		);
	});

	const session = sessionRows[0];

	if (!session) {
		return null;
	}

	const userId = Number(session.user_id);

	if (!Number.isInteger(userId) || userId <= 0) {
		return null;
	}

	return await identifier(sql, policy, rls, userId, async (sql) => {
		const rows = await executeSql<SessionRow>(
			sql,
			`SELECT * FROM users WHERE id = ${sqlPlaceholder(sql, 1)}`,
			[userId],
		);

		const row = rows[0];

		if (!row) {
			return null;
		}

		const createdSource = session.session_created_at;

		const createdAt =
			createdSource instanceof Date
				? createdSource.getTime()
				: createdSource
					? Date.parse(String(createdSource))
					: Number.NaN;

		if (
			row.auth_version !== undefined
				? !matchesAuthVersion(session.auth_version, row.auth_version)
				: !Number.isFinite(createdAt) || isSessionInvalidated(createdAt, row.session_valid_after)
		) {
			return null;
		}

		return mapSessionUserRow({ ...row, user_id: userId, session_created_at: createdSource });
	});
}

function redirectWithCookie(location: string, setCookie: string, status: number): Response {
	return new Response(null, {
		status,
		headers: {
			Location: location,
			'Set-Cookie': setCookie,
		},
	});
}

export class CookieSessionStore {
	constructor(
		private readonly selected: Selected,
		private readonly policy: ScopedPolicy,
		private readonly secret: string,
		private readonly config: { production: boolean; rls: boolean },
		private readonly cookieName = 'strata_session',
		private readonly maxAgeSeconds = 60 * 60 * 24 * 14,
		private readonly loadSessionUser: LoadSessionUser = defaultLoadSessionUser,
		private readonly idleSeconds = DEFAULT_IDLE_SECONDS,
	) {
		for (const seconds of [maxAgeSeconds, idleSeconds]) {
			if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 2_147_483_647) {
				throw new TypeError('Session lifetimes must be positive whole seconds.');
			}
		}
	}

	private browserCookieName(): string {
		return sessionBrowserCookieName(this.cookieName, this.config.production);
	}

	cookieHeader(_user: SessionUser, sessionId: string): string {
		const payload = `${sessionId}.${this.sign(sessionId)}`;

		return this.withSecureFlag(
			`${this.browserCookieName()}=${payload}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${this.maxAgeSeconds}`,
		);
	}

	clearCookieHeader(): string {
		return this.withSecureFlag(
			`${this.browserCookieName()}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
		);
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
		const cookie = readRequestCookie(request, this.browserCookieName());

		const raw = cookie ?? null;

		if (!raw) {
			return null;
		}

		const parts = raw.split('.');

		if (parts.length !== 2) {
			return null;
		}

		const [sessionId, signature] = parts;

		if (!sessionId || !signature || !timingSafeCompareString(signature, this.sign(sessionId))) {
			return null;
		}

		return sessionId;
	}

	private withSecureFlag(header: string): string {
		if (!this.config.production) {
			return header;
		}

		return `${header}; Secure`;
	}

	async create(user: SessionUser, meta: SessionCreateMeta = {}): Promise<string> {
		const malformedVersion =
			user.auth_version !== undefined && !isValidAuthVersion(user.auth_version);

		if (!isAccountActive(user) || malformedVersion) {
			throw new UnauthorizedError();
		}

		const id = randomBytes(32).toString('hex');

		const expires = new Date(Date.now() + this.maxAgeSeconds * 1000);

		await identifier(this.selected, this.policy, this.config.rls, user.id, async (sql) => {
			const previous = meta.request && this.sessionIdFromRequest(meta.request);

			if (previous) {
				await executeSql(sql, 'DELETE FROM sessions WHERE user_id = $1 AND id = $2', [
					user.id,
					previous,
				]);
			}

			await executeSql(
				sql,
				`INSERT INTO sessions (id, user_id, expires_at, user_agent, ip_address, last_active_at, created_at${user.auth_version !== undefined ? ', auth_version' : ''})
       VALUES (${sqlPlaceholder(sql, 1)}, ${sqlPlaceholder(sql, 2)}, ${sqlPlaceholder(sql, 3)}, ${sqlPlaceholder(sql, 4)}, ${sqlPlaceholder(sql, 5)}, ${sqlNow(sql)}, ${sqlNow(sql)}${user.auth_version !== undefined ? `, ${sqlPlaceholder(sql, 6)}` : ''})`,
				[
					id,
					user.id,
					sql.dialect.timestampValue(expires),
					meta.userAgent ?? null,
					meta.ipAddress ?? null,
					...(user.auth_version !== undefined ? [user.auth_version] : []),
				],
			);
		});

		return id;
	}

	async destroy(sessionId: string, events?: AuthEvents): Promise<void> {
		await identifier(this.selected, this.policy, this.config.rls, sessionId, async (sql) => {
			const returning = events ? sql.dialect.returningClause('id') : '';

			const rows = await executeSql(
				sql,
				`DELETE FROM sessions WHERE id = ${sqlPlaceholder(sql, 1)}${returning}`,
				[sessionId],
			);

			if (events && rows.length) {
				recordAuthEventAfterCommit(sql, events, 'logout', 'success', 'session');
			}
		});
	}

	async destroyAllSessions(userId: number): Promise<void> {
		await identifier(this.selected, this.policy, this.config.rls, userId, async (sql) => {
			await executeSql(sql, `DELETE FROM sessions WHERE user_id = ${sqlPlaceholder(sql, 1)}`, [
				userId,
			]);
		});
	}

	async destroyOtherSessions(userId: number, keepSessionId: string): Promise<void> {
		await identifier(this.selected, this.policy, this.config.rls, userId, async (sql) => {
			await executeSql(
				sql,
				`DELETE FROM sessions WHERE user_id = ${sqlPlaceholder(sql, 1)} AND id <> ${sqlPlaceholder(sql, 2)}`,
				[userId, keepSessionId],
			);
		});
	}

	async listForUser(userId: number): Promise<readonly BrowserSessionRecord[]> {
		const dialect = this.selected.dialect;

		return await identifier(this.selected, this.policy, this.config.rls, userId, (sql) =>
			executeSql<BrowserSessionRecord>(
				sql,
				`SELECT id, user_id, user_agent, ip_address, last_active_at, expires_at
       FROM sessions
       WHERE user_id = ${dialect.placeholder(1)} AND ${liveSession(sql)}
       ORDER BY last_active_at DESC${dialect.nullsLastSuffix()}, expires_at DESC`,
				[userId, this.idleSeconds],
			),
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

		return identifier(this.selected, this.policy, this.config.rls, userId, async (sql) => {
			const removed = await executeSql(
				sql,
				'DELETE FROM sessions WHERE user_id = $1 AND id = $2 RETURNING id',
				[userId, match.id],
			);

			return removed.length === 1;
		});
	}

	async touch(sessionId: string): Promise<void> {
		await identifier(this.selected, this.policy, this.config.rls, sessionId, async (sql) => {
			await executeSql(
				sql,
				`UPDATE sessions SET last_active_at = ${sqlNow(sql)} WHERE id = $1 AND ${liveSession(sql)}`,
				[sessionId, this.idleSeconds],
			);
		});
	}

	async read(request: Request): Promise<SessionUser | null> {
		const sessionId = this.sessionIdFromRequest(request);

		if (!sessionId) {
			return null;
		}

		const user = await this.loadSessionUser(
			this.selected,
			this.policy,
			this.config.rls,
			sessionId,
			this.idleSeconds,
		);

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
		this.registerGuard('web', guard);
		this.registerGuard('session', guard);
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

		return { sessionId, setCookie: this.store.cookieHeader(user, sessionId) };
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

export interface CreateCookieSessionAuthManagerOptions extends AuthManagerOptions {
	readonly authEvents?: AuthEvents;
	selected: Selected;
	policy: ScopedPolicy;
	secret: string;
	production: boolean;
	rls: boolean;
	cookieName?: string;
	maxAgeSeconds?: number;
	idleSeconds?: number;
	mapUser?: MapSessionUser;
	loadSessionUser?: LoadSessionUser;
}

export function createCookieSessionAuthManager(
	options: CreateCookieSessionAuthManagerOptions,
): CookieSessionAuthManager {
	if (!options.secret) {
		throw new TypeError('An explicit session secret is required.');
	}

	const store = new CookieSessionStore(
		options.selected,
		options.policy,
		options.secret,
		{ production: options.production, rls: options.rls },
		options.cookieName,
		options.maxAgeSeconds,
		options.loadSessionUser,
		options.idleSeconds,
	);

	return new CookieSessionAuthManager(store, options.mapUser ?? defaultMapSessionUser, options);
}

export { defaultMapSessionUser };
