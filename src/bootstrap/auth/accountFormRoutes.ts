/**
 * The names the account pages give `useForm`, for the account routes that write. Their paths are
 * fixed by the framework, so no route table is asked.
 */
import type { PageRoute } from '../react';

const ACCOUNT_FORMS = {
	'auth.login': '/login',
	'auth.register': '/register',
	'auth.forgotPassword': '/forgot-password',
	'auth.resetPassword': '/reset-password',
	'auth.logout': '/logout',
	'auth.acceptInvitation': '/invitation',
	'auth.verification': '/email/verification-notification',
	'auth.mfaChallenge': '/login/mfa',
	'auth.confirmPassword': '/confirm-password',
	'auth.mfa': '/account/mfa',
	'auth.changeName': '/account',
	'auth.changeEmail': '/account/email',
	'auth.changePassword': '/account/password',
	'auth.members': '/members',
} as const;

/** The path and query an account form posts to, when the request is for that page. */
function accountAction(request: Request | undefined, path: string): string {
	const url = request && new URL(request.url);

	// A reset link's signature and a confirmation's destination travel in the query.
	return url && url.pathname === path ? `${path}${url.search}` : path;
}

const PATHS: ReadonlyMap<string, string> = new Map(Object.entries(ACCOUNT_FORMS));

function accountFormRoute(request: Request | undefined, name: string): PageRoute | undefined {
	const path = PATHS.get(name);

	return path === undefined ? undefined : ['POST', accountAction(request, path)];
}

export { accountFormRoute };
