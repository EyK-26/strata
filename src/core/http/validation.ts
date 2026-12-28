import { currentAuthUser } from '../auth/authContext';
import { BadRequestError, HttpError, ValidationError } from '../errors/http';
import { frameworkText } from '../language/language';
import { currentWorkspace } from '../workspace/workspaceContext';

function buildRequestCacheKey(fallbackPath: string, request?: Request): string {
	if (!request) {
		return fallbackPath;
	}

	const url = new URL(request.url);

	const user = currentAuthUser();

	const authScope = user ? `u:${user.id}` : 'guest';

	const workspaceScope = `w:${currentWorkspace()?.id ?? 'none'}`;

	return `${authScope}|${workspaceScope}|${url.pathname}${url.search}`;
}

function getQueryParams(request?: Request): URLSearchParams {
	if (!request) {
		return new URLSearchParams();
	}

	return new URL(request.url).searchParams;
}

const utf8Body = new TextDecoder('utf-8', { fatal: true });

async function parseJsonBody<TValue>(
	request: Request,
	validator: (payload: unknown) => TValue,
	unsupported = 'Content-Type must identify a JSON body.',
): Promise<TValue> {
	const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();

	if (
		mediaType !== undefined &&
		mediaType !== 'application/json' &&
		!/^application\/[a-z0-9!#$&^_.+-]+\+json$/.test(mediaType)
	) {
		throw new HttpError(415, unsupported);
	}

	let payload: unknown;

	try {
		payload = JSON.parse(utf8Body.decode(await request.arrayBuffer()));
	} catch {
		throw new BadRequestError('Request body must be valid JSON.');
	}

	return validator(payload);
}

function parsePositiveIntParam(value: string, name: string = 'id'): number {
	const parsed = Number(value);

	if (!/^[0-9]+$/.test(value.trim()) || !Number.isSafeInteger(parsed) || parsed <= 0) {
		throw new ValidationError(
			frameworkText('Invalid :name. Expected a positive integer.', { name }),
		);
	}

	return parsed;
}

export { buildRequestCacheKey, getQueryParams, parseJsonBody, parsePositiveIntParam };
