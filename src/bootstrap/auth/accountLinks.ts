/** Where the account mails lead when the application has its own front end. */
import { bootRefusal } from '../bootRefusal';
import { isWorkspaceSlug } from '../workspaceCommands';

/** Absolute URLs of front-end pages; `{workspace}` stands for the workspace's slug. */
export interface AccountLinks {
	/** Named to who registers an address that has an account. */
	readonly signIn?: string;
	readonly resetPassword?: string;
	readonly verifyEmail?: string;
	readonly invitation?: string;
}

/** The links, or a function of the environment the application starts with. */
export type AccountLinksSetting =
	AccountLinks | ((environment: Readonly<Record<string, string | undefined>>) => AccountLinks);

const NAMES: readonly string[] = ['signIn', 'resetPassword', 'verifyEmail', 'invitation'];

const WORKSPACE = '{workspace}';

/** The page an address leads to, or null where a mail cannot show it as written. */
function pageOf(address: unknown): URL | null {
	// A space or a control character breaks a link in a mail.
	if (typeof address !== 'string' || !/^https?:\/\/[^\s\p{Cc}?]*$/iu.test(address)) {
		return null;
	}

	const url = URL.parse(address.replaceAll(WORKSPACE, 'workspace'));

	return url && !url.username && !url.password ? url : null;
}

/** The configured links, refused at start where one cannot be mailed. */
export function resolveAccountLinks(
	setting: AccountLinksSetting = {},
	{
		environment,
		production,
		workspaces,
	}: {
		readonly environment: Readonly<Record<string, string | undefined>>;
		readonly production: boolean;
		readonly workspaces: boolean;
	},
): Readonly<AccountLinks> {
	const links: unknown = typeof setting === 'function' ? setting(environment) : setting;

	if (typeof links !== 'object' || links === null || Array.isArray(links)) {
		throw bootRefusal('defineAuth: "links" must be an object of front-end URLs.');
	}

	for (const [name, address] of Object.entries(links)) {
		const refuse = (message: string) => bootRefusal(`defineAuth: "links.${name}" ${message}`);

		if (!NAMES.includes(name)) {
			throw refuse(`is no link; name ${NAMES.join(', ')}.`);
		}

		if (address === undefined) {
			continue;
		}

		const page = pageOf(address);

		if (!page) {
			throw refuse('must be an absolute http or https URL without a query, spaces or credentials.');
		}

		if (production && page.protocol !== 'https:' && !/(^|\.)localhost$/.test(page.hostname)) {
			throw refuse('must be an https URL in production; http://localhost is for a trial.');
		}

		if (!workspaces && address.includes(WORKSPACE)) {
			throw refuse(`holds ${WORKSPACE}, which needs an application with workspaces.`);
		}
	}

	return Object.freeze({ ...links });
}

/** The address a mail shows: the front end's, where one is set, with the query that was signed. */
export function mailedLink(signed: string, address: string | undefined, slug: string): string {
	if (address === undefined) {
		return signed;
	}

	if (address.includes(WORKSPACE) && !isWorkspaceSlug(slug)) {
		throw new Error('The workspace has a slug that cannot stand in a link.');
	}

	return `${address.replaceAll(WORKSPACE, slug)}${new URL(signed).search}`;
}
