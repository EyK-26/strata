# Integrations

Strata ships hooks for SCIM, billing webhooks, SIEM export, and SSO. Core routes and jobs exist. Provider SDKs and IdP-specific behavior are yours to finish in small adapters in **your app**. Keep vendor SDKs out of `src/core/` when you can.

Password-authenticated starters include email verification and MFA enrollment. Ordinary users can choose whether to enroll. Administrator access requires both verified email and MFA. See [authentication](AUTH.md) for the account workflows.

Choose optional integrations with `--scim`, `--oauth-github`, `--oidc`, `--saml`, `--billing` or `--webhooks`. The generated `.env.example` lists settings for the selected integrations. Browser SSO requires React with cookie authentication. Enable `FEATURE_SAML` after configuring the IdP.

There is no `registerWebhookJobs()` API. Put a job class with `static jobName` in `src/jobs/` and discover it into the application-owned job registry (generated queue providers and `queue:work` already do). `--webhooks` writes `DispatchOutboundWebhookJob` as `webhook.dispatch`.

Production checklist: [PRODUCTION.md](./PRODUCTION.md)

Validate env: `APP_ENV=production bun strata secrets:check`

## SCIM 2.0 (`FEATURE_SCIM=true`)

Generate with `--scim` or run `bunx create-strata install:scim`. The generated authentication configuration reads `FEATURE_SCIM` at boot and supplies one token resolver to the directory adapter and the HTTP kernel. Restart after rotating credentials.

Set `SCIM_TENANT_TOKENS` to a comma-separated list of `tenantId:secret` pairs. Use a distinct random secret per tenant; production refuses to boot when any of them, or `SCIM_BEARER_TOKEN`, is shorter than 32 characters. A separate `SCIM_BEARER_TOKEN` is optional and maps only to tenant 1. Rejecting ambiguous credentials at startup prevents one credential from selecting multiple tenants.

The adapter exposes `/scim/v2/Users` and `/scim/v2/ServiceProviderConfig`. It scopes user queries to the established tenant and refuses missing tenant context. With `--tenancy=rls`, PostgreSQL also enforces row isolation on users and the selected account tables. Extend the module if you need Groups.

### Minimal generated SCIM mutation contract

The generated Users adapter stores a single canonical email and display name; it is not a complete SCIM directory. Profile PATCH supports `add`/`replace` on `userName`, `emails` (one `{ value, primary?: true }` entry), `name`, `name.formatted` and `displayName`, plus a pathless object containing those fields. Name objects accept `formatted`, `givenName` and `familyName` and render a formatted name. Unsupported paths, remove/unknown operations, malformed values and empty/malformed Operations reject with HTTP 400 and a SCIM error before any write. The entire request is validated before its single profile update, so a supported operation followed by an unsupported one cannot partially apply. Mutation handlers use the selected session transaction; SQL or immediate observer failures roll back creation, update or deletion, including non-RLS apps.

The current generated schema persists account status. Boolean `active` is supported on POST/PUT/PATCH; malformed status still rejects. Both suspension and reactivation advance an authentication epoch and revoke stored credentials in the same tenant-scoped, account-locked transaction. Reactivation never revives old proofs. See the [account-state adoption and authentication protocol](AUTH.md#persisted-account-state-and-explicit-adoption), including the explicit users/session migration, coordinated upgrade of all auth writers, pending MFA binding and custom-directory obligations. Installing packages alone does not update an existing app. Live IdP deprovisioning, filtered PATCH, Groups and multi-email semantics remain separate qualification/extension boundaries. Feature flags, tenant bearer resolution, RLS and profile error contracts stay unchanged.

### Generated SCIM query, error and version contract

- **Filters.** `GET /scim/v2/Users` accepts exactly one of `userName eq "…"`,
  `emails.value eq "…"` and `id eq "…"`, with a JSON string value; addresses match case
  insensitively. Any other non-empty filter, including `externalId`, logical operators and
  other operators, returns 400 with `scimType: "invalidFilter"`, never an unfiltered list.
- **Paging.** `startIndex` and `count` must be integers; anything else returns 400 with
  `scimType: "invalidValue"`. A `startIndex` below 1 counts as 1 and a negative `count` as 0;
  `count` is capped at 200. `count=0` returns only `totalResults`, and a `startIndex` past
  the end returns an empty page. Results are ordered by `id`.
- **Errors.** Responses use the SCIM error schema. A `userName` that another account holds
  returns 409 with `scimType: "uniqueness"`, also when the conflict surfaces as a database
  unique violation on create or update. `GET`, `PUT`, `PATCH` and `DELETE` of a user that is
  not in the tenant return 404, and malformed ids, emails and bodies return 400. `userName`
  must be an email address.
- **Versions.** Every user carries `meta.location`, `meta.created`, `meta.lastModified`
  (from `users.updated_at`, which a trigger maintains) and `meta.version`, a weak entity tag
  that the `ETag` response header repeats. `PUT`, `PATCH` and `DELETE` honour `If-Match`; a
  stale tag returns 412 and changes nothing. `ServiceProviderConfig` reports `etag` as
  supported.
- **Email changes.** A new address is unproven: changing `userName` or `emails` clears
  `email_verified_at`, advances the authentication epoch and revokes sessions and API tokens,
  like suspension does.
- **Security events.** Creation logs `auth.provisioning` (success), email changes
  `auth.account-email-change`, suspension and reactivation `auth.account-suspension` and
  `auth.account-reactivation`, deletion `auth.account-deletion`, and a missing, unknown or
  tenantless bearer token `auth.provisioning` (denied), all with mechanism `scim`. Events of a
  write are logged after it commits.

Accounts are global identities: one address belongs to one account across the deployment, and
sign-in by email does not depend on the tenant. A tenant's SCIM client therefore cannot create
an address that another tenant holds. It receives the same 409 whether the address is taken in
its own tenant or another, so it never learns which tenant holds an account. It can still learn
that an address is registered somewhere in the deployment, as sign-up can.

Unrecognized SCIM credentials are throttled per client address, issued ones per tenant and
token (see [throttling](TENANCY.md)).

## Billing (`FEATURE_BILLING=true`)

Set `STRIPE_WEBHOOK_SECRET`. Signature verification lives in core (`verifyStripeWebhookSignature`). `--billing` scaffolds `POST /billing/webhooks/stripe`, `GET /api/v1/billing/subscription`, tables `subscription` / `stripe_webhook_event` (plus `tenant.stripe_customer_id` when tenancy is on), and `src/billing/applyStripeWebhook.ts`. After a valid signature the route calls `applyStripeWebhook`. The generated function returns without writing. Put plan and `tenant.plan` updates in that function, not in core. Put `tenant_id` (or equivalent) in Stripe metadata so you can map the event after verification.

`verifyStripeWebhookSignature(rawBody, header, secret, toleranceSeconds = 300, now = Date.now())` requires `t=` to be plain Unix seconds (`/^\d+$/`, at most 12 digits, once) and within the tolerance of now in either direction, so neither stale nor future-dated signatures pass. Only lowercase 64-digit hex `v1` signatures are compared, in constant time; other schemes are ignored. Failures throw `UnauthorizedError` (HTTP 401).

The generated route answers 400 for a signed body that is not JSON or not an event object with a string `id` and `type` (for example `null` or an array). It then records the event id with `INSERT INTO stripe_webhook_event … ON CONFLICT DO NOTHING` and calls `applyStripeWebhook` in the same transaction. A replayed or retried event whose id is already recorded is acknowledged with `{"received":true,"duplicate":true}` and not applied again. If `applyStripeWebhook` throws, the record rolls back with it and Stripe's retry applies the event. In RLS apps the runtime role has `INSERT` only on `stripe_webhook_event`.

Inbound Stripe POSTs start outside the shopper's tenant execution. Verify the
signature, resolve the event's tenant through a trusted application mapping, then
apply idempotency and billing writes through that tenant's owned session and
scoped policy. Platform-wide work needs an explicitly authorized bypass policy;
a missing tenant must not silently elevate access. CSRF is skipped for
`/billing/webhooks/` because the signature supplies the webhook admission proof.

The Stripe Node SDK stays in your app, not `@getstrata/core`.

Generated billing migrations also reverse their owned `tenant.stripe_customer_id` column through the Schema API when tenancy is enabled. A billing migration added as a later batch can be rolled back and reapplied without dropping unrelated tenant columns or rows. Runtime acceptance exercises two rollback/reapply cycles on Postgres, with and without tenancy/webhooks, including RLS. Ordinary protected-history migrations remain subject to their own rollback guards.

## Outbound webhooks

`--webhooks` creates `webhooks` / `webhook_deliveries`, `src/webhooks/dispatchWebhook.ts`, and `src/jobs/dispatchOutboundWebhookJob.ts` (`static jobName = "webhook.dispatch"`). Call `dispatchWebhook({ database, queue, options }, event, data)` with an explicit public payload; do not pass full account records. `APPLICATION_QUEUE` and `APPLICATION_WEBHOOKS` (from `@getstrata/bootstrap/application`) resolve in route factories, module providers and listener declarations. In a route factory, `webhookDispatchPorts(context)` resolves both once:

```ts
import type { ModuleRouteContext } from '@getstrata/bootstrap/contracts';

import { dispatchWebhook, webhookDispatchPorts } from '../webhooks/dispatchWebhook.ts';

export function orderRoutes(context: ModuleRouteContext) {
	const webhooks = webhookDispatchPorts(context);

	return {
		'/api/v1/orders': {
			POST: context.kernel.route(
				async (request, ports) => {
					const order = { id: 42 }; // your committed write
					await dispatchWebhook({ ...webhooks, database: ports.database }, 'order.created', order);
					return Response.json(order, { status: 201 });
				},
				{ auth: 'required' },
			),
		},
	};
}
```

Subscriptions match the event name or `*`. No demo model, route or automatic account listener is generated, so nothing sends deliveries until your code calls `dispatchWebhook`. Each matching subscription gets one queued `webhook.dispatch` job whose payload is `{ webhookId, event, body, deliveryId, allowPrivate, signatureHeader }`: the subscription URL and signing secret are not copied into Redis or `failed_job`. The worker reads them from `webhooks` when the attempt runs, through `context.withTenantDatabase` for a job a tenant dispatched and the job's owned `context.database` otherwise. A subscription that was removed or deactivated in the meantime receives nothing; the attempt is recorded in `webhook_deliveries` with an error and not retried. Messages queued by earlier releases (which carried `url` and `secret`) are delivered the same way: their stored URL and secret are ignored, and their delivery id is derived from the queue job id.

Each request carries one signature header (`WEBHOOK_SIGNATURE_HEADER`, default `x-<APP_KEY_PREFIX>-signature`) of the form `t=<unix seconds>,id=<delivery id>,v1=<hex HMAC-SHA256>`. The HMAC covers `` `${t}.${id}.${body}` `` with the subscription secret (`signWebhookPayload` / `webhookSignatureHeaderValue` in `@getstrata/core/security/webhookSignature`). `t` is the time of the attempt; `id` is the same on every retry of one delivery. Receivers verify with `verifyWebhookSignature(rawBody, header, secretOrSecrets, { toleranceSeconds = 300 })`, which compares in constant time, accepts several secrets during rotation, rejects timestamps outside the tolerance in either direction, and returns `{ id, timestamp }`. Store the returned id for at least the tolerance window and drop a repeat to stop replays and duplicate retries.

The job POSTs through `safeFetch`. The delivery insert uses PostgreSQL placeholders (`$1`). A trusted tenant envelope selects tenant access; platform delivery needs an explicitly authorized bypass capability.

Wire dispatch to your own commit-aware model listener using `defineModelListener(Model, "created", handler)` or an explicit outbox handler. Model repository events are commit-aware. `create()` inside an owned transaction under explicit tenant policy does not run listeners until that transaction commits. If the callback throws, queued events are dropped, so a rolled-back order cannot enqueue `webhook.dispatch`. Nested transactions keep that guarantee until the outermost commit. Listeners then run with the tenant that was active at the write. `eventBus.dispatch` for non-model events is still immediate. Model observers (`creating` / `created`) still run inside the transaction.

For effects that must survive a producer crash after commit, use the opt-in SQL outbox described in [BUILDING-APPS.md](./BUILDING-APPS.md). Publish explicitly inside the business transaction and deliver in a separate worker with idempotent listeners. Model listeners remain in-process.

Use the owned `database.transaction(...)` boundary for commit-aware model listeners. Raw driver transactions do not participate in framework listener scheduling.

Local receivers on private IPs need `WEBHOOK_ALLOW_PRIVATE=true` **and** a non-production `APP_ENV`. `allowPrivate: true` is ignored in production. Point the row `url` at an `https` host unless you also pass `allowHttp` in the job (the generated job allows HTTP only when `WEBHOOK_ALLOW_PRIVATE` is on locally).

## SIEM / audit export (`FEATURE_SIEM_EXPORT=true`)

1. Set `SIEM_EXPORT_URL` to an HTTP ingest endpoint that passes SSRF checks (no private IPs in production).
2. Optional `SIEM_EXPORT_TOKEN`.
3. The schedule task `audit-export` pushes pending rows.

## GitHub OAuth / OIDC / SAML

`--oauth-github` (cookie HTML only) generates `GET /auth/github` and `GET /auth/github/callback`, a login link, and JIT user creation with the same MFA gate as SAML ACS. Set `FEATURE_OAUTH=true`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, and `GITHUB_REDIRECT_URI`. Production also wants `OAUTH_STATE_SECRET`. GitHub sign-in uses PKCE (RFC 7636, `S256`). The start route signs fresh state with `createOAuthState()`, calls `GitHubOAuthProvider.createAuthorization()` and stores the state and code verifier with `sealOAuthPkceCookie()` in the AES-256-GCM encrypted, HttpOnly, SameSite=Lax `oauth_pkce` cookie (`__Host-oauth_pkce` and Secure in production; ten minutes). The callback checks the signed state, reads the verifier with `readOAuthPkceCookie()` (which also binds the state to the browser), passes it to `exchangeCode(code, redirectUri, { codeVerifier })` and clears the cookie on success or rejection. `GitHubOAuthProvider.getAuthorizationUrl()` throws and `exchangeCode()` refuses to run without the verifier. GitHub OAuth uses `safeFetch`, always reads `/user/emails`, and throws unless a verified address exists (no `{login}@users.noreply.github.com`, and an unverified `profile.email` is ignored). Callback failures are JSON (`Invalid GitHub OAuth state.` / `Invalid GitHub OAuth response.`), without rendering the login page.

`--oidc` (cookie HTML only) generates `GET /auth/oidc` and `GET /auth/oidc/callback`. The start route calls `createAuthorization()` and encrypts `nonce`, `codeVerifier`, bound OAuth `state` and issuance/expiry times with AES-256-GCM in the HttpOnly `oidc_pkce` cookie using `sealOidcPkceCookie()` (`__Host-oidc_pkce` in production). Each seal uses a fresh nonce and a purpose-specific key. Cookies expire after ten minutes; malformed, noncanonical, tampered or expired values reject, as do timestamps over sixty seconds in the future. The old signed readable JSON format is unsupported. The callback reads that cookie with `readOidcPkceCookie()` and passes the handshake to `exchangeCode()`. `getAuthorizationUrl()` still throws so PKCE cannot be dropped. Set `FEATURE_OAUTH=true`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, and `OIDC_REDIRECT_URI`. The application builds one `OidcProvider` at boot (`authServices.oidc`, `null` until the issuer and client credentials are set), so the discovery document and JWKS are cached across requests. Discovery must declare exactly the configured issuer. ID token `exp`, `nbf` and `iat` (required) are checked with a sixty-second clock-skew allowance (`clockToleranceSeconds` on a directly constructed provider). The login link stays hidden unless `FEATURE_OAUTH=true` and `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` are set. `GET /auth/oidc` is 404 until then. Callback failures are JSON (`Invalid OIDC state.` / `Invalid OIDC response.`), without rendering the login page. SSO lookup lowercases the email so it matches password registration.

Discovery, token, and JWKS fetches allow loopback hosts (`127.0.0.1`, `localhost`, `::1`) when `APP_ENV` is not production. Other private issuers need `OIDC_ALLOW_PRIVATE=true`. Production ignores that flag. Authorization, token, and JWKS URLs come from discovery. Inbound OIDC ID tokens are verified as RS256 via discovery JWKS (`iss` / `aud` / `azp` / `at_hash` / `exp` / `nbf` / `nonce`). App JWTs stay HS256. Multi-valued `aud` requires `azp` equal to the client id. `at_hash` is verified when present; omitted `access_token` plus `at_hash` throws. Missing or unverified email throws.

SAML is a real service provider (`SamlServiceProvider`); set `FEATURE_SAML=true` plus `SAML_IDP_SSO_URL`, `SAML_IDP_CERT`, `SAML_SP_ENTITY_ID`, `SAML_ACS_URL`, and `SAML_IDP_ISSUER`. Signed responses are required; production boot rejects `SAML_WANT_RESPONSE_SIGNED=false`. Start issues a dedicated HttpOnly `saml_state` cookie (`__Host-saml_state` in production) with `SameSite=None; Secure`. SAML and OAuth state signatures use distinct purpose keys. Issue, verify and clear must receive the same application options; in particular call `clearSamlStateCookie(options)`. ACS requires a matching signed RelayState before verifying the assertion, clears that cookie on success or rejection, and checks assertion issuer. Browser SAML login requires HTTPS even in development so the cookie can accompany the cross-site IdP POST. Replay defaults to SQL `auth_saml_assertions`; tests may use in-memory. Both drop IDs after 1 hour. The old `saml:email:name` stub is gone. SAML ACS still challenges MFA when the user is already enrolled.

Outbound URL helpers resolve DNS, reject blocked answers, and fetch the resolved IP with the original Host and TLS server name. `allowPrivate: true` is ignored in production.

The same address policy applies to URL literals and to every DNS answer (`@getstrata/core/security/safeUrl`). Blocked IPv4: the IANA special-purpose ranges that are not globally reachable (`0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.0.0/24`, `192.0.2/24`, `192.88.99/24`, `192.168/16`, `198.18/15`, `198.51.100/24`, `203.0.113/24`), multicast `224/4`, and `240/4` including broadcast `255.255.255.255`. IPv6 must be global unicast (`2000::/3`), excluding `2001::/23` (Teredo, benchmarking and other protocol assignments), `2001:db8::/32` and `3fff::/20`; this rejects loopback, unique-local `fc00::/7`, link-local `fe80::/10`, site-local `fec0::/10`, multicast `ff00::/8`, local-use NAT64 `64:ff9b:1::/48` and discard-only `100::/64`. Transition addresses are judged by the IPv4 address they carry: IPv4-mapped `::ffff:0:0/96`, IPv4-compatible `::/96`, IPv4-translated `::ffff:0:0:0/96`, NAT64 `64:ff9b::/96` and 6to4 `2002::/16`. For example `64:ff9b::a9fe:a9fe` (169.254.169.254) is rejected and `64:ff9b::808:808` (8.8.8.8) is allowed. Hostnames are judged without a trailing root dot (`localhost.`).

## System handlers without tenant ALS

Stripe webhooks, migration/seed and workers must establish an owned execution
and select its database session explicitly. Use its `ScopedPolicy` for tenant,
identifier-limited or authorized platform bypass access. The selected policy and
the database's installed RLS rules determine visible rows; no ambient helper
selects a default connection. See [tenancy](TENANCY.md).

Resolve tenant identity from trusted application data before billing writes, then
read under the same tenant in HTTP acceptance. An unscoped read cannot establish
that a tenant-scoped write failed. Migration credentials and DDL authority remain
separate from runtime row policy.

## Design rule

Keep vendor SDKs outside `src/core/`. Wrap them in your application’s `src/modules/...` adapters so the framework stays usable without Stripe or a specific IdP.

## Outbound request lifecycle

`safeFetch` honors `RequestInit.signal` and uses a single `timeoutMs` deadline (10 seconds by default) across DNS resolution, redirect hops, response headers, and response body consumption. Deadlines must be positive finite numbers. Caller cancellation preserves its reason; the helper deadline rejects with `TimeoutError`. Response bodies stream normally. Read the body or explicitly cancel it when only headers/status are needed; an unread body is cancelled when the deadline expires. EOF, body failure, cancellation, and bodyless responses release timers and caller listeners. Followed redirect bodies are cancelled before the next hop. Response status, headers, URL/redirect metadata, and cloning remain available.

## Mail provider extensions

`MailDriver` is a public provider extension, including for HTTPS providers. Import `MailDriver`, `MailMessage` and `Mailer` from `@getstrata/core/mail/mailer`. A driver implements `send(message: MailMessage): Promise<void>`; the message contains `to`, `subject`, `body`, optional `html` and optional `signal`. `new Mailer(driver)` validates the recipient/subject, forwards the original message (including the signal), and propagates driver failures. This path does not require SMTP.

Drivers own provider authentication, request serialization, acceptance/error interpretation, deadlines and cancellation. For an HTTP provider, compose the caller signal with a finite whole-send deadline, pass it to `fetch`, and consume or cancel the response body within that deadline. Preserve cancellation reasons and release timers/listeners in `finally`. Apply the same rules to an injected `SmtpTransport(config, message)`; only the default native SMTP implementation supplies them automatically.

Provider-specific headers, including an idempotency key, can be constructor/factory configuration on an application driver. Bind the key to its logical message and follow the provider's deduplication contract; do not reuse a singleton key for unrelated mail. A fixed configured HTTPS endpoint belongs to trusted deployment configuration, not a submitted URL. Keep secrets out of logs. `createMailDriver(environment)` selects only the stock log/SMTP drivers; an arbitrary `MAIL_DRIVER` value does not register a provider. To use an application-owned driver, pass a factory to `defineApp`:

```ts
const app = defineApp({
	// ...
	mail: (environment) => new HttpsMailDriver({ apiKey: environment.MAIL_API_KEY ?? '' }),
});
```

The factory runs once per boot with that boot's environment, before migrations or any connection, and a result without `send` refuses the boot. Every boot mode binds the resulting `Mailer` to `CORE_MAIL_TOKEN`, and the account services receive the same sender (`ApplicationAuthOptions.mail`), so verification, password reset and every other account mail go through the application's driver. Without `mail`, the boot builds the `MAIL_DRIVER` driver with `createMailDriver(environment)`. The production guard still reads `MAIL_DRIVER`: with an application driver, keep `MAIL_DRIVER=smtp`, or `MAIL_DRIVER=log` with `MAIL_ALLOW_LOG_IN_PRODUCTION=true`. Compositions without `defineApp` can bind a driver with `createMailBindings({ driver: 'custom', mail: driver })` from `@getstrata/bootstrap`.

`MailMessage` has no arbitrary custom-header field. Stock SMTP therefore does not promise parity with an HTTPS provider's idempotency headers. Retaining a provider-specific HTTPS driver is supported native framework usage, not a workaround that must be removed after an upgrade. It remains the driver's responsibility to honor `message.signal`; a private timeout alone does not implement caller cancellation.

Resolving `send()` means the driver's acceptance contract completed, not that a message reached an inbox. A timeout or lost response may follow a real provider effect. Strata does not automatically retry custom drivers, classify every failure as definitely unsent, or guarantee exactly-once delivery. Keep uncertain outcomes and retry policy explicit in the application. Controlled loopback HTTP and SMTP tests qualify these boundaries without contacting a live provider; provider credentials, domain eligibility, production egress and delivery still require separate application verification.

Mail bindings belong to an application; there is no process-wide `mailer()` singleton. `defineApp` and `createMailBindings` provide an application-lifetime `MailSender` through `CORE_MAIL_TOKEN`. SMTP configuration is validated and copied during binding assembly; sockets open only when sending. `createMailDriver(environment)` also rejects a missing SMTP host/sender rather than falling back to logged delivery. Configure the selected driver before assembly; updating environment variables does not reconfigure an existing driver.

## Native SMTP transport

`MAIL_DRIVER=smtp` uses Bun TCP sockets. `MAIL_SECURE=true` selects verified **implicit TLS** (normally port 465). With `MAIL_SECURE=false`, the transport requires the server to advertise STARTTLS, upgrades the socket, verifies its certificate and sends EHLO again before authentication or message delivery (normally port 587). Missing STARTTLS or failed TLS verification rejects the send; there is no plaintext fallback. Do not point implicit TLS at a STARTTLS-only endpoint. The public `SmtpConfig.tls` accepts an explicit trusted CA and server name for private relays; certificate verification remains enabled.

For a local unauthenticated Mailpit relay, set `MAIL_ALLOW_INSECURE_LOCAL=true` with `MAIL_SECURE=false` and a loopback host such as `localhost`. The exception rejects credentials, non-loopback hosts and implicit TLS; environment configuration also rejects it in production. Generated SMTP examples use this explicit local exception on port 1025. Remove the exception and configure the provider’s TLS mode and credentials for deployment.

`MAIL_TIMEOUT_MS` sets a positive integer whole-send deadline; the default is 10000ms. It covers connection, greeting, STARTTLS negotiation, authentication, command writes and final DATA acceptance. `MailMessage.signal` supports caller cancellation in the default SMTP transport and preserves the abort reason. Injected transports retain their `(config, message)` contract and own their deadline/cancellation behavior. Native attempts that settle after caller cancellation/deadline are closed when their socket becomes available; Bun does not expose a pre-open socket handle for immediate native connect cancellation.

Peer EOF/socket errors reject pending operations. Response parsing preserves replies received before a reader is waiting, validates multiline codes and bounds buffered input (16KiB, 128 lines per multiline reply, 32 queued replies). Partial writes resume on native drain events. Error messages include reply codes, not arbitrary server text or AUTH credentials. Final DATA `250` is known acceptance; a later QUIT failure does not turn that accepted send into a retry. Losing the connection before that final response can still mean the relay accepted the message: retries can duplicate real SMTP effects, so this does not promise exactly-once delivery.

See [Bun TCP/TLS](https://bun.sh/docs/runtime/networking/tcp) and [SMTP delivery/response contracts](https://www.rfc-editor.org/rfc/rfc5321). Native loopback regressions cover disconnects, silent peers, cancellation, TLS trust/hostname rejection, large partial writes and accepted-message cleanup. These tests do not qualify a live provider.

SMTP DATA uses canonical CRLF and escapes every dot-leading line before its single terminator. Plain and HTML MIME parts explicitly declare UTF-8; non-ASCII/control-containing bodies and oversized text lines use base64 with 76-character lines. Unicode/long headers use folded UTF-8 encoded words without splitting code points, and multipart boundaries are random and checked against both parts. Short ASCII text remains readable 7bit. Header fields reject control characters. Configured SMTP authentication requires both username and password; partial credentials never silently fall back to anonymous sending. The default transport enforces SMTP path/local-part length limits and requires ASCII envelope addresses and does not negotiate SMTPUTF8; Unicode display names, subjects and bodies are encoded independently of the envelope. Custom drivers/transports can support other provider/SMTP extension contracts.

These framing rules follow [SMTP transparency](https://www.rfc-editor.org/rfc/rfc5321#section-4.5.2), [MIME transfer encoding](https://www.rfc-editor.org/rfc/rfc2045) and [encoded-word headers](https://www.rfc-editor.org/rfc/rfc2047). The generated SMTP environment exposes the whole-send deadline and explicitly opts into unauthenticated loopback delivery for local development.

## Redis cache connection recovery

A Redis cache transport failure, command deadline, Redis error reply or malformed reply rejects the current operation and retires that connection. Commands already running on the retired connection finish within their own deadlines; the connection closes when the last of them settles. The same store creates a fresh connection lazily for a later caller operation, so restored Redis availability does not require replacing the application's cache singleton. No failed command is automatically replayed: a lost response can mean a mutation already ran. Applications should retry only according to the operation's semantics (durable invalidation listeners already retain failed delivery).

Retirement aborts active local fills. A command always completes on the connection it was sent on, never against a successor connection. A loader that ignores cancellation cannot publish its late value. Distributed ownership and invalidation generations continue to fence shared publication. Explicit `close()` remains permanent and forbids new connections. Each command retains its configured finite deadline; recovery is neither a process-local cache fallback nor a Redis durability/failover guarantee.

### Outbox delivery inspection and replay

In a `defineApp` application, import `OutboxOperations` from `@getstrata/bootstrap/application`. Create an application-owned `ServiceToken<OutboxOperations>` and pass it as `outbox.operationsToken`. Resolve the token from the booted application's context in command mode. The capability belongs to that boot's outbox. The default `app.outbox` and publisher token expose `publish`.

`await operations.getDelivery(database, eventId, listenerName)` returns a plain readonly `{ status, attempts, maxAttempts }` snapshot, or `null` for missing or inaccessible deliveries. Status is `pending`, `processing`, `failed` or `completed`; counters are safe integers. Lookup uses the compound delivery primary key, two bound identifiers and one bounded read. It exposes no payload, tenant identity, owner token or provider error message, and does not change attempts, scheduling or ownership. Valid retired listener names can be inspected without being in the current listener registry.

Inspection uses the supplied owned session and its tenant/RLS policy. An authorized platform operator must explicitly establish a bypass policy for cross-tenant inspection. In applications without RLS tenancy (`tenancy: 'none'`), the application remains responsible for establishing authorized access. Invalid identifiers and corrupt metadata cause inspection to reject.

Observation is advisory and can become stale immediately. A completed listener handoff is distinct from completion of any downstream queue job. Read/decision concurrency is not a lock or an exactly-once guarantee.

`await operations.replay(eventId, listenerName)` atomically requeues a failed delivery in an outbox-owned operator transaction. On PostgreSQL RLS it uses bypass, so the token grants replay authority across tenants. Authorize the operator and target before calling it.

SAML bearer admission also binds the `Recipient` in a signature-verified `SubjectConfirmationData` to the configured `SAML_ACS_URL`, with a valid `NotOnOrAfter` (at most one hour from admission including five seconds of clock skew), the bearer method and no bearer `NotBefore`. A valid confirmation for another recipient cannot validate an expired matching one. This reads node-saml's verified assertion rather than parsing unsigned response XML. See the [OASIS bearer profile requirements](https://docs.oasis-open.org/security/saml/v2.0/errata05/csprd01/saml-v2.0-errata05-csprd01.html). Signature, issuer, audience and other library timing checks remain mandatory. SQL replay insert/retention cleanup use the dialect timestamp contract and a framework transaction/savepoint, so a denied replay does not poison an enclosing Postgres request transaction. The default SQL store and one-hour retention remain; no application replay cache is required.

SAML response envelope admission independently requires a root `Response` in the SAML protocol namespace and `Destination` exactly equal to `SAML_ACS_URL`; DOCTYPE and malformed envelopes are refused. After node-saml verification the framework uses its returned XML with the declared maintained `@xmldom/xmldom` parser for this metadata check. The assertion's verified bearer Recipient remains independently required. This follows the [HTTP POST binding destination requirement](https://docs.oasis-open.org/security/saml/v2.0/saml-bindings-2.0-os.pdf). Parser admission does not authenticate unsigned metadata or replace any library signature check.

## Application notification channels

Import `NotificationChannel`, `NotificationChannels`, `Notification`, and `createNotificationDispatcher` from `@getstrata/core/notifications`. The dispatcher accepts an application-owned channel map as its third argument; the first two arguments retain the mail sender and optional database store convenience API. A handler implements `send(notifiable, notification): Promise<void>`. Custom notification subclasses return their channel names from `via()` and expose their own payload methods or fields; handlers can narrow the notification with `instanceof` to access those fields.

```ts
const sms: NotificationChannel = {
	async send(recipient, notification) {
		if (!(notification instanceof OrderShippedNotification)) {
			throw new TypeError('Expected an order shipment notification');
		}
		const number = recipient.routeNotificationFor('sms');
		if (number === null) return;
		await smsProvider.send(String(number), notification.text);
	},
};
const notifications = createNotificationDispatcher(mailSender, databaseStore, { sms });
```

Registrations are snapshotted per dispatcher, with no global registry. Explicit registrations can replace built-in channel handlers. The dispatcher validates all requested channel names before delivery; an unknown name or an unconfigured database channel rejects instead of silently discarding delivery. Handlers execute in `via()` order, and a delivery failure rejects the send and stops later channels. Earlier successful deliveries are not rolled back. Built-in mail still skips a null route or null `toMail()` result, and database delivery skips a null `toDatabase()` result. Non-markdown mail preserves `html` alongside its text body. Built-in database delivery requires a positive safe-integer numeric user ID, supplied as a number or a decimal digit string; malformed or unsafe IDs reject before the store is called. Applications using UUIDs or other identifiers can register their own database handler.

Consumers can depend on `MailSender` from `@getstrata/core/mail/mailer`, which exposes only `send(MailMessage): Promise<void>`. `Mailer`, `MailDriver`, the notification dispatcher, `sendMarkdownMail`, and `CORE_MAIL_TOKEN` share that capability, so application-owned senders need no concrete `Mailer` dependency.

### Queued notification channels

`send(recipient, notification)` remains immediate and ordered. Use `queue()` explicitly to dispatch one job per distinct channel from `via()`. A channel job delivers only its stored channel: a database-channel retry or manual failed-job replay does not send an already successful mail sibling again. With the sync application queue, these jobs run immediately before `queue()` resolves.

Bind a typed delivery factory in each producer and worker application. Only its plain payload and selected channel enter the queue; notification instances, recipients, database sessions and channel services do not. Resolve current recipients and services from the attempt's `JobContext`, rather than retaining a request's model or session.

```ts
import { createNotificationDelivery } from '@getstrata/core/notifications';

const delivery = createNotificationDelivery<{
	notificationId: string;
	userId: number;
	message: string;
}>({
	name: 'notifications.order-shipped',
	registry, // This application's JobRegistry, shared with its queue.
	retryPolicy: { maxAttempts: 3, backoffMs: 1000 },
	async resolve(data, context) {
		const recipient = await loadNotifiable(data.userId, context);
		return {
			dispatcher: notificationsFor(context, data.notificationId),
			notifiable: recipient,
			notification: new OrderShippedNotification(data.message),
		};
	},
});

await notifications.queue(user, new OrderShippedNotification(message), {
	queue: identityQueue,
	delivery,
	payload: { notificationId, userId: user.id, message },
});
```

Here `loadNotifiable` and `notificationsFor` are application-owned functions. Use the existing identity-bound queue for authenticated work: its handoff signs the channel and payload with the actor and tenant. The worker's matching verifier admits that identity before the delivery resolver runs. Tenant context is retained; database lookups and writes must still enter the tenant policy through the attempt's `database`, `policy` and `tenant` capabilities. The resolver is called anew on every attempt, and receives a frozen payload snapshot. It must not depend on a request object or a global notification registry.

The binding registers its factory in the supplied registry and rejects an occupied job name. Create the matching binding during worker assembly as well as producer assembly. Its `delivery.job` descriptor is accepted by an explicit `discoverJobs(registry, { manifest: [delivery.job] })` manifest; it is a factory descriptor, not a no-argument class for directory discovery. Separate application registries do not accept each other's private producer job merely because the job names match. Omit `retryPolicy` to inherit the owning queue's retry settings.

All selected channels and the plain payload are validated before enqueueing begins. Fan-out is sequential and **not atomic**. If the second enqueue rejects after the first succeeds, `NotificationEnqueueError.acceptedChannels` identifies the confirmed earlier acceptances and `failedChannel` identifies the rejected call; its original error is retained as a non-enumerable `cause`. A transport failure may leave even the rejected call accepted by Redis. Do not blindly retry the full fan-out: reconcile that uncertainty and use application idempotency before enqueueing a remaining subset through `delivery.enqueue(queue, channels, payload)`.

Each channel still has at-least-once delivery. A crash after sending but before acknowledgement can repeat that channel, and repeated producer calls create new jobs. Use a stable business notification ID plus channel name for provider/database deduplication where needed; per-channel jobs isolate siblings but do not make external effects exactly once.
