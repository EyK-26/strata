// Bounds SEC-03: a non-numeric principal falls to the guest path; in production without a public
// tenant host resolver that path throws (fail closed); with one, the Host picks the tenant.
import { resolveTenantForRequest } from '/home/user/strata/src/core/tenant/tenantMiddleware';
const tenants = new Map([[1, { id: 1, slug: 'default' }], [9, { id: 9, slug: 'victim' }]]);
const resolver = async (id: number) => tenants.get(id) ?? null;
const opts = (production: boolean) => ({ resolveTenant: resolver, userTenantId: async () => { throw new Error('never asked'); },
  auth: { user: { id: 'c0ffee00-0000-4000-8000-000000000000', role: 'member' }, credentialSource: 'bearer' as const },
  config: { enabled: true, production, allowDevHeaders: false } });
const req = new Request('http://victim.example/api/things');
for (const [label, prod, host] of [['dev, no host resolver', false, undefined], ['prod, no host resolver', true, undefined], ['prod, host resolver', true, async () => 9]] as const) {
  try { console.log(label, '->', JSON.stringify(await resolveTenantForRequest(req, opts(prod), resolver, host as any))); }
  catch (e) { console.log(label, '->', (e as Error).constructor.name, (e as Error).message); }
}
