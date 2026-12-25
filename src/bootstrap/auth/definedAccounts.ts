import type { AppRouteDeclarations } from '@getstrata/core/contracts/di';
import type { DatabaseDefinition } from '@getstrata/core/database/bindings';
import { modelFieldKind } from '@getstrata/core/database/model';
/**
 * What `defineApplication` derives from an auth configuration that names its users model: the account
 * directory, the account services, the framework's models and every account route.
 */
import { type FrontendMode, isViewsMode } from '@getstrata/core/runtime/frontendMode';

import { bootRefusal } from '../bootRefusal';
import type { AppDependencies, AppModule, AppRouteMap } from '../contracts';
import { composeRouteMaps } from '../routeCompiler';

import { type AccountModels, defineAccountDirectory } from './accountDirectory';
import { ApiToken, AuthOneTimeToken, WorkspaceApiToken } from './accountModels';
import { buildAccountRoutes } from './accountRoutes';
import { accountProvider, type defineAuth } from './accounts';

type Selection = Parameters<typeof defineAuth>[0];

/** The result of `defineAuth` with a users model. */
export type AuthDefinition = Readonly<
	Omit<Selection, 'guards'> & {
		readonly guards: NonNullable<Selection['guards']>;
		readonly model: AccountModels['model'];
		readonly users: boolean;
		readonly signedUrls: boolean;
		readonly cookie: boolean;
		readonly token: boolean;
		readonly jwt: boolean;
	}
>;

/** Untyped callers may pass anything: the application checks report it. */
export function isAuthDefinition(auth: unknown): auth is AuthDefinition {
	return (
		typeof auth === 'object' && auth !== null && 'model' in auth && typeof auth.model === 'function'
	);
}

type RouteFactory = (
	dependencies: AppDependencies,
	modules: readonly AppModule[],
	options: { frontend: FrontendMode; inspecting?: boolean },
) => AppRouteDeclarations;

export function composeDefinedAccounts(
	definition: AuthDefinition,
	application: {
		readonly tenancy: 'none' | 'rls';
		readonly frontend: FrontendMode;
	},
) {
	const { model, roleAbilities, apiTokenScheme, ...selection } = definition;

	const { guards } = selection;

	const token = guards.includes('api');

	const cookie = guards.includes('session');

	const rls = application.tenancy === 'rls';

	const mfa = selection.mfa !== false;

	const emailVerification = selection.emailVerification !== false;

	const passkeys = selection.passkeys === true;

	const serverViews = isViewsMode(application.frontend);

	// SCIM needs the workspace table, which a schema written without tenancy can lack.
	const scimSelected = selection.scim !== undefined && selection.scim !== false;

	const tokenModel = rls ? WorkspaceApiToken : ApiToken;

	// Provisioning writes each account's workspace: without the field every call would fail.
	if (scimSelected && modelFieldKind(model, 'tenant_id') !== 'number') {
		throw bootRefusal(
			'defineAuth: "scim" needs "tenant_id: field.number()" among the fields of the users model.',
		);
	}

	const directory = defineAccountDirectory({
		model,
		...(token ? { tokenModel } : {}),
		oneTimeTokenModel: AuthOneTimeToken,
		rls,
		emailLookup: true,
		mfa,
		// The users column exists where the schema was written for workspaces or for SCIM.
		tenantColumn: rls || scimSelected,
		passkeys,
	});

	const browserProviders = (['github', 'oidc', 'saml'] as const).filter((key) => selection[key]);

	if (browserProviders.length && !serverViews) {
		throw bootRefusal(
			`defineAuth: ${browserProviders.map((key) => `"${key}"`).join(', ')} sign-in runs in the browser and needs a page frontend: set the application's frontend to "react", or switch it off.`,
		);
	}

	const provider = accountProvider(directory, {
		...selection,
		emailVerification,
		serverViews,
		tenantTable: rls,
		...(cookie && serverViews && mfa ? { passwordConfirmFallbackPath: '/account/mfa' } : {}),
	});

	const frameworkModels = token ? [AuthOneTimeToken, tokenModel] : [AuthOneTimeToken];

	return Object.freeze({
		auth: {
			...provider,
			...(roleAbilities ? { roleAbilities } : {}),
			...(apiTokenScheme ? { apiTokenScheme } : {}),
			scimSchema: scimSelected && !rls,
			// Provisioning an administrator needs both forms of assurance to complete it.
			initialAdmin: mfa && emailVerification,
		},
		models: (declared: NonNullable<DatabaseDefinition['models']>) => [
			...declared,
			...[model, ...frameworkModels].filter((entry) => !declared.includes(entry)),
		],
		routes:
			(applicationRouteFactory: RouteFactory, root: string): RouteFactory =>
			(dependencies, modules, options) => {
				const services = dependencies.container.resolve(provider.token);

				const account: AppRouteMap = buildAccountRoutes(
					dependencies,
					services,
					{
						cookie,
						token,
						htmlAuth: cookie && serverViews,
						rls,
						workspace: Boolean(services.workspace),
						mfa,
						emailVerification,
						passkeys,
						...services.config.providers,
					},
					{ frontend: options.frontend, root },
				);

				return composeRouteMaps(
					{ name: 'account routes', routes: account },
					{
						name: 'application routes',
						routes: applicationRouteFactory(dependencies, modules, options),
					},
				);
			},
	});
}
