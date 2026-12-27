/** What the controllers of the browser account pages share. */
import { ValidationError } from '#core/errors/http';
import { normalizeFieldErrors } from '#core/http/webErrorResponse';
import { visitorText } from '#core/language/language';
import type { FrameworkText } from '#core/language/translate';
import type { ViewRenderer } from '#core/view/viewRenderer';

import type { BusinessRouteHandler } from '../persistenceContracts';

import type { AccountPersistence } from './accountDirectory';

export function redirectTo(path: string, status = 302): Response {
	return new Response(null, { status, headers: { location: path } });
}

export function validateFields<T>(
	fields: Record<string, string>,
	parse: (fields: Record<string, string>) => T,
) {
	try {
		return { valid: true as const, data: parse(fields) };
	} catch (error) {
		if (!(error instanceof ValidationError)) {
			throw error;
		}

		return { valid: false as const, errors: normalizeFieldErrors(error.details) };
	}
}

/** The application's pages under `resources/js/pages/auth`, by file name. */
export interface AccountViews {
	render(
		name: string,
		data: object,
		options: Parameters<ViewRenderer['render']>[2],
	): Promise<Response>;
}

/** What a shown page says, besides its data. */
export interface Shown {
	readonly request: Request;
	readonly title: FrameworkText;
	readonly status?: number;
	/** What `useForm` shows: the messages of each field, `form` for the form as a whole. */
	readonly errors?: Readonly<Record<string, string | readonly string[]>>;
	/** What was typed, never a password or a code. */
	readonly old?: Readonly<Record<string, string>>;
}

/** The request's database and authentication, as a page's handler is given them. */
export type Ports = Parameters<BusinessRouteHandler>[1];

/** What a page shows again after it refused a form. */
export type Refusal = Pick<Shown, 'status' | 'errors' | 'old'>;

/** The account lookup of the pages that depend on whether there is a password. */
export interface AccountRecords {
	directory(ports: AccountPersistence): {
		findByIdOrThrow(id: number): Promise<{
			readonly name?: string | null;
			readonly email?: string | null;
			readonly password?: string | null;
		}>;
	};
}

/** Browser account actions rendered by the application's auth views. */
export class AccountPageController<Services> {
	constructor(
		protected readonly authServices: Services,
		protected readonly views: AccountViews,
	) {}

	/** Errors and old input reach the page's form as a refused post's do, never as page data. */
	protected show(name: string, data: object, { request, title, status, errors, old }: Shown) {
		const url = new URL(request.url);

		return this.views.render(name, data, {
			request,
			status,
			layout: { title: visitorText(title) },
			form:
				errors && Object.keys(errors).length
					? {
							posted: { verb: 'POST', action: `${url.pathname}${url.search}` },
							errors: Object.fromEntries(
								Object.entries(errors).map(([field, messages]) => [
									field,
									[messages].flat().map(visitorText),
								]),
							),
							old: old ?? {},
						}
					: undefined,
		});
	}
}
