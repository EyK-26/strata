import { service } from '#core/contracts/services';

import type { PageRenderer } from '../../src/bootstrap/react/renderer';
import { createViewServices, PAGE_RENDERER_TOKEN } from '../../src/bootstrap/viewProvider';

import { startServices } from './startServices';

type Options = Parameters<typeof createViewServices>[0];

/** The page services of an application that serves no HTTP, started with another page renderer. */
export function startViews({
	pages,
	...options
}: Partial<Options> & Pick<Options, 'env'> & { pages: () => Promise<PageRenderer> }) {
	return startServices(
		createViewServices({ root: process.cwd(), serving: false, routes: {}, ...options }),
		[service(PAGE_RENDERER_TOKEN, { create: pages })],
	);
}
