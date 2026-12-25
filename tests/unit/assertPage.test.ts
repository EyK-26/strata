/** What an HTTP test learns about a page that `view()` rendered. */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { assertPage } from '../../src/bootstrap/react/assertPage';
import { createPageRenderer } from '../../src/bootstrap/react/renderer';

const FIXTURE = join(import.meta.dir, '../fixtures/reactPages');

const Edit = (await import('../fixtures/reactPages/resources/js/pages/projects/edit.tsx' as string))
	.default as (props: { project: { id: number; name: string } }) => void;

const Other = (_props: { project: { id: number; name: string } }) => {};

async function renderer(recording: boolean) {
	const pages = await createPageRenderer({
		root: FIXTURE,
		production: false,
		recording,
		route: (name) =>
			name === 'projects.update' ? ['PUT', '/projects/:project'] : ['GET', '/projects'],
	});

	return (name: string) =>
		pages.render('projects/edit', { project: { id: 7, name } }, { csrfToken: 'csrf' });
}

const recorded = await renderer(true);

describe('assertPage', () => {
	test('matches the component and exactly its data', async () => {
		const body = await recorded('Website');

		assertPage(body, Edit, { project: { id: 7, name: 'Website' } });
		expect(() => assertPage(body, Edit, { project: { id: 7, name: 'Other' } })).toThrow();
		expect(() => assertPage(body, Other, { project: { id: 7, name: 'Website' } })).toThrow(
			'Expected the page Other, got',
		);
	});

	test('knows nothing of a document rendered without recording', async () => {
		const body = await (await renderer(false))('Unrecorded');

		expect(() => assertPage(body, Edit, { project: { id: 7, name: 'Unrecorded' } })).toThrow(
			'not a page that view() rendered under APP_ENV=test',
		);
	});

	test('keeps the latest documents alone', async () => {
		const first = await recorded('first');

		for (let index = 0; index < 100; index++) {
			await recorded(`later-${index}`);
		}

		expect(() => assertPage(first, Edit, { project: { id: 7, name: 'first' } })).toThrow(
			'not a page',
		);
	});
});
