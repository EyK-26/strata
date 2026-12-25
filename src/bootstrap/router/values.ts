/** Return values the framework turns into responses with the request at hand. */
import type { NoExtra } from './pageTypes';
import type { ViewOptions } from './types';

class ViewResult {
	constructor(
		readonly page: (props: never) => unknown,
		readonly data: object,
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

/**
 * Render a page under `resources/js/pages`, given as its component, with exactly the data it
 * declares. That data is all the page receives.
 */
function view<Props, Data>(
	page: (props: Props) => void,
	// No bound on `Data`: inference that missed one would fall back to the bound, and pass.
	data: Props & Data & NoExtra<Props, Data>,
	options: ViewOptions = {},
): ViewResult {
	return new ViewResult(page, Object(data), options);
}

/** Send the visitor to a path of this application. */
function redirect(location: string, status: 301 | 302 | 303 | 307 | 308 = 303): RedirectResult {
	return new RedirectResult(location, status);
}

export { RedirectResult, redirect, ViewResult, view };
