import { CORE_VIEW_RENDERER_TOKEN } from '#core/view/tokens';
import type { ViewRenderer } from '#core/view/viewRenderer';

import type { ServiceContainer } from '../../src/core/contracts/container';

function viewContract(container: ServiceContainer, renderer: ViewRenderer): void {
	container.set(CORE_VIEW_RENDERER_TOKEN, renderer);
	const response: Promise<Response> = container
		.resolve(CORE_VIEW_RENDERER_TOKEN)
		.render('orders', {}, { headers: new Headers(), status: 422 });

	void response;
	// @ts-expect-error Typed view DI tokens reject unrelated services.
	container.set(CORE_VIEW_RENDERER_TOKEN, {});
	// @ts-expect-error A page is its component, or a name the framework knows.
	void renderer.render(42);
}

void viewContract;
