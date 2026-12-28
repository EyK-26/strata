/** The one object a declared handler receives. What it may not use is read when asked for. */

import type { PolicyAuthorizer } from '#core/auth/policy';
import { UnauthorizedError } from '#core/errors/http';
import { CookieJar, type CookieJarOptions, type Cookies } from '#core/http/cookieJar';
import { parsePaginationQuery } from '#core/http/pagination';

import type { BusinessRequestPorts } from '../persistenceContracts';

import type { UrlFor } from './types';

const NO_PARAMS: Readonly<Record<string, string>> = Object.freeze({});

/** What a context takes from the application. */
interface ContextServices {
	readonly url: UrlFor;
	gate(): PolicyAuthorizer;
	/** Why no policy can decide `action` on `resource`, or `undefined` if one can. */
	policyProblem(resource: string, action: string): string | undefined;
	/** How the application's cookies are named and signed. */
	cookies(): CookieJarOptions;
}

/** What the route resolved before its handler runs. */
interface ResolvedValues {
	readonly input: unknown;
	readonly query: unknown;
	readonly record: unknown;
	readonly parent: unknown;
	/** The name of a cached route: its action does not run for a stored response. */
	readonly cached?: string;
}

class RouteContext {
	readonly #ports: BusinessRequestPorts;

	#params: Readonly<Record<string, string>> | undefined;

	readonly url: UrlFor;

	readonly input: unknown;

	readonly query: unknown;

	readonly record: unknown;

	readonly parent: unknown;

	readonly #services: ContextServices;

	readonly #cached: string | undefined;

	#cookies: CookieJar | undefined;

	constructor(
		readonly request: Request & { readonly params?: Readonly<Record<string, string>> },
		ports: BusinessRequestPorts,
		services: ContextServices,
		values: ResolvedValues,
	) {
		this.#ports = ports;
		this.#services = services;
		this.url = services.url;
		this.input = values.input;
		this.query = values.query;
		this.record = values.record;
		this.parent = values.parent;
		this.#cached = values.cached;
	}

	/** A function made when read, so that it can be destructured from the context. */
	get authorize() {
		return async (resource: string, action: string, record?: unknown) => {
			// A stored response would be sent without asking again.
			if (this.#cached !== undefined) {
				throw new TypeError(
					`Route "${this.#cached}" is cached: declare "policy" on the route, which is checked before a stored response is sent.`,
				);
			}

			const { user } = this;

			const problem = this.#services.policyProblem(resource, action);

			if (problem) {
				throw new TypeError(problem);
			}

			await this.#services
				.gate()
				.authorizeRecord(resource, action, user, record, { database: this.database });
		};
	}

	get cookies(): Cookies {
		if (this.#cached !== undefined) {
			throw new TypeError(
				`Route "${this.#cached}" is cached: its response is shared, so it has no cookies.`,
			);
		}

		this.#cookies ??= new CookieJar(
			this.request,
			this.#services.cookies(),
			String(this.workspace.id),
		);

		return this.#cookies;
	}

	/** The response with what the handler did to the cookies. */
	withCookies(response: Response): Response {
		return this.#cookies ? this.#cookies.apply(response) : response;
	}

	/** A plain copy: what Bun puts on the request is not data a handler can return. */
	get params() {
		this.#params ??= this.request.params ? Object.freeze({ ...this.request.params }) : NO_PARAMS;

		return this.#params;
	}

	get page() {
		return parsePaginationQuery(this.request);
	}

	get user() {
		const { user } = this.#ports.established.auth;

		if (!user) {
			throw new UnauthorizedError();
		}

		return user;
	}

	get visitor() {
		return this.#ports.established.auth.user;
	}

	get workspace() {
		return this.#ports.established.workspace;
	}

	get database() {
		return this.#ports.database;
	}
}

export type { ContextServices };
export { RouteContext };
