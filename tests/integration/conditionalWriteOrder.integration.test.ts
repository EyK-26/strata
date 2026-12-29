/**
 * The order in which a write to a bound record looks the record up, asks its policy, compares the
 * validators and holds the row, observed from a second connection.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';

import { SQL } from 'bun';

import { CORE_HTTP_THROTTLE_STORE_TOKEN, CORE_POLICY_GATE_TOKEN } from '#bootstrap/config';
import type { BusinessRequestPorts } from '#bootstrap/persistenceContracts';
import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { Policy, PolicyGate } from '#core/auth/policy';
import { createDatabaseBindings } from '#core/database/bindings';
import { defineModel, field } from '#core/database/modelAuthoring';
import { etagFromModel } from '#core/http/etag';
import { createApplication } from '#core/runtime/application';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { enterTransport } from '../helpers/enterTransport';
import {
	createIsolatedPostgres,
	isolatedConnection,
	type IsolatedPostgres,
} from '../helpers/isolatedPostgres';
import { byId } from '../helpers/recordFinders';
import { sharedThrottles } from '../helpers/sharedThrottles';
import { createMockDependencies } from '../unit/testHelpers';

class Note extends defineModel({
	table: 'notes',
	fields: { id: field.number(), draft_id: field.number() },
}) {
	static $timestamps = false;
}

class Draft extends defineModel({
	table: 'drafts',
	fields: { id: field.number(), title: field.string() },
}) {
	static $timestamps = false;
	static $fillable = ['title'] as const;

	notes() {
		return this.hasMany(Note, 'draft_id');
	}
}

const original = { id: 1, title: 'original' };

const replaced = { id: 1, title: 'replaced' };

let isolated: IsolatedPostgres;

let other: SQL;

let application: ReturnType<typeof createApplication>;

let write: (headers: Record<string, string>) => Promise<Response>;

/** What ran, in order; `held` once another connection cannot lock the row. */
let steps: string[] = [];

let databases: unknown[] = [];

/** Another writer changes the row right after the first lookup. */
let changesMeanwhile = false;

/** The finder loads the number of notes with the row. */
let countsNotes = false;

/** The title the policy refuses. */
let refused: string | undefined;

async function step(name: string, database: unknown) {
	const free = await other.unsafe('SELECT id FROM drafts WHERE id = 1 FOR UPDATE SKIP LOCKED');

	steps.push(free.length ? name : `${name}, held`);
	databases.push(database);
}

class DraftPolicy extends Policy<unknown, Draft> {
	override async update(
		_user: unknown,
		draft: Draft,
		context?: Pick<BusinessRequestPorts, 'database'>,
	) {
		await step('policy', context?.database);

		return draft.get('title') !== refused;
	}
}

beforeAll(async () => {
	isolated = await createIsolatedPostgres('write_order');
	other = new SQL({ url: isolated.url, max: 1 });
	await other.unsafe(`
		CREATE TABLE drafts (id integer PRIMARY KEY, title text NOT NULL);
		CREATE TABLE notes (id integer PRIMARY KEY, draft_id integer NOT NULL REFERENCES drafts);
	`);
	application = createApplication({
		providers: [],
		services: createDatabaseBindings({ main: isolatedConnection(isolated), models: [Draft, Note] }),
	});
	await application.start();

	const container = new ServiceContainer();

	const gate = new PolicyGate();

	gate.register('drafts', new DraftPolicy());
	container.set(CORE_POLICY_GATE_TOKEN, gate);
	container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, sharedThrottles());

	const route = createHttpKernel(
		createMockDependencies(
			container,
			undefined,
			undefined,
			createPersistenceInvocation(application),
		),
	).bindRecord<Draft>(
		{
			param: 'id',
			find: byId(async (id: number, _request: Request, { database }: BusinessRequestPorts) => {
				const first = !steps.length;

				await step('lookup', database);

				const drafts = database.model(Draft).query();

				const draft = await (countsNotes ? drafts.withCount('notes') : drafts).find(id);

				if (first && changesMeanwhile) {
					await other.unsafe("UPDATE drafts SET title = 'replaced' WHERE id = 1");
				}

				return draft;
			}),
			authorization: { resource: 'drafts', action: 'update' },
		},
		async (_request, draft, { database }) => {
			await step('handler', database);
			await draft.update({ title: 'written' });

			return new Response(null, { status: 204 });
		},
		{ csrf: 'exempt' },
	);

	const enter = enterTransport(route);

	write = (headers) =>
		enter(
			Object.assign(
				new Request('https://app.example.test/drafts/1', { method: 'PATCH', headers }),
				{ params: { id: '1' } },
			),
		);
});

beforeEach(async () => {
	await other.unsafe("TRUNCATE drafts, notes; INSERT INTO drafts VALUES (1, 'original')");
	steps = [];
	databases = [];
	changesMeanwhile = false;
	countsNotes = false;
	refused = undefined;
});

afterAll(async () => {
	await application?.stop();
	await other?.close();
	await isolated?.drop();
});

const seen = ['lookup', 'policy'];

const again = ['lookup, held', 'policy, held'];

const cases: [
	name: string,
	headers: Record<string, string>,
	setup: { changes?: boolean; counts?: boolean; refuses?: string },
	status: number,
	steps: string[],
][] = [
	['no condition locks nothing', {}, {}, 204, [...seen, 'handler']],
	[
		'a matching tag is written under the lock',
		{ 'if-match': etagFromModel(original) },
		{},
		204,
		[...seen, 'handler, held'],
	],
	['a stale tag stops before the lock', { 'if-match': '"stale"' }, {}, 412, seen],
	['an excluded tag stops before the lock', { 'if-none-match': '*' }, {}, 412, seen],
	[
		'the policy answers before the tag is compared',
		{ 'if-match': '"stale"' },
		{ refuses: 'original' },
		404,
		seen,
	],
	[
		'a tag that the locked row no longer has stops before the second lookup',
		{ 'if-match': etagFromModel(original) },
		{ changes: true },
		412,
		seen,
	],
	[
		'a changed row is looked up and authorized again under the lock',
		{ 'if-match': '*' },
		{ changes: true },
		204,
		[...seen, ...again, 'handler, held'],
	],
	[
		'a changed row out of the policy is refused under the lock',
		{ 'if-match': '*' },
		{ changes: true, refuses: 'replaced' },
		404,
		[...seen, ...again],
	],
	[
		'a changed row is compared with every condition',
		{ 'if-match': '*', 'if-none-match': etagFromModel(replaced) },
		{ changes: true },
		412,
		seen,
	],
	[
		'what the second lookup loads besides the row is compared before the handler',
		{ 'if-none-match': etagFromModel({ ...replaced, notes_count: 0 }) },
		{ changes: true, counts: true },
		412,
		[...seen, ...again],
	],
];

test.each(cases)('%s', async (_name, headers, setup, status, expected) => {
	const { changes, counts, refuses } = setup;

	changesMeanwhile = changes === true;
	countsNotes = counts === true;
	refused = refuses;

	const response = await write(headers);

	expect(response.status).toBe(status);
	expect(steps).toEqual(expected);

	// Lookup, policy and handler share the session that owns the lock.
	expect(databases[0]).toBeDefined();
	expect(new Set(databases).size).toBe(1);

	const [row] = await other.unsafe('SELECT title FROM drafts WHERE id = 1');

	expect(row.title).toBe(status === 204 ? 'written' : changes ? 'replaced' : 'original');
});
