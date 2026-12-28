/** The language files of an application, discovered at boot and used by its requests. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { language, t } from '#core/language/language';

import { defineApplication } from '../../src/bootstrap/application/definition';
import { defineJob } from '../../src/bootstrap/jobs';
import { createModuleServices } from '../../src/bootstrap/moduleServices';
import { asset, defineRoutes, get } from '../../src/bootstrap/routes';
import { useApplication } from '../../src/bootstrap/testing';
import { testDatabase } from '../helpers/testDatabase';

/** What the job read, per run. */
const read: string[] = [];

const Read = defineJob({
	name: 'language.read',
	async handle(_payload: Record<string, never>) {
		read.push(t('Home'));
	},
});

let dispatch: () => Promise<unknown>;

const routes = {
	api: defineRoutes({
		page: asset('/page', Bun.file(new URL('../fixtures/native/index.html', import.meta.url))),
		home: get('/home', async () => {
			await dispatch();

			return new Response(`${language()} ${t('Home')}`);
		}),
	}),
};

function fixture(setting?: string) {
	const database = testDatabase('language');

	const root = mkdtempSync(join(tmpdir(), 'strata-language-'));

	return {
		root,
		app: defineApplication({
			name: 'language',
			language: setting,
			routes,
			register: { modules: [{ name: 'reading', jobs: [Read] }] },
		}),
		environment: { APP_ENV: 'test', OTEL_SDK_DISABLED: 'true', ...database.urls },
		async create() {
			await mkdir(join(root, 'src/lang'), { recursive: true });
			await writeFile(join(root, 'src/app.ts'), '');
			await writeFile(join(root, 'src/lang/de.ts'), "export default { Home: 'Start' };");
			await database.create();
		},
		async drop() {
			await database.drop();
			await rm(root, { recursive: true, force: true });
		},
	};
}

describe.each([
	['the visitor chooses the language', undefined, 'en Home', 'Home'],
	['the application has one language', 'de', 'de Start', 'Start'],
])('%s', (_label, setting, unasked, inJob) => {
	const files = fixture(setting);

	beforeAll(files.create);

	const harness = useApplication({
		app: files.app,
		root: files.root,
		environment: files.environment,
	});

	afterAll(files.drop);

	beforeEach(() => {
		const services = createModuleServices(harness.app.context.dependencies);

		dispatch = () => services.queue.dispatch(new Read(), {});
	});

	test('a handler answers from the file, and its job is not in the request language', async () => {
		read.length = 0;
		(await harness.get('/api/v1/home', { headers: { 'accept-language': 'de-AT' } }))
			.assertOk()
			.assertSee('de Start');
		(await harness.get('/api/v1/home')).assertOk().assertSee(unasked);
		expect(read).toEqual([inJob, inJob]);
	});

	// The harness replaces the global `fetch`, which a file route must not depend on.
	test('the test client is answered by a file route', async () => {
		(await harness.get('/api/v1/page')).assertOk().assertSee('Native route fixture');
		harness.http.assertNothingSent();
	});

	test('a command speaks the language of the application', async () => {
		expect(await harness.run(async () => t('Home'))).toBe(inJob);
	});
});
