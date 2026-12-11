import { resolveHttpResponsePolicy } from '/home/user/strata/src/bootstrap/providers/config';
import { isProductionEnv } from '/home/user/strata/src/core/runtime/appEnv';
for (const env of [{ NODE_ENV: 'production' }, { APP_ENV: 'production' }, { APP_ENV: 'local' }, {}]) {
  const p = resolveHttpResponsePolicy(env);
  console.log(JSON.stringify(env), `isProductionEnv=${isProductionEnv(env)} securityHeaders.production=${p.securityHeaders?.production} login=${JSON.stringify(p.loginRateLimit)} register=${JSON.stringify(p.registerRateLimit)}`);
}
