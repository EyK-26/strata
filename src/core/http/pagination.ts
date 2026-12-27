import { BadRequestError } from '../errors/http';
import { frameworkText } from '../language/language';
import { buildPaginationMeta, type PaginatedResult, type PaginationMeta } from '../pagination';

import { getQueryParams } from './validation';

const DEFAULT_PER_PAGE = 15;

const MAX_PER_PAGE = 100;

interface PaginationQuery {
	page: number;
	perPage: number;
}

function positiveIntQueryParam(params: URLSearchParams, name: string, fallback: number): number {
	const value = params.get(name);

	if (value === null || value.trim() === '') {
		return fallback;
	}

	// Digits only: parseInt would read `1e3` as 1 and `12abc` as 12.
	const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;

	if (!Number.isSafeInteger(parsed) || parsed <= 0) {
		throw new BadRequestError(
			frameworkText('Invalid query parameter ":name". Expected a positive integer.', { name }),
		);
	}

	return parsed;
}

function parsePaginationQuery(request?: Request): PaginationQuery {
	const params = getQueryParams(request);

	const page = positiveIntQueryParam(params, 'page', 1);

	const perPage = positiveIntQueryParam(params, 'per_page', DEFAULT_PER_PAGE);

	if (perPage > MAX_PER_PAGE) {
		throw new BadRequestError(
			frameworkText('Invalid query parameter "per_page". Maximum allowed value is :max.', {
				max: MAX_PER_PAGE,
			}),
		);
	}

	// Reject an unsafe offset before the query builder attempts to paginate.
	if (!Number.isSafeInteger((page - 1) * perPage)) {
		throw new BadRequestError('Invalid query parameter "page". The page is out of range.');
	}

	return { page, perPage };
}

export type { PaginatedResult, PaginationMeta, PaginationQuery };
export { buildPaginationMeta, DEFAULT_PER_PAGE, MAX_PER_PAGE, parsePaginationQuery };
