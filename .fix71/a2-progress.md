# fix71 group a2 progress

All nine items are implemented and committed. Remaining: focused coverage check on the changed
src/core and src/bootstrap files, final report.

| Item | Status | Notes |
|---|---|---|
| M14 SSRF special-purpose ranges | done | Table of IANA non-global IPv4 ranges; strict IPv6 parsing; embedded IPv4 (mapped, compatible, translated, NAT64 64:ff9b::/96, 6to4) checked against the IPv4 table; everything outside 2000::/3 plus 2001::/23, 2001:db8::/32, 3fff::/20 blocked. Table-driven tests for literals, URL literals and DNS answers. Red control: reverted filter fails the NAT64/6to4 cases. |
| M13 APPLICATION_WEBHOOKS at composition | done | Provider registers APPLICATION_WEBHOOKS; generated `webhookDispatchPorts()` helper and a documented route example, exercised in the webhook combination. Red control: boot error "Service starter.webhook.options is not registered". |
| M15 webhook job payload without secret | done | Payload `{webhookId, event, body, deliveryId, allowPrivate, signatureHeader}`; worker loads URL/secret in tenant scope (or queue database). 7.0 payloads accepted with a delivery id derived from the job id. Red control: failed_job keys included url/secret. |
| M16 signed timestamp + delivery id | done | Header `t=,id=,v1=` over `t.id.body`; `verifyWebhookSignature` with tolerance and constant-time compare. Breaking: `signWebhookBody` removed. |
| L15 Stripe idempotency/strictness | done | Strict numeric `t`, tolerance both directions, non-object events 400, `stripe_webhook_event` insert-before-apply in one transaction (RLS runtime gets INSERT only). Red control: replay not reported as duplicate. |
| L16 OIDC provider per app, issuer, leeway; GitHub PKCE | done | `authServices.oidc` built once at boot; discovery issuer must equal configured issuer (checked after shape validation); 60 s skew on exp/nbf/iat (iat required). GitHub uses S256 PKCE with encrypted `oauth_pkce` cookie. Red controls: discovery fetched 34 times instead of 1 with per-request providers; provider tests fail without PKCE. |
| L1 login timing parity | done | Missing account takes the same locked read (decoy id) as an existing one. Integration test traces policy scopes and model reads. Red control: trace missing the locked read. |
| L2 bare handlers GET/HEAD only | done | Bare handlers serve GET + implicit HEAD; other methods 405 with Allow; wildcard `/prefix/*` fallbacks still answer every method; assets GET-only. Red control: TRACE / returned 200 in generated react app. |
| L12 JSON 404 for API-only | done | Unknown paths: JSON in API-only apps (views disabled), JSON for JSON-preferring requests, HTML otherwise. Red control: API app answered text/html. |

Decisions (maintainer may revisit): block all of 64:ff9b:1::/48 and 2001::/23; no mounted
default webhook dispatch route; RLS runtime INSERT-only on stripe_webhook_event; duplicate
Stripe events acknowledged 200 with `duplicate: true`; OIDC leeway 60 s with iat required;
GitHub `getAuthorizationUrl()` throws; bare handlers GET/HEAD with wildcard fallback exception.
