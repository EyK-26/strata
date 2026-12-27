/**
 * What `defineApplication` derives from an auth configuration that names its users model: the account
 * directory, the account services, the framework's models and every account route.
 */
import { modelFieldKind } from '#core/database/modelAuthoring';
import { type FrontendMode, isViewsMode } from '#core/runtime/frontendMode';

import type { ApplicationAccounts } from '../application/accountServices';
import type { ApplicationInput } from '../application/definition';
import { bootRefusal } from '../bootRefusal';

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
		readonly cookie: boolean;
		readonly token: boolean;
	}
>;

/** A definition without types may pass anything as its `auth`. */
function namesModel(auth: unknown): boolean {
	return (
		typeof auth === 'object' && auth !== null && 'model' in auth && typeof auth.model === 'function'
	);
}

function composeDefinedAccounts(
	definition: AuthDefinition,
	application: {
		readonly tenancy: 'none' | 'rls';
		readonly frontend: FrontendMode;
	},
) {
	if (!namesModel(definition)) {
		throw bootRefusal('defineAuth: accounts need a users "model" and a guard in "guards".');
	}

	const { model, apiTokenScheme, ...selection } = definition;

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
		encryptEmail: selection.encryptEmail === true,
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
		...provider,
		apiTokenScheme,
		scimSchema: scimSelected && !rls,
		// Provisioning an administrator needs both forms of assurance to complete it.
		initialAdmin: mfa && emailVerification,
		models: (declared) => [
			...declared,
			...[model, ...frameworkModels].filter((entry) => !declared.includes(entry)),
		],
		routes(dependencies, { kernel, frontend, root }) {
			const services = dependencies.container.resolve(provider.token);

			return buildAccountRoutes(
				dependencies,
				kernel,
				services,
				{
					cookie,
					token,
					htmlAuth: cookie && serverViews,
					rls,
					mfa,
					emailVerification,
					passkeys,
					...services.config.providers,
				},
				{ frontend, root },
			);
		},
	} satisfies ApplicationAccounts);
}

const ACCOUNTS = new WeakMap<object, ReturnType<typeof composeDefinedAccounts>>();

/**
 * The accounts of an application with `auth`, composed once per definition: every boot and
 * `accountsOf` share one account token.
 */
export function definedAccounts(app: ApplicationInput) {
	let accounts = ACCOUNTS.get(app);

	if (!accounts && app.auth !== undefined) {
		accounts = composeDefinedAccounts(app.auth, {
			tenancy: app.tenancy ?? 'none',
			frontend: app.frontend ?? 'api',
		});
		ACCOUNTS.set(app, accounts);
	}

	return accounts;
}
