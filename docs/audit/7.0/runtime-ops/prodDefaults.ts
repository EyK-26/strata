import { assertProductionSecrets } from '/home/user/strata/src/bootstrap/secretsGuard.ts';
import { createMailDriver } from '/home/user/strata/src/core/mail/mailer.ts';
import { resolveQueueConfig } from '/home/user/strata/src/core/queue/queueConfig.ts';
import { cacheStoreOptionsFromEnvironment } from '/home/user/strata/src/bootstrap/cacheStoreOptions.ts';
const env = { APP_ENV: 'production', AUTH_DEV_HEADERS: 'false', APP_URL: 'https://app.example.com', FRONTEND_MODE: 'api', SESSION_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgresql://app:pw@db/app', TENANCY_DRIVER: 'column' };
assertProductionSecrets(env);
console.log('production guard passed with:', JSON.stringify({ mail: createMailDriver(env).constructor.name, queue: resolveQueueConfig(env).driver, cache: cacheStoreOptionsFromEnvironment(env).driver }));
