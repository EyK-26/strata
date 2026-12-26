/**
 * HTTP smoke for create-strata integration extras (OAuth GitHub, billing, webhooks).
 * Runs after generated CLI HTTP smoke — isolated subprocess, not part of bun test coverage.
 */
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import { createProjectEnvironment } from '../packages/create-strata/src/createEnvironment.ts';
import { generateProject, resolveTemplateRoot } from '../packages/create-strata/src/generate.ts';
import { layersFromFlags, parseCreateStrataArgs } from '../packages/create-strata/src/parseArgs.ts';
import {
	createIsolatedPostgres,
	type IsolatedPostgres,
} from '../tests/helpers/isolatedPostgres.ts';
import { isolatedRuntimeEnvironment } from '../tests/helpers/isolatedRuntimeEnvironment.ts';

import { candidatePackage, useStrataPackage } from './candidate-packages';
import { loadGeneratedApp } from './generated-app.ts';

function stripeSignature(
	rawBody: string,
	secret: string,
	timestamp = Math.floor(Date.now() / 1000).toString(),
): string {
	const signature = createHmac('sha256', secret)
		.update(`${timestamp}.${rawBody}`, 'utf8')
		.digest('hex');

	return `t=${timestamp},v1=${signature}`;
}

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) {
		throw new Error(message);
	}
}

type ApplicationOwner = import('#core/contracts/application').Application;

type ChildOwner = Pick<ReturnType<typeof Bun.spawn>, 'exited' | 'kill'>;

async function runChild(cmd: string[], cwd: string, children: Set<ChildOwner>): Promise<void> {
	const child = Bun.spawn({ cmd, cwd, stdout: 'pipe', stderr: 'pipe', timeout: 120_000 });

	children.add(child);
	// Observe exit and both output streams together so output cannot block termination.
	const results = await Promise.allSettled([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);

	const exit = results[0];

	if (exit.status === 'fulfilled') {
		children.delete(child);
	}

	const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));

	if (exit.status === 'fulfilled' && exit.value !== 0) {
		const stdout = results[1].status === 'fulfilled' ? results[1].value : '';

		const stderr = results[2].status === 'fulfilled' ? results[2].value : '';

		errors.push(new Error(`${cmd.join(' ')} failed (exit ${exit.value}):\n${stdout}\n${stderr}`));
	}

	if (errors.length) {
		throw new AggregateError(errors, 'Smoke child failed.');
	}
}

async function main(): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), 'strata-integrations-http-'));

	const children = new Set<ChildOwner>();

	let application: ApplicationOwner | undefined;

	let discovery: ReturnType<typeof Bun.serve> | undefined;

	let reservation: ReturnType<typeof Bun.serve> | undefined;

	let failed = false;

	let primary: unknown;

	const cleanupErrors: unknown[] = [];

	let terminationConfirmed = true;

	let database: IsolatedPostgres | undefined;

	try {
		const flags = parseCreateStrataArgs([
			'integrations-smoke',
			'--frontend=react',
			'--tenancy=none',
			'--oauth-github',
			'--oidc',
			'--billing',
			'--webhooks',
			'--yes',
		]);

		const app = join(root, 'integrations-smoke');

		const features = generateProject({
			projectName: 'integrations-smoke',
			targetDir: app,
			layers: layersFromFlags(flags),
			templateRoot: resolveTemplateRoot(),
		});

		// Write .env as create-strata does: MFA is on by default and reads the private keyring.
		createProjectEnvironment(app, 'integrations-smoke', features);
		const keyring = (await readFile(join(app, '.env'), 'utf8')).match(
			/^KMS_ENCRYPTION_KEYRING=(.+)$/m,
		)?.[1];

		assert(keyring, 'create-strata must write a private KMS_ENCRYPTION_KEYRING');

		const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8')) as {
			dependencies: Record<string, string>;
		};

		useStrataPackage(pkg, await candidatePackage('sources', root), 'sources');
		await writeFile(join(app, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);

		await runChild(['bun', 'install'], app, children);

		// Serve through the restricted login after the migration owner prepares the schema.
		database = await createIsolatedPostgres('integrations_smoke');
		Object.assign(process.env, isolatedRuntimeEnvironment(database.url));
		process.env.APP_ENV = 'local';
		process.env.FRONTEND_MODE = 'react';
		process.env.TENANCY_DRIVER = 'none';
		process.env.SESSION_SECRET = 'dev-session-secret-change-me-please-32ch';
		process.env.MAIL_DRIVER = 'log';
		process.env.CACHE_DRIVER = 'array';
		process.env.QUEUE_DRIVER = 'sync';
		process.env.KMS_ENCRYPTION_KEYRING = keyring;
		let discoveryPort = 0;

		discovery = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch(request) {
				const url = new URL(request.url);

				if (url.pathname === '/.well-known/openid-configuration') {
					const origin = `http://127.0.0.1:${discoveryPort}`;

					return Response.json({
						issuer: origin,
						authorization_endpoint: `${origin}/authorize`,
						token_endpoint: `${origin}/token`,
						jwks_uri: `${origin}/jwks`,
					});
				}

				return new Response('not found', { status: 404 });
			},
		});

		if (typeof discovery.port !== 'number') {
			throw new Error('OIDC discovery server did not bind a port.');
		}

		discoveryPort = discovery.port;
		const oidcIssuer = `http://127.0.0.1:${discoveryPort}`;

		// Select the advertised callback origin before the application snapshots configuration.
		reservation = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: () => new Response('reserved', { status: 503 }),
		});
		const listenPort = reservation.port;

		assert(typeof listenPort === 'number', 'Callback origin reservation did not bind a port');
		const publicOrigin = reservation.url.origin;

		await reservation.stop(true);
		reservation = undefined;
		process.env.APP_URL = publicOrigin;
		process.env.OIDC_REDIRECT_URI = `${publicOrigin}/auth/oidc/callback`;
		process.env.GITHUB_REDIRECT_URI = `${publicOrigin}/auth/github/callback`;
		process.env.GITHUB_CLIENT_ID = 'test-client-id';
		process.env.GITHUB_CLIENT_SECRET = 'test-client-secret';
		process.env.OIDC_ISSUER = oidcIssuer;
		process.env.OIDC_CLIENT_ID = 'oidc-client';
		process.env.OIDC_CLIENT_SECRET = 'oidc-secret';
		delete process.env.OIDC_ALLOW_PRIVATE;
		const stripeWebhookSecret = 'whsec_integration_smoke';

		process.env.STRIPE_WEBHOOK_SECRET = stripeWebhookSecret;

		const { boot: bootGenerated } = await loadGeneratedApp(app);

		const bootstrapped = await bootGenerated({
			mode: 'http',
			migrate: true,
			server: { port: listenPort, native: { hostname: '127.0.0.1' } },
			onConstructed(owner: ApplicationOwner) {
				application = owner;

				return undefined;
			},
		});

		assert(application === bootstrapped.application, 'Bootstrap must preserve the captured owner');
		const server = bootstrapped.server;

		assert(server, 'HTTP bootstrap did not return its acquired server');
		const origin = server.url.origin;

		assert(origin === publicOrigin, 'HTTP listener must match the preconfigured callback origin');

		const login = await fetch(`${origin}/login`);

		assert(login.status === 200, `login status ${login.status}`);
		const loginHtml = await login.text();

		assert(loginHtml.includes('/auth/github'), 'login missing GitHub link');
		assert(loginHtml.includes('/auth/oidc'), 'login missing OIDC link');

		const github = await fetch(`${origin}/auth/github`, { redirect: 'manual' });

		assert(github.status === 302, `github redirect status ${github.status}`);
		assert(
			(github.headers.get('location') ?? '').includes('github.com/login/oauth/authorize'),
			'github location missing authorize URL',
		);
		const githubLocation = new URL(github.headers.get('location') ?? '');

		const githubState = githubLocation.searchParams.get('state');

		assert(githubState, 'GitHub redirect missing state');
		assert(
			githubLocation.searchParams.get('code_challenge_method') === 'S256' &&
				/^[A-Za-z0-9_-]{43}$/.test(githubLocation.searchParams.get('code_challenge') ?? ''),
			'GitHub redirect must carry an S256 PKCE challenge',
		);
		assert(
			github.headers.getSetCookie().some((cookie) => cookie.startsWith('oauth_pkce=v1.')),
			'GitHub redirect missing encrypted PKCE cookie',
		);
		const unboundGithub = await fetch(
			`${origin}/auth/github/callback?${new URLSearchParams({ code: 'attacker-code', state: githubState })}`,
			{ redirect: 'manual' },
		);

		assert(unboundGithub.status === 403, "GitHub callback accepted another browser's state");
		await unboundGithub.text();

		const oidc = await fetch(`${origin}/auth/oidc`, { redirect: 'manual' });

		assert(oidc.status === 302, `oidc redirect status ${oidc.status}`);
		const oidcLocation = oidc.headers.get('location') ?? '';

		assert(oidcLocation.includes(`${oidcIssuer}/authorize`), 'oidc location missing authorize URL');
		assert(oidcLocation.includes('code_challenge='), 'oidc location missing PKCE challenge');
		assert(
			new URL(oidcLocation).searchParams.get('redirect_uri') ===
				`${publicOrigin}/auth/oidc/callback`,
			'oidc redirect URI must use the preconfigured trusted public origin',
		);
		const pkceCookie = oidc.headers
			.getSetCookie()
			.find((cookie) => cookie.startsWith('oidc_pkce='));

		assert(pkceCookie, 'oidc response missing oidc_pkce cookie');
		assert(pkceCookie.startsWith('oidc_pkce=v1.'), 'OIDC PKCE cookie must be encrypted');
		const state = new URL(oidcLocation).searchParams.get('state');

		assert(state, 'oidc location missing state');
		const callback = await fetch(
			`${origin}/auth/oidc/callback?${new URLSearchParams({ code: 'smoke-code', state })}`,
			{ headers: { cookie: pkceCookie.split(';')[0] ?? '' } },
		);

		assert(
			callback.status === 400,
			`oidc callback status ${callback.status} (expected 400 after PKCE, not 403)`,
		);
		const callbackJson = (await callback.json()) as { error?: string };

		assert(
			callbackJson.error === 'Invalid OIDC response.',
			`oidc callback error ${callbackJson.error ?? ''}`,
		);

		const subscriptionEvent = (id: string, subscription: string) =>
			JSON.stringify({
				id,
				type: 'customer.subscription.updated',
				created: Math.floor(Date.now() / 1000),
				data: { object: { id: subscription, customer: 'cus_smoke', status: 'active' } },
			});

		// The webhook applies events of linked customers alone.
		const owners = new SQL({ url: database.url, max: 1 });

		try {
			await owners`INSERT INTO users (name, email, email_lookup, password)
				VALUES ('Smoke', 'smoke@example.test', 'smoke@example.test', 'unused')`;
			await owners`INSERT INTO stripe_customer (stripe_customer_id, user_id)
				SELECT 'cus_smoke', id FROM users WHERE email_lookup = 'smoke@example.test'`;
		} finally {
			await owners.close();
		}

		const rawBody = subscriptionEvent('evt_smoke', 'sub_smoke');

		const stripe = await fetch(`${origin}/billing/webhooks/stripe`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'stripe-signature': stripeSignature(rawBody, stripeWebhookSecret),
			},
			body: rawBody,
		});

		assert(stripe.status === 200, `stripe webhook status ${stripe.status}`);
		for (const accept of [undefined, 'text/html']) {
			const rejected = await fetch(`${origin}/billing/webhooks/stripe`, {
				method: 'POST',
				redirect: 'manual',
				headers: {
					'content-type': 'application/json',
					'stripe-signature': 'invalid',
					...(accept ? { accept } : {}),
				},
				body: rawBody,
			});

			assert(rejected.status === 401, `invalid stripe signature status ${rejected.status}`);
			assert(
				rejected.headers.get('content-type')?.includes('application/json'),
				'stripe errors must stay JSON',
			);
			assert(
				((await rejected.json()) as { error?: string }).error ===
					'Invalid Stripe signature header.',
				'stripe signature error contract changed',
			);
		}

		const stripeJson = (await stripe.json()) as { received?: boolean; duplicate?: boolean };

		assert(stripeJson.received === true, 'stripe webhook body missing received:true');
		assert(stripeJson.duplicate === false, 'first stripe delivery must be applied');

		const postStripe = (body: string, signature: string) =>
			fetch(`${origin}/billing/webhooks/stripe`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'stripe-signature': signature },
				body,
			});

		// A replay inside the tolerance (fresh signature, same event id) is acknowledged only.
		const replay = await postStripe(rawBody, stripeSignature(rawBody, stripeWebhookSecret));

		assert(replay.status === 200, `stripe replay status ${replay.status}`);
		assert(
			((await replay.json()) as { duplicate?: boolean }).duplicate === true,
			'stripe replay must be reported as a duplicate',
		);

		// A failed apply rolls its record back, so the retry applies the event.
		const failing = subscriptionEvent('evt_retry', 'sub_retry');

		// Reject the subscription write after the receipt insert, using the unmodified handler.
		const admin = new SQL({ url: database.url, max: 1 });

		try {
			const [initial] =
				await admin`SELECT status FROM subscription WHERE stripe_subscription_id = 'sub_smoke'`;

			assert(initial?.status === 'active', 'first delivery must persist the active subscription');
			await admin`CREATE FUNCTION smoke_fail_apply() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN
					RAISE EXCEPTION 'smoke apply failure';
				END
			$$`;
			await admin`CREATE TRIGGER smoke_reject_retry AFTER INSERT ON subscription
				FOR EACH ROW WHEN (NEW.stripe_subscription_id = 'sub_retry')
				EXECUTE FUNCTION smoke_fail_apply()`;
			const failedFirst = await postStripe(failing, stripeSignature(failing, stripeWebhookSecret));

			assert(failedFirst.status === 500, `failing apply status ${failedFirst.status}`);
			await failedFirst.body?.cancel();
			const receipts = await admin`SELECT id FROM stripe_webhook_event WHERE id = 'evt_retry'`;

			assert(receipts.length === 0, 'failed apply must roll back its receipt');
			const subscriptions =
				await admin`SELECT status FROM subscription WHERE stripe_subscription_id = 'sub_retry'`;

			assert(subscriptions.length === 0, 'failed apply must roll back its subscription');
			await admin`DROP TRIGGER smoke_reject_retry ON subscription`;
			await admin`DROP FUNCTION smoke_fail_apply()`;
			for (const expected of [false, true]) {
				const retried = await postStripe(failing, stripeSignature(failing, stripeWebhookSecret));

				assert(retried.status === 200, `stripe retry status ${retried.status}`);
				assert(
					((await retried.json()) as { duplicate?: boolean }).duplicate === expected,
					`stripe retry duplicate flag must be ${expected}`,
				);
			}

			const recorded = await admin`SELECT id FROM stripe_webhook_event WHERE id = 'evt_retry'`;

			assert(recorded.length === 1, 'retry and replay must persist exactly one receipt');
			const applied =
				await admin`SELECT status FROM subscription WHERE stripe_subscription_id = 'sub_retry'`;

			assert(
				applied.length === 1 && applied[0]?.status === 'active',
				'retry must persist one active subscription',
			);
		} finally {
			await admin.close();
		}

		for (const body of ['null', '[]', '"evt"', '{"type":"no.id"}', '{"id":"evt_x","type":7}']) {
			const rejected = await postStripe(body, stripeSignature(body, stripeWebhookSecret));

			assert(rejected.status === 400, `signed ${body} status ${rejected.status}`);
			assert(
				((await rejected.json()) as { error?: string }).error === 'Invalid Stripe event.',
				`signed ${body} error contract`,
			);
		}

		const now = Math.floor(Date.now() / 1000);

		for (const [timestamp, error] of [
			[String(now + 3600), 'Stripe signature timestamp is in the future.'],
			[`${now}abc`, 'Invalid Stripe signature timestamp.'],
		] as const) {
			const rejected = await postStripe(
				rawBody,
				stripeSignature(rawBody, stripeWebhookSecret, timestamp),
			);

			assert(rejected.status === 401, `stripe t=${timestamp} status ${rejected.status}`);
			assert(
				((await rejected.json()) as { error?: string }).error === error,
				`stripe t=${timestamp} error contract`,
			);
		}
	} catch (error) {
		failed = true;
		primary = error;
	} finally {
		// Independent owners are joined even when startup or another cleanup failed.
		if (application) {
			try {
				const result = await application.stop({ reason: 'SMOKE_COMPLETE' });

				if (!result.successful) {
					terminationConfirmed = false;
					cleanupErrors.push(
						new AggregateError(
							result.snapshot.errors.map((diagnostic) => diagnostic.error),
							`Smoke application cleanup incomplete; retained: ${result.snapshot.retainedResources.join(', ')}`,
						),
					);
				}
			} catch (error) {
				terminationConfirmed = false;
				cleanupErrors.push(error);
			}
		}

		if (reservation) {
			try {
				await reservation.stop(true);
			} catch (error) {
				terminationConfirmed = false;
				cleanupErrors.push(error);
			}
		}

		if (discovery) {
			try {
				await discovery.stop(true);
			} catch (error) {
				terminationConfirmed = false;
				cleanupErrors.push(error);
			}
		}

		for (const child of children) {
			try {
				child.kill('SIGTERM');
				await child.exited;
				children.delete(child);
			} catch (error) {
				terminationConfirmed = false;
				cleanupErrors.push(error);
			}
		}

		if (terminationConfirmed) {
			try {
				await database?.drop();
			} catch (error) {
				cleanupErrors.push(error);
			}

			try {
				await rm(root, { recursive: true, force: true });
			} catch (error) {
				cleanupErrors.push(error);
			}
		} else {
			console.error(
				`Smoke resources could not be confirmed terminated; fixture retained at ${root}`,
			);
		}
	}

	if (cleanupErrors.length) {
		throw new AggregateError(
			[...(failed ? [primary] : []), ...cleanupErrors],
			'Smoke execution and cleanup failed.',
		);
	}

	if (failed) {
		throw primary;
	}

	console.log(
		'Integration extras smoke passed (GitHub redirect, OIDC PKCE callback, Stripe webhook).',
	);
}

await main();
