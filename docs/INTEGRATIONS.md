# Integrations

Strata ships hooks for SCIM, billing webhooks, SIEM export, and SSO. Core routes and jobs exist. Provider SDKs and IdP-specific behavior are yours to finish in small adapters in **your app**. Keep vendor SDKs out of `src/core/` when you can.

Password-authenticated starters include email verification and MFA enrollment. Ordinary users can choose whether to enroll. Administrator access requires both verified email and MFA. See [authentication](AUTH.md) for the account workflows.

Choose optional integrations with `--scim`, `--oauth-github`, `--oidc`, `--saml`, `--billing` or `--webhooks`. The generated `.env.example` lists settings for the selected integrations. Browser SSO requires React with cookie authentication. Sign-in providers and SCIM are served when `src/config/auth.ts` selects them (`github`, `oidc`, `saml`, `scim`).

Production checklist: [PRODUCTION.md](./PRODUCTION.md)

Validate env: `APP_ENV=production bun strata secrets:check`

## SCIM 2.0

Generate with `--scim` or run `bun strata install scim`. With `scim: true`, the framework serves its SCIM service at `/scim/v2`. Configure Entra or Okta with that base URL and a workspace bearer token. Set `SCIM_TENANT_TOKENS` to comma-separated `tenantId:secret` pairs. `SCIM_BEARER_TOKEN` is the token of workspace 1, so `SCIM_TENANT_TOKENS` then names only other workspaces. Each production token must have at least 32 characters. Restart after rotating credentials.

The Users resource supports create, get, list, replace, patch and delete. `/ServiceProviderConfig`, `/Schemas` and `/ResourceTypes` advertise the Users contract. Groups, Bulk and Me receive SCIM 404 responses. Disable group push in the provisioning client. The service accepts JSON and `application/scim+json` with the applicable SCIM `schemas` array.

- `userName` and the selected email can differ. The service stores case-insensitive directory usernames, case-sensitive `externalId`, structured `name`, `displayName`, and account status. It selects the primary email, then a `work` entry or the first entry. The selected email must be valid. A username that is a valid email supplies a fallback when a request creates a user without an explicit email. Additional email entries are accepted and the selected address is returned. Configuration and profile attributes such as department or title are accepted without persistence.
- PATCH accepts case-insensitive `add`, `replace` and `remove`, pathless profile objects, dotted name attributes and paths such as `emails[type eq "work"].value`. Immutable IDs reject changes. The service validates the full operation before changing the account.
- `active` accepts the JSON booleans and the case-insensitive strings `true` and `false` used by Entra. Suspension and reactivation advance the account epoch and invalidate sessions and API tokens across its workspaces. Replacing the login email clears verification and invalidates credentials. Repeating an unchanged status is idempotent. `DELETE` suspends the account and hides the SCIM resource while reserving its identity. Use suspension for users who may return.
- `GET /Users` supports exact `eq` filters on `userName`, `emails.value`, `externalId` and `id`, with JSON string values. Pages use one-based `startIndex` and a `count` capped at 200. User resources return opaque IDs and entity tags. `If-None-Match` is supported for reads and `If-Match` for mutations.

A workspace token sees and mutates accounts created through that workspace's SCIM directory. Strata keeps one global login address per account, including accounts created through other workspaces or outside SCIM. An unavailable address returns a generic `409 uniqueness`. A provisioning administrator can infer that an address is unavailable for a new account. The response exposes no matching account, workspace or profile. SCIM `externalId` and `userName` uniqueness are scoped to the workspace directory. A `userName` supplied separately from the account email is directory metadata and can contain identifying information. Apply the appropriate retention and access controls to it.

SCIM lifecycle events carry fixed labels, including `auth.account-suspension`, `auth.account-reactivation` and `auth.account-deletion`. Successful events follow the commit. Unavailable data-store operations return a SCIM error and emit `auth.provisioning` with outcome `unavailable`.

## Billing

```ts
// src/bootstrap/createApp.ts
defineApp({
	// ...
	billing: {
		async onEvent(event, { database }) {
			// Map event.data.object to your plans; the update commits with the subscription.
		},
	},
});
```

`bun strata install billing` adds `billing: true` and the migration file, `billing: false` turns the routes off, and `--billing` does both in a new app. Set `STRIPE_WEBHOOK_SECRET` and configure Stripe to send subscription creation, update and deletion events to `POST /billing/webhooks/stripe`. The endpoint verifies the signature on the exact request body. It returns 400 for malformed signed subscription events and acknowledges other valid event types without applying them. Invalid signatures return 401. Stripe's request timestamp is checked in both directions against a five-minute tolerance.

In an RLS app, link each Stripe customer to its workspace during your trusted billing provisioning workflow. Insert the verified `cus_…` id and workspace id into `stripe_customer_workspace` from your operations connection. The inbound route uses its `verifiedTenant` declaration to look up that one customer after verification. An unlinked customer returns 409 and can be retried after provisioning. The verified customer selects the database scope independently of the request hostname. Regular application routes still select a workspace through ordinary authentication and tenancy rules. Pair `verifiedTenant` with `csrf: "exempt"`, and have the resolver authenticate the external request before returning a workspace id.

The framework records the event id and applies the subscription update in the same transaction. An already committed event returns `duplicate: true`. If the update throws, both writes roll back so a retry can apply them. Each subscription tracks its latest Stripe event timestamp. Older updates cannot overwrite it and a canceled Stripe subscription cannot be reactivated by a delayed update. `GET /api/v1/billing/subscription` requires authentication and returns the selected workspace's subscription; an API token needs the `billing:read` ability, which members and administrators can grant. `plan` stays `free` until your `onEvent` maps Stripe prices to application entitlements. It runs once for each new event of any subscription type, after the subscription is stored, in the same transaction and workspace; an error rolls all of it back so Stripe retries.

## Outbound webhooks

`webhooks: true` in `defineApp` enables outbound delivery; `bun strata install webhooks` adds it with the migration file, and `--webhooks` does both in a new app. It manages workspace-owned subscriptions and delivery history under RLS. A verified workspace owner or administrator with MFA and the `workspace:manage` ability can manage that workspace's subscriptions. In a single-workspace app, the routes require administrator access. An API token also needs `webhooks:read` to list subscriptions and deliveries, or `webhooks:write` to create, remove and test them; in an RLS app it needs `workspace:manage` too.

| Method   | Path                              | Purpose                                                                                                                                 |
| -------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/api/v1/webhooks`                | Create a subscription with `{ "url": "https://receiver.example", "events": "order.created" }`. Use `*` to receive all published events. |
| `GET`    | `/api/v1/webhooks`                | List active subscriptions in pages of 100. Pass `?after=<last id>` to continue.                                                         |
| `DELETE` | `/api/v1/webhooks/:id`            | Remove a subscription and erase its signing secret. An in-flight attempt can finish.                                                    |
| `POST`   | `/api/v1/webhooks/:id/test`       | Queue a `webhook.test` delivery for that subscription.                                                                                  |
| `GET`    | `/api/v1/webhooks/:id/deliveries` | Read up to 100 recent attempt outcomes for your subscription, including after removal.                                                  |

Subscription creation returns `signingSecret` once. Pass it to the receiver and keep it in a secret manager. The database uses the configured `KMS_ENCRYPTION_KEYRING`. Keep the prior keys available until subscriptions using them have been recreated. The delivery log stores the exact signed body as text. The diagnostics response includes status and outcome while leaving the body and secret in database storage.

Publish a public payload from an owned business transaction to guarantee that the delivery intent survives a restart. The framework registers the `webhook.publish` listener. Pass `services.outbox` from the route factory to the controller, or use `app.outbox` in commands. Write the event in the business transaction:

```ts
await outbox.publish(transaction, 'webhook.publish', {
	event: 'order.created',
	data: { id: order.id },
});
```

The outbox derives the workspace identity from the transaction. Start `bun run outbox:work` for durable events and `bun run queue:work` for the Redis queue. For effects already past their commit boundary, resolve `APPLICATION_WEBHOOKS` in a route or listener and call `webhooks.dispatch(database, queue, event, data)`. The test route uses this method. Keep business-specific event selection and serialization in your application and send only receiver-safe data.

A durable event yields a stable delivery id per matching subscription. Queue retries and operator replay use the original delivery id and verified workspace. The receiver can deduplicate attempts with that id. Inspect permanent failures with `bun strata queue:failed` and retry through `bun strata queue:retry`. Delivery is at least once, so a receiver can see the same id again after a crash or when overlapping attempts complete.

The `WEBHOOK_SIGNATURE_HEADER` header defaults to `x-<APP_KEY_PREFIX>-signature` and contains `t=<unix seconds>,id=<delivery id>,v1=<signature>`. The signature is a hex HMAC-SHA256 of `<t>.<id>.<raw body>`. Receivers can call `verifyWebhookSignature(rawBody, header, secret)` from `@getstrata/core/security/webhookSignature` and deduplicate successful deliveries by id. The sender uses `APP_USER_AGENT` or the application key prefix in its user agent. Delivery checks destination addresses at attempt time and follows no redirects. Local receivers require `WEBHOOK_ALLOW_PRIVATE=true` in a non-production environment. Production destinations use HTTPS on public addresses.

## SIEM / audit export (`FEATURE_SIEM_EXPORT=true`)

1. Set `SIEM_EXPORT_URL` to an HTTP ingest endpoint that passes SSRF checks (no private IPs in production).
2. Optional `SIEM_EXPORT_TOKEN`.
3. The schedule task `audit-export` pushes pending rows.

## GitHub OAuth / OIDC / SAML

`--oauth-github` (cookie HTML only) selects `GET /auth/github` and `GET /auth/github/callback`, a login link, and JIT user creation with the same MFA gate as SAML ACS. Set `github: true` in `src/config/auth.ts`, then `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, and `GITHUB_REDIRECT_URI`. Production also wants `OAUTH_STATE_SECRET`. GitHub sign-in uses PKCE (RFC 7636, `S256`). The start route signs fresh state with `createOAuthState()`, calls `GitHubOAuthProvider.createAuthorization()` and stores the state and code verifier with `sealOAuthPkceCookie()` in the AES-256-GCM encrypted, HttpOnly, SameSite=Lax `oauth_pkce` cookie (`__Host-oauth_pkce` and Secure in production; ten minutes). The callback checks the signed state, reads the verifier with `readOAuthPkceCookie()` (which also binds the state to the browser), passes it to `exchangeCode(code, redirectUri, { codeVerifier })` and clears the cookie on success or rejection. `exchangeCode()` refuses to run without the verifier. GitHub OAuth uses `safeFetch`, always reads `/user/emails`, and throws unless a verified address exists (no `{login}@users.noreply.github.com`, and an unverified `profile.email` is ignored). Callback failures are JSON (`Invalid GitHub OAuth state.` / `Invalid GitHub OAuth response.`), without rendering the login page.

### OIDC

Set `oidc: true` in `src/config/auth.ts`, then `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, and `OIDC_REDIRECT_URI` ending in `/auth/oidc/callback`. Use the tenant-specific issuer for Entra. For Okta confidential clients that require `client_secret_basic`, set `OIDC_TOKEN_AUTH_METHOD=client_secret_basic`. The default is `client_secret_post`.

OIDC uses the authorization-code flow with PKCE, a nonce and an encrypted, ten-minute browser-state cookie. The provider verifies the exact discovery and token issuer, client audience, nonce, timestamps, authorized party and any access-token hash. `OIDC_ID_TOKEN_ALGORITHM` pins JWKS validation to one of `RS256` (default), `PS256` or `ES256`. Discovery and JWKS are cached per OIDC connection. Development supports loopback IdPs, and other private development issuers require `OIDC_ALLOW_PRIVATE=true`. Production blocks private IdP addresses and requires HTTPS.

The `email` and `email_verified` claims are the defaults. Use `OIDC_EMAIL_CLAIM` and `OIDC_EMAIL_VERIFIED_CLAIM` for different claim names. Entra can omit `email_verified`. Set `OIDC_TRUST_PROVIDER_EMAIL=true` only when your tenant guarantees that the configured address claim belongs to the authenticated user. This permits an absent verification claim. An explicit false or unsupported value is still refused.

### SAML

Set `saml: true` in `src/config/auth.ts`, then `SAML_IDP_SSO_URL`, `SAML_IDP_CERT`, `SAML_SP_ENTITY_ID`, `SAML_ACS_URL` and `SAML_IDP_ISSUER`. Retrieve SP metadata from `/auth/saml/metadata` on the configured host and set the ACS to `/auth/saml/acs`. Both assertion and response signatures are required by default. Set `SAML_WANT_RESPONSE_SIGNED=false` for an IdP configured to sign assertions only. For response-only signing, keep response signing required and set `SAML_WANT_ASSERTION_SIGNED=false`. When the IdP requires signed AuthnRequests, configure `SAML_SP_PRIVATE_KEY` and `SAML_SP_CERT` as PEM values.

Use a stable opaque NameID, or configure `SAML_SUBJECT_ATTRIBUTE` with a signed, immutable, single-valued attribute. For example, Entra can map `http://schemas.microsoft.com/identity/claims/objectidentifier`. Use `SAML_EMAIL_ATTRIBUTE` to select an email attribute explicitly. The defaults accept the ordinary `email` attribute, the LDAP mail OID, the Entra email-address claim and an email-format NameID as an address. An email-format or transient NameID requires a separate stable subject attribute.

The service starts login at `/auth/saml` and correlates the signed ACS response with the request ID stored in PostgreSQL for that ten-minute browser flow. The dedicated HttpOnly cookie uses `SameSite=None; Secure`. Use HTTPS for browser SAML login outside loopback. A browser that accepts Secure cookies on `localhost` can use a loopback HTTP ACS for development. Each browser tab has a separate flow. An atomic request receipt and a separate assertion receipt prevent reuse across workers. The starter supports SP-initiated login. Launch a tile at the application's sign-in URL to begin a correlated flow.

### Configure a provider and verify sign-in

Start with the exact settings published for your application by its identity
provider. Configure the workspace hostname in `createPublicTenancy` and
register the callback on that same host. For a dashboard tile, use a link
to `/auth/oidc` or `/auth/saml` on that host. An unsolicited SAML POST to
the ACS lacks the browser's request cookie and cannot start a session.

| Provider setup                    | Settings to check                                                                                                                                                                                                                                                    |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entra OIDC                        | Use the tenant-specific issuer and an address claim controlled by the directory. If the tenant verifies that address but omits `email_verified`, explicitly set `OIDC_TRUST_PROVIDER_EMAIL=true`.                                                                    |
| Okta OIDC                         | Use the exact authorization server issuer. For a confidential client registered with HTTP Basic client authentication, set `OIDC_TOKEN_AUTH_METHOD=client_secret_basic`.                                                                                             |
| Entra SAML with signed assertions | Keep `SAML_WANT_ASSERTION_SIGNED=true` and set `SAML_WANT_RESPONSE_SIGNED=false`. Map the immutable object ID to `SAML_SUBJECT_ATTRIBUTE=http://schemas.microsoft.com/identity/claims/objectidentifier`. The standard Entra email claim is recognized automatically. |
| SAML with signed responses only   | Keep `SAML_WANT_RESPONSE_SIGNED=true` and set `SAML_WANT_ASSERTION_SIGNED=false`. Confirm that the provider signs the entire response.                                                                                                                               |

On the workspace host, open `/login` and check the provider link before
requiring SSO. A required workspace with no matching connection on that
host returns HTTP 403 with guidance to use its sign-in URL. Check the
hostname, port, trusted proxy settings and workspace mapping. For SAML,
compare `/auth/saml/metadata` with the provider's registered ACS and entity ID.

Browser failures return to sign-in. Look up the corresponding `auth.login`
event by request ID. Use the fixed `reason` field to choose the next check.

| Reason                                        | Next check                                                                                                  |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `browser-state` or `request-correlation`      | Start a new sign-in on the correct host. Confirm that the browser returns the state cookie to the callback. |
| `provider-profile`                            | Check email ownership, attribute names and the immutable subject mapping.                                   |
| `provider-signature`                          | Check configured signing keys, algorithm and which SAML elements the provider signs.                        |
| `provider-claims`                             | Check issuer, audience, destination, timestamps and client settings.                                        |
| `provider-cancelled`                          | The provider declined or cancelled the flow. Start again if needed.                                         |
| `provider-unavailable` or `provider-response` | Check provider availability, discovery and the registered token endpoint authentication method.             |

Keep tokens, authorization codes, assertions and provider error bodies out of logs.

### Enterprise account ownership and workspace configuration

Set `ENTERPRISE_SSO_WORKSPACES` to a JSON object keyed by workspace ID. Each workspace can have an OIDC connection, a SAML connection, or both. Provider objects use the same setting names shown above, with string values. Each provider needs its own complete configuration. An OIDC workspace entry must include `OIDC_REDIRECT_URI` explicitly. The top-level `OIDC_*`, `SAML_*` and `ENTERPRISE_SSO_*` settings always configure workspace 1; the JSON object configures any other workspace. A workspace configured in both places is refused at boot.

```json
{
	"7": {
		"required": true,
		"sessionMaxAgeSeconds": 28800,
		"oidc": {
			"OIDC_ISSUER": "https://identity.example.test/tenants/engineering",
			"OIDC_CLIENT_ID": "engineering-portal",
			"OIDC_CLIENT_SECRET": "<secret from your secret manager>",
			"OIDC_REDIRECT_URI": "https://engineering.example.test/auth/oidc/callback",
			"OIDC_RP_INITIATED_LOGOUT": "true"
		}
	},
	"12": {
		"saml": {
			"SAML_IDP_SSO_URL": "https://sso.example.test/finance/login",
			"SAML_IDP_CERT": "<IdP signing certificate PEM>",
			"SAML_SP_ENTITY_ID": "https://finance.example.test/auth/saml/metadata",
			"SAML_ACS_URL": "https://finance.example.test/auth/saml/acs",
			"SAML_IDP_ISSUER": "https://sso.example.test/finance"
		}
	}
}
```

Keep the JSON in deployment secrets. Select `oidc` and `saml` in `src/config/auth.ts`. For workspace tenancy, map each callback hostname to its workspace in the generated `createPublicTenancy` configuration. Different workspaces need distinct hostnames. Login links appear only when the selected workspace and request authority match the configured callback. Browser state also binds the workspace, callback and provider identity scope, so a response cannot complete a flow started under another connection. Browser failures return to sign-in. Server-side `auth.login` events classify state, protocol and profile failures with fixed reason labels.

Set `required` to `true` after making the workspace's SSO connection available. The workspace then accepts sessions established with one of its configured enterprise providers, including the usual MFA challenge. Password, passkey, GitHub, Basic and bearer sign-in cannot grant access to that workspace. Existing local sessions lose access under this policy. Local registration and password recovery are disabled on that workspace. Optional workspaces retain their usual local authentication options. SCIM provisioning continues to use its separate workspace bearer credentials.

OIDC binds the issuer and client ID to the verified `sub`. SAML binds the IdP issuer, SP entity ID and subject-attribute selection to the verified subject. Both store a durable mapping to the account in `auth_external_identities`, scoped to the configured workspace. Email is profile data used for initial provisioning. Existing bindings keep their account when the IdP address changes. When registration is enabled an unbound identity can create an account with an available email. In an RLS app the new account receives an invitation for the configured workspace and follows the ordinary membership admission flow. Local password recovery and existing MFA use the same account data.

To link an existing account, including one created through SCIM, a trusted operator must verify ownership of both the application account and the immutable provider subject. Use `enterpriseIdentityBinding` from `@getstrata/bootstrap/auth/accounts` to compute the `binding_key` and `provider_key`. Pass the workspace ID, `oidc` or `saml`, the provider scope and the exact subject. The OIDC scope is `JSON.stringify([issuer, clientId, namespace])` and the SAML scope is `JSON.stringify([idpIssuer, spEntityId, subjectAttribute, namespace])`. Use empty strings for optional values. Insert those keys with the `workspace_id` and verified `user_id` using the administrative connection. The runtime can look up or create a binding. Only administrative maintenance can reassign an existing link. Keep SCIM directory IDs separate from SSO identifiers unless the provider guarantees their relationship and the operator has checked it.

Certificate and client-secret rotations preserve the identity namespace. A different issuer, client, SP entity ID or subject mapping creates a new namespace. If replacing an identity authority under the same identifiers, set a fresh `OIDC_IDENTITY_NAMESPACE` or `SAML_IDENTITY_NAMESPACE` and establish new verified links before using it. To remove an identity authority, disable its connection and revoke the application credentials issued to its accounts. Workspace enterprise sessions are bound to their connection, including its workspace and callback authority. `sessionMaxAgeSeconds` sets their local absolute lifetime in seconds and defaults to the application's 14-day maximum. The application session stays valid until its local lifetime, idle limit or revocation policy ends it. The starter has no IdP-initiated logout listener or remote session polling.

For a single workspace configured without `ENTERPRISE_SSO_WORKSPACES`,
set `ENTERPRISE_SSO_SESSION_MAX_AGE_SECONDS` to a value from 1 to 1209600.
Increase `ENTERPRISE_SSO_SESSION_REVISION` to revoke local sessions and
pending sign-ins on the next deployment. These settings apply to both
providers. Leave them unset when using the JSON workspace map.

To end all current SSO sessions for one workspace in the map, increase its positive
integer `sessionRevision` in `ENTERPRISE_SSO_WORKSPACES` and deploy that
configuration to every worker. For example, change `"sessionRevision": 1`
to `"sessionRevision": 2`. This invalidates local OIDC and SAML sessions,
pending challenges and browser handshakes for that workspace. A change to
`sessionMaxAgeSeconds` also rotates this scope. Existing identity bindings
stay intact. Keep the new revision through rollbacks. Reusing an old revision
with the same lifetime can admit an unexpired cookie again. Use account
revocation to suspend a specific user. Remote IdP sign-out alone sends no
signal to this configuration.

For Entra, use a tenant-specific issuer and an immutable object identifier
for email-format SAML subjects. Only enable provider email trust after
verifying the directory controls the configured address. A false verification
claim always fails. For Okta, use the exact authorization server issuer, set
the app tile to start at the workspace's `/auth/oidc` or `/auth/saml` URL and
register that same host's callback. Test sign-in, MFA, denied claims, replay,
logout and a different workspace host with a test account before deployment.

Browser logout always revokes the application session. Enable `OIDC_RP_INITIATED_LOGOUT=true` for an OIDC provider that advertises `end_session_endpoint` and accepts `client_id` without `id_token_hint`. Register the callback origin's `/login` URL with the IdP as an allowed post-logout redirect. When the discovery endpoint is missing, invalid or unavailable, logout finishes locally. OIDC providers that require `id_token_hint` and SAML Single Logout require a provider-specific integration. The JSON logout endpoint ends the local session.

Outbound URL helpers resolve DNS, reject blocked answers, and fetch the resolved IP with the original Host and TLS server name. `allowPrivate: true` is ignored in production.

The same address policy applies to URL literals and to every DNS answer (`@getstrata/core/security/safeUrl`). Blocked IPv4: the IANA special-purpose ranges that are not globally reachable (`0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.0.0/24`, `192.0.2/24`, `192.88.99/24`, `192.168/16`, `198.18/15`, `198.51.100/24`, `203.0.113/24`), multicast `224/4`, and `240/4` including broadcast `255.255.255.255`. IPv6 must be global unicast (`2000::/3`), excluding `2001::/23` (Teredo, benchmarking and other protocol assignments), `2001:db8::/32` and `3fff::/20`; this rejects loopback, unique-local `fc00::/7`, link-local `fe80::/10`, site-local `fec0::/10`, multicast `ff00::/8`, local-use NAT64 `64:ff9b:1::/48` and discard-only `100::/64`. Transition addresses are judged by the IPv4 address they carry: IPv4-mapped `::ffff:0:0/96`, IPv4-compatible `::/96`, IPv4-translated `::ffff:0:0:0/96`, NAT64 `64:ff9b::/96` and 6to4 `2002::/16`. For example `64:ff9b::a9fe:a9fe` (169.254.169.254) is rejected and `64:ff9b::808:808` (8.8.8.8) is allowed. Hostnames are judged without a trailing root dot (`localhost.`).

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

If a Redis cache renewal detects that a different owner has taken over, the store aborts the loader and tries to read or claim again within the original wait deadline. A loader that finishes before that detection can return its value to its caller. The atomic publication check still refuses the write, so the value stays uncached and cannot replace a successor’s value. Treat loaders as repeatable reads and honor their cancellation signal.

### Atomic locks and stale reads

```ts
const result = await cache.lock('price-import', 30_000, async ({ signal, assertOwnership }) => {
	const rates = await fetchRates(signal);
	await assertOwnership();
	return saveRates(rates);
});
if (!result.acquired) return; // A peer owns the lease.

const { value, refresh } = await cache.flexible('prices', [10_000, 60_000], loadPrices);
if (refresh) trackRefresh(refresh);
return value;
```

A lock is a nonblocking, automatically renewed lease. Choose 30 to 2,147,483,647 ms,
comfortably longer than the Redis timeout and expected scheduling pauses. The array
driver coordinates only the same cache instance. The Redis driver uses an independent
`mutex:` key in the cache namespace, scoped like the entry, and checks its owner on
renewal and release. A cache flush does not drop locks. Use Redis with eviction disabled.
Uncertain ownership aborts the signal and rejects the lock operation. For external
effects still use idempotent writes or transactional fencing, since lease expiration
cannot stop code already running.

Use a dedicated cache key and consistent policy for `flexible`. The two times are
ages since publication, in milliseconds. Fresh reads return directly. A stale hit
returns the existing value and elects one caller to refresh using normal fill
coordination. A miss or expired entry waits for a loader. The elected caller also
receives a `refresh` promise for observation and shutdown. Its failure leaves the
stale entry available until expiry. An invalidate or intervening write fences the
refresh. As with ordinary fills, success of the loader alone never guarantees publication.
The execution-scoped cache joins pending work before shutdown. When using a standalone
repository, track and drain outstanding refresh promises yourself and report failures.
Use independent loaders that do not capture request or transaction state.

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

The same module exports `MailDeliveryUnavailableError`. An explicit verification resend wraps a delivery failure in this error, retaining only allowlisted transport codes in `codes` and discarding the provider message and cause. HTTP clients receive 503 if delivery was the only failure. Ordinary `MailSender.send()` calls keep the provider's error behavior.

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

## Outbound JSON client

Use `httpClient('https://api.example.com').withHeaders({accept: 'application/json'}).retry(2)`
from `@getstrata/core/http/client`. Pass a path and an optional cancellation signal to
`get` or `delete`, or a path, JSON value and optional signal to `post`, `put` or `patch`.
Each configuration produces an independent client. Read or cancel the returned Response.
Credentials stay on the configured origin. The guarded transport checks DNS for each
attempt and never follows redirects. Only GET retries 502, 503 or 504 without Retry-After,
at most three total attempts under one deadline. Writes and transport errors propagate
without replay. Use the existing outbound lifecycle context for cancellation.

## Private broadcasts

`privateBroadcast<Event>({ origin, authorize })` from `@getstrata/core/events/broadcast`
uses Bun's local WebSocket topics. Supply the exact browser origin, mount
`hub.upgrade` on a dedicated authenticated GET route, and pass `hub.websocket` to
the server's native options. Use `BroadcastSocketData` for its socket type.
The authorizer must verify membership and return a server-selected
`{ tenant, channel, revoked }` or null. Use an AbortSignal tied to logout, loss
of access and a bounded session lifetime. The request signal alone is insufficient.
Do not use a client-supplied tenant as proof of membership.

Call `hub.publish(server, { tenant, channel }, event)` after commit. This is
process-local, read-only fanout of JSON up to 64 KiB. Arrange cross-worker delivery
through a trusted external broker if needed. Do not send secrets or rely on reliable
delivery. Client messages close the connection.
