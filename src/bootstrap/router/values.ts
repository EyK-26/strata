/** Return values the framework turns into responses with the request at hand. */
import type { ViewOptions } from './types';

class ViewResult {
	constructor(
		readonly name: string,
		readonly data: Readonly<Record<string, unknown>>,
		readonly options: ViewOptions,
	) {
		Object.freeze(this);
	}
}

class RedirectResult {
	constructor(
		readonly location: string,
		readonly status: number,
	) {
		Object.freeze(this);
	}
}

/** Render a page of the application's view layer. */
function view(
	name: string,
	data: Readonly<Record<string, unknown>> = {},
	options: ViewOptions = {},
): ViewResult {
	if (Object.hasOwn(data, 'url')) {
		throw new TypeError(`view("${name}"): every page is given "url"; give the value another name.`);
	}

	return new ViewResult(name, data, options);
}

/** Send the visitor to a path of this application. */
function redirect(location: string, status: 301 | 302 | 303 | 307 | 308 = 303): RedirectResult {
	return new RedirectResult(location, status);
}

export { RedirectResult, redirect, ViewResult, view };
