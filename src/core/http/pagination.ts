import { BadRequestError } from '@getstrata/core/errors/http';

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
		throw new BadRequestError(`Invalid query parameter "${name}". Expected a positive integer.`);
	}

	return parsed;
}

function parsePaginationQuery(request?: Request): PaginationQuery {
	const params = getQueryParams(request);

	const page = positiveIntQueryParam(params, 'page', 1);

	const perPage = positiveIntQueryParam(params, 'per_page', DEFAULT_PER_PAGE);

	if (perPage > MAX_PER_PAGE) {
		throw new BadRequestError(
			`Invalid query parameter "per_page". Maximum allowed value is ${MAX_PER_PAGE}.`,
		);
	}

	// The repository computes this offset; refuse a page it cannot reach with a 400, not a 500.
	if (!Number.isSafeInteger((page - 1) * perPage)) {
		throw new BadRequestError('Invalid query parameter "page". The page is out of range.');
	}

	return { page, perPage };
}

function paginatedResponse<T>(data: T[], meta: PaginationMeta, init: ResponseInit = {}): Response {
	return Response.json({ data, meta }, init);
}

export type { PaginatedResult, PaginationMeta, PaginationQuery };
export {
	buildPaginationMeta,
	DEFAULT_PER_PAGE,
	MAX_PER_PAGE,
	paginatedResponse,
	parsePaginationQuery,
};
