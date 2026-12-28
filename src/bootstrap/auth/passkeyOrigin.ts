import { requestOrigins } from '#core/http/csrfOriginPolicy';

/**
 * The origin a ceremony of this request runs on: APP_URL's, on the request's own host where hosts
 * name workspaces. Null on a host outside APP_URL's domain, where its passkeys do not work.
 */
export function passkeyOrigin(
	appUrl: string,
	request: Request,
	workspaces: boolean,
): string | null {
	const app = new URL(appUrl);

	if (!workspaces) {
		return app.origin;
	}

	const own = requestOrigins(app.origin, request)?.linked;

	const host = own ? new URL(own).hostname : '';

	return own && (host === app.hostname || host.endsWith(`.${app.hostname}`)) ? own : null;
}
