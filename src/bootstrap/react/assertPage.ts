/** Which page and data each HTML document came from, kept under `APP_ENV=test` for HTTP tests. */
import assert from 'node:assert/strict';

interface RenderedPage {
	readonly component: { readonly name: string };
	readonly data: object;
}

const LIMIT = 100;

const rendered = new Map<string, RenderedPage>();

function recordPage(html: string, page: RenderedPage): void {
	rendered.delete(html);
	rendered.set(html, page);

	for (const oldest of rendered.keys()) {
		if (rendered.size <= LIMIT) {
			break;
		}

		rendered.delete(oldest);
	}
}

/** Asserts that a response body is `component` rendered with exactly this data. */
function assertPage<Props extends object>(
	body: string,
	component: (props: Props) => void,
	props: NoInfer<Props>,
): void {
	const page = rendered.get(body);

	assert.ok(page, 'The response is not a page that view() rendered under APP_ENV=test.');
	assert.ok(
		page.component === component,
		`Expected the page ${component.name}, got ${page.component.name}.`,
	);
	assert.deepEqual(page.data, props);
}

export { assertPage, recordPage };
