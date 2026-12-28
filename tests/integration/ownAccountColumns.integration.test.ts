/**
 * The columns an application added to `users`, written with `User.updateProfile`: the same line
 * with and without workspaces, on the restricted login of the application.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';

import { defineAccountModel } from '#core/database/accountModel';
import { DB } from '#core/database/model';
import { defineModel, encrypted, field } from '#core/database/modelAuthoring';

import { buildApplication, defineApplication } from '../../src/bootstrap/application/definition';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { defineJob } from '../../src/bootstrap/jobs';
import { defineObserver } from '../../src/bootstrap/listeners';
import { createModuleServices } from '../../src/bootstrap/moduleServices';
import { defineRoutes, type ModuleServices, patch } from '../../src/bootstrap/routes';
import { useApplication } from '../../src/bootstrap/testing';
import {
	accountApplication,
	duringTransaction,
	enrol,
	source,
} from '../helpers/accountApplication';
import { openAccount } from '../helpers/openAccount';

let services: ModuleServices;

class User extends defineAccountModel({
	fields: {
		bio: field.nullable(field.string()),
		born_on: field.nullable(field.date()),
		phone: field.nullable(encrypted({ lookup: 'phone_lookup' })),
	},
}) {}

class Note extends defineModel({
	table: 'notes',
	fields: { id: field.number(), body: field.string() },
}) {
	static $fillable = ['body'] as const;
	static $timestamps = false;
}

/** The same table with the timestamps that the model writes. */
class Memo extends defineModel({
	table: 'notes',
	fields: {
		id: field.number(),
		body: field.string(),
		due: field.nullable(field.timestamp()),
		created_at: field.timestamp(),
		updated_at: field.timestamp(),
	},
}) {
	static $fillable = ['body', 'due'] as const;
}

const writeBio = async ({ id, bio }: { id: number; bio: string }) => {
	await User.updateProfile(id, { bio });
};

const WriteBio = defineJob({ name: 'profiles.write-bio', handle: writeBio });

const WriteBioInWorkspace = defineJob({
	name: 'profiles.write-bio-in-workspace',
	workspaceScope: 'database',
	handle: writeBio,
});

/** What the application's observer saw, with the scope it ran in. */
const watched: string[] = [];

const watching = defineObserver(User, {
	updated(user) {
		watched.push(`updated ${user.get('bio')}`);

		if (user.get('bio') === 'unwanted') {
			throw new Error('not wanted');
		}
	},
});

const application = (rls: boolean) =>
	defineApplication({
		name: 'profiles',
		workspaces: rls && { subdomains: true },
		auth: defineAuth({
			model: User,
			guards: ['session', 'api'],
			encryptEmail: rls,
			...(rls ? { workspaceGrants: { owner: [], admin: [], member: [] } } : {}),
		}),
		register: {
			models: [Note, Memo],
			observers: [watching],
			modules: [{ name: 'profiles', jobs: [WriteBio, WriteBioInWorkspace] }],
		},
		routes: {
			api: defineRoutes({
				profile: patch(
					'/profile',
					async ({ request, user }) => {
						const { bio } = (await request.json()) as { bio: string };

						return Response.json(await User.updateProfile(user.id, { bio }));
					},
					{ auth: 'required' },
				),
			}),
		},
	});

const fixture = (rls: boolean) =>
	accountApplication('profiles', {
		rls,
		migrations: {
			'0003_profiles': `import { defineMigration } from ${source('core/database/migrations/runner.ts')};
export default defineMigration({
	name: '0003_profiles',
	up(schema) {
		schema.table('users', (table) => {
			table.text('bio').nullable();
			table.date('born_on').nullable();
			table.text('phone').nullable();
			table.string('phone_lookup', 64).nullable();
		});
		schema.${rls ? 'createWorkspaceTable' : 'create'}('notes', (table) => {
			table.id();
			table.text('body');
			table.timestamp('due').nullable();
			table.timestamps();
		});
	},
	down() {},
});`,
		},
	});

describe.each([
	['with workspaces', true],
	['without workspaces', false],
] as const)('the own columns of an account, %s', (_name, rls) => {
	const database = fixture(rls);

	beforeAll(database.create);

	const app = useApplication({
		app: application(rls),
		root: database.root,
		environment: database.environment,
	});

	afterAll(database.drop);

	beforeEach(() => {
		services = createModuleServices(app.app.context.dependencies);
		watched.length = 0;
	});

	/** The columns of one account as they are stored. */
	const stored = async (id: number) => {
		const [row] = await app.run(async (db) => {
			await openAccount(db, id);

			return db.execute<Record<string, unknown>>({
				text: 'SELECT * FROM users WHERE id = $1',
				params: [id],
			});
		});

		return row ?? {};
	};

	const scope = async (work: () => Promise<unknown>) => {
		const read = async () => {
			const [row] = await DB.transaction((db) =>
				db.execute<{ workspace: string; account: string }>({
					text: `SELECT COALESCE(current_setting('app.workspace_id', true), '') AS workspace,
						COALESCE(current_setting('app.account_identifier', true), '') AS account`,
					params: [],
				}),
			);

			return row;
		};

		const before = await read();

		await work();
		expect(await read()).toEqual(before);
	};

	test('a request changes the own columns of the account that sent it', async () => {
		const user = await app.user();

		const before = await stored(user.id);

		const answer = await app.actingAs(user).patch('/api/v1/profile', { bio: 'Climbs.' });

		answer.assertOk().assertJson({ id: user.id, bio: 'Climbs.' });
		expect(answer.text).not.toContain('password');
		expect(await stored(user.id)).toEqual({
			...before,
			bio: 'Climbs.',
			updated_at: expect.any(Date),
		});
		expect((await stored(user.id)).updated_at).not.toEqual(before.updated_at);
		expect(watched).toEqual(['updated Climbs.']);
	});

	test('a job, a command and a transaction change them too', async () => {
		const user = await app.user();

		const job = rls ? new WriteBioInWorkspace() : new WriteBio();

		await app.run(() => services.queue.dispatch(job, { id: user.id, bio: 'By a job.' }));
		expect(await stored(user.id)).toMatchObject({ bio: 'By a job.' });

		const composed = await buildApplication(application(rls), {
			root: database.root,
			environment: app.environment,
		});

		const command = await composed.boot({ environment: app.environment, mode: 'command' });

		try {
			await command.commandScope.withWorkspace('1', () =>
				User.updateProfile(user.id, { bio: 'In a workspace.' }),
			);
			expect(await stored(user.id)).toMatchObject({ bio: 'In a workspace.' });

			// A command that entered no workspace has no transaction either.
			const changed = await command.commandScope.withDatabase(() =>
				User.updateProfile(user.id, { bio: 'By a command.' }),
			);

			expect(changed?.get('bio')).toBe('By a command.');
			expect(await stored(user.id)).toMatchObject({ bio: 'By a command.' });
		} finally {
			await command.application.stop();
		}

		await app.run(async () => {
			await expect(
				DB.transaction(async () => {
					await User.updateProfile(user.id, { bio: 'Undone.' });
					throw new Error('changed my mind');
				}),
			).rejects.toThrow('changed my mind');
		});
		expect(await stored(user.id)).toMatchObject({ bio: 'By a command.' });
	});

	test('casts and encrypted fields are stored as an ordinary update stores them', async () => {
		const user = await app.user();

		const changed = await app.run(() =>
			User.updateProfile(user.id, { born_on: '1990-02-28', phone: '+32 470 12 34 56' }),
		);

		expect(changed?.get('born_on')).toEqual(new Date('1990-02-28'));
		expect(changed?.get('phone')).toBe('+32 470 12 34 56');
		const row = await stored(user.id);

		expect(row.phone).toBeString();
		expect(row.phone).not.toContain('470');
		expect(row.phone_lookup).toBeString();

		await app.run(() => User.updateProfile(user.id, { phone: null }));
		expect(await stored(user.id)).toMatchObject({ phone: null, phone_lookup: null });
	});

	test('an unknown id changes nothing, and neither do no values', async () => {
		const user = await app.user();

		await app.run(async () => {
			expect(await User.updateProfile(user.id + 1000, { bio: 'Nobody.' })).toBeNull();
			// @ts-expect-error A path parameter that was not converted is nobody's id.
			expect(await User.updateProfile(`${user.id}`, { bio: 'Nobody.' })).toBeNull();
			expect((await User.updateProfile(user.id, {}))?.id).toBe(user.id);
		});
		expect(watched).toEqual([]);
	});

	test('a value that was not given changes nothing, for an account and for any model', async () => {
		const user = await app.user();

		await app.run(async () => {
			await User.updateProfile(user.id, { bio: 'Kept.' });
			watched.length = 0;

			const { bio, phone }: { bio?: string; phone?: string } = { phone: '+32 470 12 34 56' };

			expect((await User.updateProfile(user.id, { bio }))?.get('bio')).toBe('Kept.');
			expect(watched).toEqual([]);
			expect((await User.updateProfile(user.id, { bio, phone }))?.get('bio')).toBe('Kept.');
			expect(await User.updateProfile(user.id + 1000, { bio })).toBeNull();

			for (const Model of [Note, Memo]) {
				const record = await Model.create({ body: 'first', due: undefined });

				const before = (await Model.findOrFail(record.get('id'))).toJSON();

				const { statements } = await database.wire.record(async () => {
					await record.update({ body: undefined });
					await record.fill({ body: undefined }).save();
					await record.mergeAttributes({ body: undefined }).save();
				});

				expect([...statements].filter((statement) => statement.startsWith('UPDATE'))).toEqual([]);
				expect(record.isDirty()).toBeFalse();
				expect(record.get('body')).toBe('first');
				expect((await Model.findOrFail(record.get('id'))).toJSON()).toEqual(before);
			}

			// The values beside it are changed.
			const memo = await Memo.create({ body: 'second' });

			await memo.update({ body: undefined, due: '2026-01-02T03:04:05Z' });
			expect((await Memo.findOrFail(memo.get('id'))).toJSON()).toMatchObject({
				body: 'second',
				due: new Date('2026-01-02T03:04:05Z'),
			});
		});
		expect(await stored(user.id)).toMatchObject({ bio: 'Kept.', phone: expect.any(String) });
	});

	test('an undeclared name without a value is not given, and one with a value is refused', async () => {
		const user = await app.user();

		await app.run(async () => {
			const values = { bio: 'Given.', colour: undefined };

			expect((await User.updateProfile(user.id, values))?.get('bio')).toBe('Given.');
			// @ts-expect-error The types refuse the name too.
			await expect(User.updateProfile(user.id, { colour: 'red' })).rejects.toThrow(
				'updateProfile takes the fields given to defineAccountModel, not colour.',
			);
		});
		expect(await stored(user.id)).toMatchObject({ bio: 'Given.' });
	});

	test('an account that is deleted between the read and the write is no account', async () => {
		const user = await app.user();

		const { waited, answer } = await duringTransaction(
			app.environment[rls ? 'TEST_OPERATIONS_DATABASE_URL' : 'TEST_MIGRATION_DATABASE_URL'],
			`DELETE FROM users WHERE id = ${user.id}`,
			() => app.run(() => User.updateProfile(user.id, { bio: 'Too late.' })),
		);

		expect(waited).toBeTrue();
		expect(answer).toBeNull();
		expect(watched).toEqual([]);
	});

	test('a column that is not the application’s own is refused before a statement is sent', async () => {
		const user = await app.user();

		const sent = async (values: object) =>
			app.run(async () => {
				const { statements } = await database.wire.record(() =>
					expect(User.updateProfile(user.id, { bio: 'Mine.', ...values })).rejects.toThrow(
						`updateProfile takes the fields given to defineAccountModel, not ${Object.keys(values).join(', ')}.`,
					),
				);

				return [...statements];
			});

		const before = await stored(user.id);

		for (const column of [...Object.keys(before), 'unknown'].filter(
			(name) => !['bio', 'born_on', 'phone'].includes(name),
		)) {
			expect([column, await sent({ [column]: 1 })]).toEqual([column, []]);
		}

		expect(await sent({ name: 'Other', is_admin: true })).toEqual([]);
		expect(await stored(user.id)).toEqual(before);
	});

	test('the scope is as it was after a write, and after one that failed', async () => {
		const user = await app.user();

		await app.run(async () => {
			await scope(() => User.updateProfile(user.id, { bio: 'Kept.' }));
			// A failure of the application's own code leaves the transaction in use.
			await scope(() =>
				expect(User.updateProfile(user.id, { bio: 'unwanted' })).rejects.toThrow('not wanted'),
			);
			await scope(() => expect(User.updateProfile(user.id, { bio: 'No\0text' })).rejects.toThrow());
			await scope(() => User.updateProfile(user.id, { bio: 'After all.' }));
			await Note.create({ body: 'still working' });
		});
		expect(await stored(user.id)).toMatchObject({ bio: 'After all.' });
		await app.assertDatabaseHas('notes', { body: 'still working' });
	});
});

describe('the accounts of a workspace', () => {
	const database = fixture(true);

	beforeAll(database.create);

	const app = useApplication({
		app: application(true),
		root: database.root,
		environment: database.environment,
	});

	afterAll(database.drop);

	const bio = (id: number, workspace = 1) =>
		app.run(async () => (await User.find(id))?.get('bio'), { workspace });

	test('a member who registered elsewhere changes a profile that every workspace reads', async () => {
		const elsewhere = await app.workspace('elsewhere');

		const guest = await app.user({ workspace: elsewhere });

		await app.run((db) => enrol(db, guest.id));
		(
			await app
				.actingAs({ id: guest.id, workspaceId: 1 })
				.patch('/api/v1/profile', { bio: 'From abroad.' })
		).assertOk();
		expect(await bio(guest.id)).toBe('From abroad.');
		expect(await bio(guest.id, elsewhere.id)).toBe('From abroad.');
	});

	test('the workspace still writes no account, and reads none but those of its members', async () => {
		const elsewhere = await app.workspace('elsewhere');

		const member = await app.user();

		const stranger = await app.user({ workspace: elsewhere });

		const [before] = await app.run((db) =>
			db.execute({
				text: 'SELECT name, auth_version FROM users WHERE id = $1',
				params: [member.id],
			}),
		);

		const refused =
			'An account is changed with User.updateProfile(id, values), not in the scope of a workspace.';

		const kept =
			'An account is not deleted in the scope of a workspace, because it can belong to others: remove the member instead.';

		await app.run(async () => {
			const record = await User.updateProfile(member.id, { bio: 'Mine.' });

			if (!record) {
				throw new Error('The member has an account.');
			}

			await expect(record.set('bio', 'Saved.').save()).rejects.toThrow(refused);
			await expect((await User.findOrFail(member.id)).update({ name: 'Other' })).rejects.toThrow(
				refused,
			);
			await expect(record.increment('auth_version')).rejects.toThrow(refused);
			await expect(record.delete()).rejects.toThrow(kept);
			await expect(record.forceDelete()).rejects.toThrow(kept);
			expect(await User.where({ id: member.id }).update({ name: 'All' })).toBe(0);
			expect(await User.find(stranger.id)).toBeNull();
		});
		expect(await bio(member.id)).toBe('Mine.');
		await app.assertDatabaseHas('users', { id: member.id, ...Object(before) });
	});

	test('every way to insert an account says what creates one', async () => {
		const values = (name: string) => ({
			name,
			email: `${name}@example.test`,
			password: 'a hash',
		});

		const refused =
			'An account is created by registration or an invitation, by accounts.create() in a seed or command, or by app.user() in a test, not by a query in the scope of a workspace.';

		const ways: Readonly<Record<string, () => Promise<unknown>>> = {
			create: () => User.create({}, values('ada')),
			firstOrCreate: () => User.firstOrCreate({ name: 'ada' }),
			updateOrCreate: () => User.updateOrCreate({ name: 'ada' }, {}),
			'save of a new record': async () => (await User.firstOrNew({ name: 'ada' })).save(),
			insertMany: () => User.insertMany([{ name: 'ada' }, { name: 'ben' }]),
		};

		for (const [way, insert] of Object.entries(ways)) {
			const failure = await app.run(insert).catch((error: unknown) => error);

			expect([way, failure instanceof Error && failure.message]).toEqual([way, refused]);
		}

		// Any other refusal keeps its own words.
		await expect(
			app.run((db) =>
				db.execute({ text: 'INSERT INTO workspaces (slug) VALUES ($1)', params: ['x'] }),
			),
		).rejects.toThrow('Database operation failed.');
	});

	test('nothing of the caller’s transaction runs in the scope of the account', async () => {
		const one = await app.user();

		const two = await app.user();

		const name = async (id: number) => app.run(async () => (await User.findOrFail(id)).get('name'));

		const names = [await name(one.id), await name(two.id)];

		const counted = () => DB.transaction(() => Note.query().count());

		const renamed = async (id: number) => User.where({ id }).update({ name: 'Beside' });

		await app.run(async (db) => {
			const account = async () => {
				const [row] = await db.execute<{ account: string }>({
					text: "SELECT COALESCE(current_setting('app.account_identifier', true), '') AS account",
					params: [],
				});

				return row?.account;
			};

			const outcomes = await Promise.allSettled([
				User.updateProfile(one.id, { bio: 'First.' }),
				User.updateProfile(two.id, { bio: 'Second.' }),
				counted(),
				renamed(one.id),
			]);

			expect(outcomes.map((outcome) => outcome.status)).toEqual([
				'fulfilled',
				'rejected',
				'rejected',
				'rejected',
			]);
			expect(await account()).toBe('');

			// Started later, while the profile is read or written.
			for (let turns = 0; turns < 60; turns += 1) {
				const later = async (work: () => Promise<unknown>) => {
					for (let turn = 0; turn < turns; turn += 1) {
						await Promise.resolve();
					}

					await work();
				};

				const [changed] = await Promise.allSettled([
					User.updateProfile(one.id, { bio: `Turn ${turns}.` }),
					later(counted),
					later(() => renamed(one.id)),
				]);

				expect([turns, changed.status, await account()]).toEqual([turns, 'fulfilled', '']);
			}

			// The other transaction first: the profile is not changed, and no scope stays.
			const [, refused] = await Promise.allSettled([
				counted(),
				User.updateProfile(two.id, { bio: 'Second.' }),
			]);

			expect([refused.status, await account()]).toEqual(['rejected', '']);
			expect(await renamed(one.id)).toBe(0);
		});
		expect([await bio(one.id), await bio(two.id)]).toEqual(['Turn 59.', null]);
		expect([await name(one.id), await name(two.id)]).toEqual(names);
	});

	test('a profile changes while another request stores a row of the account', async () => {
		const user = await app.user();

		// What PostgreSQL holds on the account from the insert to the end of that request.
		const { waited } = await duringTransaction(
			app.environment.TEST_OPERATIONS_DATABASE_URL,
			`SELECT 1 FROM users WHERE id = ${user.id} FOR KEY SHARE`,
			() => app.run(() => User.updateProfile(user.id, { bio: 'Beside it.' })),
		);

		expect(waited).toBeFalse();
		expect(await bio(user.id)).toBe('Beside it.');
	});
});
