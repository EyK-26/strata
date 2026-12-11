// Proves: resolveTenantForRequest parses principal ids with parseInt, so a UUID or "42abc"
// becomes another (numeric) user's tenant, and a UUID that starts with a letter falls to the
// guest path (default / Host / dev-header tenant) even though the request is authenticated.
import { resolveTenantForRequest } from '/home/user/strata/src/core/tenant/tenantMiddleware';

const tenants = new Map([[1, { id: 1, slug: 'default' }], [7, { id: 7, slug: 'acme' }], [9, { id: 9, slug: 'victim-tenant' }]]);
const resolver = async (id: number) => tenants.get(id) ?? null;
// Numeric account directory: user 9 and user 42 belong to tenant 9. UUID users are not numeric rows.
const userTenant: Record<number, number> = { 9: 9, 42: 9 };
const asked: number[] = [];
const options = (id: string | number, production = false) => ({
  resolveTenant: resolver,
  userTenantId: async (uid: number) => { asked.push(uid); const t = userTenant[uid]; if (!t) throw new Error(`no numeric user ${uid}`); return t; },
  auth: { user: { id, role: 'member' }, credentialSource: 'bearer' as const },
  config: { enabled: true, production, allowDevHeaders: false },
});
const req = new Request('http://app.test/api/things');
console.log('user "9f1c2d4e-...":', await resolveTenantForRequest(req, options('9f1c2d4e-0000-4000-8000-000000000000'), resolver), 'userTenantId(', asked.splice(0), ')');
console.log('user "42abc":       ', await resolveTenantForRequest(req, options('42abc'), resolver), 'userTenantId(', asked.splice(0), ')');
console.log('user "c0ffee00-...":', await resolveTenantForRequest(req, options('c0ffee00-0000-4000-8000-000000000000'), resolver), 'userTenantId(', asked.splice(0), ')  <- guest path, default tenant');
const selectHost = async (r: Request) => (new URL(r.url).hostname === 'victim.example' ? 9 : 7);
console.log('prod, "c0ffee00-..." on Host victim.example:', await resolveTenantForRequest(new Request('http://victim.example/api/things'), options('c0ffee00-0000-4000-8000-000000000000', true), resolver, selectHost), '<- Host picks the tenant');
