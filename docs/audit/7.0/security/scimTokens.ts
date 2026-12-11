import { parseScimTenantTokens, resolveScimTenantFromToken } from '/home/user/strata/src/core/security/scimTenantTokens';
import { assertProductionSecrets } from '/home/user/strata/src/bootstrap/secretsGuard';
const env = { SCIM_TENANT_TOKENS: '5:k9:Xq7-long-random-part-for-tenant-five, 6:short-tok, 7:short-tok, 8 :typo-but-skipped?, x9:dropped' };
console.log('parsed map:', parseScimTenantTokens(env.SCIM_TENANT_TOKENS));
console.log('presenting only "k9" resolves tenant', resolveScimTenantFromToken('k9', env));
console.log('tenant 7 token resolves tenant', resolveScimTenantFromToken('short-tok', env), '(duplicate token, first entry wins)');
const prod = { APP_ENV: 'production', AUTH_DEV_HEADERS: 'false', APP_URL: 'https://app.example.com', TENANCY_DRIVER: 'none', FEATURE_SCIM: 'true', SCIM_TENANT_TOKENS: '5:a-strong-tenant-five-token' };
try { assertProductionSecrets(prod); console.log('prod per-tenant SCIM only: passes'); } catch (e) { console.log('prod per-tenant SCIM only ->', (e as Error).message); }
console.log('global SCIM_BEARER_TOKEN always maps to tenant', resolveScimTenantFromToken('global', { SCIM_BEARER_TOKEN: 'global' }));
