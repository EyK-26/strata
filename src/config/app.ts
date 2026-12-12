import { effectiveAppEnv } from '@getstrata/core/runtime/appEnv';

interface AppConfig {
	name: string;
	env: string;
	debug: boolean;
	url: string;
	apiPrefix: string;
}

const appConfig: AppConfig = {
	name: process.env.APP_NAME?.trim() || 'Strata',
	env: effectiveAppEnv(process.env),
	debug: (process.env.APP_DEBUG ?? 'false') === 'true',
	url: process.env.APP_URL ?? 'http://localhost:3000',
	apiPrefix: process.env.API_PREFIX ?? '/api/v1',
};

export type { AppConfig };
export { appConfig };
