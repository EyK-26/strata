import type { Application } from '@getstrata/core/contracts/application';
import type { AppRouteDeclarations } from '@getstrata/core/contracts/di';

import { createInProcessHandler } from '../web/server';

interface TestApplication {
	readonly application: Pick<Application, 'state' | 'stop'>;
	readonly routes: AppRouteDeclarations;
}

interface TestClientOptions {
	readonly origin?: string;
	readonly environment: Readonly<Record<string, string | undefined>>;
}

interface ActingAsOptions {
	readonly bearer: string;
}

interface TestClient {
	request(path: string, init?: RequestInit): Promise<Response>;
	get(path: string, init?: RequestInit): Promise<Response>;
	postJson(path: string, body: unknown, init?: RequestInit): Promise<Response>;
	putJson(path: string, body: unknown, init?: RequestInit): Promise<Response>;
	patchJson(path: string, body: unknown, init?: RequestInit): Promise<Response>;
	deleteJson(path: string, body?: unknown, init?: RequestInit): Promise<Response>;
	postForm(path: string, body: Record<string, string>, init?: RequestInit): Promise<Response>;
	/** Mutates this client only; the application must authenticate the real credential. */
	actingAs(options: ActingAsOptions): TestClient;
	/** Clears bearer credentials, all cookies and the CSRF token on this client. */
	asGuest(): TestClient;
	/** Fetches the real JSON token endpoint; never manufactures or signs a token. */
	withCsrf(path?: string): Promise<TestClient>;
	close(): Promise<void>;
}

interface TestApp<T extends TestApplication> extends TestClient {
	readonly app: T;
	client(): TestClient;
	stop(): Promise<void>;
}

interface StoredCookie {
	readonly name: string;
	readonly value: string;
	readonly path: string;
	readonly secure: boolean;
	readonly expires?: number;
}

function requestUrl(path: string, origin: string): URL {
	if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
		throw new TypeError('Test requests require an absolute path on the application origin.');
	}

	const url = new URL(path, origin);

	if (url.origin !== origin || url.username || url.password) {
		throw new TypeError('Test requests cannot cross application origins.');
	}

	return url;
}

/** One host only; never forwards credentials to another authority or follows redirects. */
function cookieJar() {
	const values = new Map<string, StoredCookie>();

	return {
		clear: () => values.clear(),
		header(url: URL): string {
			const now = Date.now();

			return [...values.values()]
				.filter((cookie) => {
					if (cookie.expires !== undefined && cookie.expires <= now) {
						return false;
					}

					return (
						(!cookie.secure || url.protocol === 'https:') &&
						(url.pathname === cookie.path ||
							url.pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : `${cookie.path}/`))
					);
				})
				.sort((left, right) => right.path.length - left.path.length)
				.map((cookie) => `${cookie.name}=${cookie.value}`)
				.join('; ');
		},
		accept(response: Response, url: URL): void {
			for (const header of response.headers.getSetCookie()) {
				const [pair = '', ...fields] = header.split(';');

				const equals = pair.indexOf('=');

				if (equals < 1) {
					continue;
				}

				const name = pair.slice(0, equals).trim();

				const value = pair.slice(equals + 1).trim();

				const attributes = new Map(
					fields.map((field) => {
						const [key = '', ...parts] = field.trim().split('=');

						return [key.toLowerCase(), parts.join('=')];
					}),
				);

				const domain = attributes.get('domain')?.replace(/^\./, '').toLowerCase();

				if (domain && domain !== url.hostname.toLowerCase()) {
					throw new TypeError('Test response cookie belongs to another host.');
				}

				const suppliedPath = attributes.get('path');

				const path = suppliedPath?.startsWith('/')
					? suppliedPath
					: url.pathname.slice(0, url.pathname.lastIndexOf('/')) || '/';

				const maxAge = attributes.get('max-age');

				const expires =
					maxAge !== undefined && /^-?\d+$/.test(maxAge)
						? Date.now() + Number(maxAge) * 1000
						: attributes.has('expires')
							? Date.parse(attributes.get('expires') ?? '')
							: undefined;

				const key = `${path}\0${name}`;

				if (expires !== undefined && expires <= Date.now()) {
					values.delete(key);
				} else {
					values.set(key, {
						name,
						value,
						path,
						secure: attributes.has('secure'),
						expires: Number.isFinite(expires) ? expires : undefined,
					});
				}
			}
		},
	};
}

function createTestClient(app: TestApplication, options: TestClientOptions): TestClient {
	const origin = new URL(options.origin ?? 'http://test.local');

	if (
		!['http:', 'https:'].includes(origin.protocol) ||
		origin.username ||
		origin.password ||
		origin.pathname !== '/' ||
		origin.search ||
		origin.hash
	) {
		throw new TypeError('Test client origin must be an HTTP origin without credentials or a path.');
	}

	const dispatch = createInProcessHandler({
		routes: app.routes,
		environment: options.environment,
	});

	const jar = cookieJar();

	const owner = new AbortController();

	const active = new Set<Promise<Response>>();

	const bodies = new Set<ReturnType<NonNullable<Response['body']>['getReader']>>();

	let bearer: string | undefined;

	let csrf: string | undefined;

	let epoch = 0;

	let closing: Promise<void> | undefined;

	const reset = () => {
		epoch++;
		bearer = undefined;
		csrf = undefined;
		jar.clear();
	};

	const request = (path: string, init: RequestInit = {}): Promise<Response> => {
		if (closing || owner.signal.aborted || app.application.state.phase !== 'ready') {
			return Promise.reject(new Error('Test application is not accepting requests.'));
		}

		const url = requestUrl(path, origin.origin);

		const headers = new Headers(init.headers);

		const host = headers.get('host');

		if (host !== null && host !== url.host) {
			throw new TypeError('Test request Host must match the application origin.');
		}

		headers.set('host', url.host);

		if (!headers.has('cookie')) {
			const cookies = jar.header(url);

			if (cookies) {
				headers.set('cookie', cookies);
			}
		}

		if (bearer && !headers.has('authorization')) {
			headers.set('authorization', `Bearer ${bearer}`);
		}

		if (csrf && !['GET', 'HEAD', 'OPTIONS'].includes((init.method ?? 'GET').toUpperCase())) {
			if (!headers.has('x-csrf-token')) {
				headers.set('x-csrf-token', csrf);
			}

			if (!headers.has('origin')) {
				headers.set('origin', origin.origin);
			}
		}

		const admittedEpoch = epoch;

		const signal = init.signal ? AbortSignal.any([owner.signal, init.signal]) : owner.signal;

		const nativeRequest = new Request(url.href, { ...init, headers, signal });

		const running = Promise.resolve()
			.then(() => {
				nativeRequest.signal.throwIfAborted();

				if (app.application.state.phase !== 'ready') {
					throw new Error('Test application is not accepting requests.');
				}

				return dispatch(nativeRequest);
			})
			.then(async (response) => {
				try {
					if (epoch === admittedEpoch && !owner.signal.aborted) {
						jar.accept(response, url);
					}
				} catch (error) {
					try {
						await response.body?.cancel(error);
					} catch (cleanup) {
						throw new AggregateError(
							[error, cleanup],
							'Invalid response cookie and body cleanup failed.',
						);
					}
					throw error;
				}

				if (!response.body) {
					return response;
				}

				const reader = response.body.getReader();

				bodies.add(reader);
				const body = new ReadableStream<Uint8Array>({
					async pull(controller) {
						try {
							const item = await reader.read();

							if (item.done) {
								bodies.delete(reader);
								controller.close();
							} else {
								controller.enqueue(item.value);
							}
						} catch (error) {
							bodies.delete(reader);
							controller.error(error);
						}
					},
					async cancel(reason) {
						try {
							await reader.cancel(reason);
						} finally {
							bodies.delete(reader);
						}
					},
				});

				return new Response(body, {
					status: response.status,
					statusText: response.statusText,
					headers: response.headers,
				});
			});

		active.add(running);
		void running.finally(() => active.delete(running)).catch(() => {});

		return running;
	};

	const sendJson =
		(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE') =>
		(path: string, body?: unknown, init?: RequestInit) => {
			const headers = new Headers(init?.headers);

			if (body !== undefined) {
				headers.set('content-type', 'application/json');
			}

			return request(path, { ...init, method, headers, body: JSON.stringify(body) });
		};

	const client: TestClient = {
		request,
		get: (path, init) => request(path, { ...init, method: 'GET' }),
		postJson: sendJson('POST'),
		putJson: sendJson('PUT'),
		patchJson: sendJson('PATCH'),
		deleteJson: sendJson('DELETE'),
		postForm(path, body, init) {
			const headers = new Headers(init?.headers);

			headers.set('content-type', 'application/x-www-form-urlencoded');

			return request(path, { ...init, method: 'POST', headers, body: new URLSearchParams(body) });
		},
		actingAs(options) {
			if (
				!options ||
				typeof options.bearer !== 'string' ||
				!options.bearer ||
				/\s/.test(options.bearer) ||
				[...options.bearer].some((character) => {
					const code = character.charCodeAt(0);

					return code < 32 || code === 127;
				})
			) {
				throw new TypeError('actingAs requires an actual bearer credential without whitespace.');
			}

			reset();
			bearer = options.bearer;

			return client;
		},
		asGuest() {
			reset();

			return client;
		},
		async withCsrf(path = '/api/v1/auth/csrf') {
			const admittedEpoch = epoch;

			const response = await request(path, { method: 'GET' });

			if (!response.ok) {
				throw new Error('CSRF endpoint refused the test client.');
			}

			const body: unknown = await response.json();

			const token = body && typeof body === 'object' ? Reflect.get(body, 'token') : undefined;

			if (typeof token !== 'string' || !token || token.length > 16_384) {
				throw new TypeError('CSRF endpoint must return a non-empty JSON token.');
			}

			if (epoch === admittedEpoch && !owner.signal.aborted) {
				csrf = token;
			}

			return client;
		},
		close() {
			closing ??= Promise.resolve().then(async () => {
				reset();
				owner.abort(new Error('Test client closed.'));
				await Promise.allSettled([...active]);
				try {
					await Promise.all([...bodies].map((reader) => reader.cancel(owner.signal.reason)));
				} finally {
					bodies.clear();
					await dispatch.drain();
				}
			});

			return closing;
		},
	};

	return Object.freeze(client);
}

/** Own the supplied application; database, fixtures, listeners and migrations stay explicit. */
async function createTestApp<T extends TestApplication>(
	options: TestClientOptions & {
		readonly start: (environment: TestClientOptions['environment']) => Promise<T>;
	},
): Promise<TestApp<T>> {
	if (!options || typeof options.start !== 'function' || !options.environment) {
		throw new TypeError('createTestApp requires an explicit start factory and environment.');
	}

	const environment = Object.freeze({ ...options.environment });

	const app = await options.start(environment);

	const clients = new Set<TestClient>();

	let stopping: Promise<void> | undefined;

	let stopped = false;

	const client = () => {
		if (stopped) {
			throw new Error('Test application is stopping.');
		}

		const created = createTestClient(app, { ...options, environment });

		clients.add(created);

		return created;
	};

	try {
		const primary = client();

		return Object.freeze({
			...primary,
			app,
			client,
			stop() {
				stopped = true;
				stopping ??= (async () => {
					const cleaned = await Promise.allSettled([...clients].map((owned) => owned.close()));

					const failures = cleaned.flatMap((result) =>
						result.status === 'rejected' ? [result.reason] : [],
					);

					const stopped = await app.application.stop();

					if (!stopped.successful) {
						failures.push(
							new Error('Test application shutdown is incomplete.', { cause: stopped }),
						);
					}

					if (failures.length) {
						throw new AggregateError(failures, 'Test application cleanup failed.');
					}
				})();

				return stopping;
			},
		});
	} catch (error) {
		try {
			const stopped = await app.application.stop();

			if (!stopped.successful) {
				throw new Error('Test startup cleanup is incomplete.', { cause: stopped });
			}
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], 'Test client setup and cleanup failed.');
		}
		throw error;
	}
}

export type { ActingAsOptions, TestApplication, TestApp, TestClient, TestClientOptions };
export { createTestApp, createTestClient };
