/** The browser entry of a page that hydrates. The server rendered it from the same JSON. */
import { createElement, type FunctionComponent } from 'react';
import { hydrateRoot } from 'react-dom/client';

import { keepTyped, type PageRoute, type PageState, setPageState } from '../react';

declare const document: {
	querySelectorAll(
		selector: 'textarea',
	): ArrayLike<{ readonly value: string; readonly defaultValue: string }>;
	getElementById(
		id: string,
	): (Parameters<typeof hydrateRoot>[0] & { readonly textContent: string | null }) | null;
};

type SerializedState = Omit<PageState, 'route'> & {
	readonly props: Record<string, unknown>;
	readonly routes: Readonly<Record<string, PageRoute>>;
};

function hydratePage(page: FunctionComponent<Record<string, unknown>>): void {
	const root = document.getElementById('strata-page');

	const json = document.getElementById('strata-state')?.textContent;

	if (!root || !json) {
		throw new Error('This document holds no page to hydrate.');
	}

	const { props, routes, ...state }: SerializedState = JSON.parse(json);

	for (const area of Array.from(document.querySelectorAll('textarea'))) {
		if (area.value !== area.defaultValue) {
			keepTyped(area, area.value);
		}
	}

	setPageState({
		...state,
		route: (name) => (Object.hasOwn(routes, name) ? routes[name] : undefined),
	});
	hydrateRoot(root, createElement(page, props));
}

export type { SerializedState };
export { hydratePage };
