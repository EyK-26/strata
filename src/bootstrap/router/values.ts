/** Return values the framework turns into responses with the request at hand. */
import type { FlashMessage } from '@getstrata/core/http/flashSession';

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
		readonly flash?: FlashMessage,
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

type RedirectStatus = 301 | 302 | 303 | 307 | 308;

interface RedirectOptions {
	/** What the next page's layout shows once. A string is a success message. */
	readonly flash: string | FlashMessage;
	readonly status?: RedirectStatus;
}

/** Send the visitor to a path of this application. */
function redirect(
	location: string,
	options: RedirectStatus | RedirectOptions = 303,
): RedirectResult {
	if (typeof options === 'number') {
		return new RedirectResult(location, options);
	}

	const { flash, status = 303 } = options;

	return new RedirectResult(
		location,
		status,
		typeof flash === 'string' ? { level: 'success', message: flash } : flash,
	);
}

export { RedirectResult, redirect, ViewResult, view };
