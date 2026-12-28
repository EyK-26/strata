import { describe, expect, test } from 'bun:test';

import type { BoundModel } from '#core/database/definitions';
import { defineFactory, Factory } from '#core/database/factory';
import { defineModel, field } from '#core/database/modelAuthoring';
import { op } from '#core/database/queryExpression';

import { withBoundDatabase } from '../../helpers/boundTableHarness';
import { UNOPENED_POSTGRES } from '../../helpers/isolatedPostgres';

interface User {
	id: number;
	name: string;
	role_id: number | string;
}

interface Position {
	id: number;
	name: string;
	hiring: boolean;
	user_id: number | null;
}

interface Application {
	id: number;
	user_id: number;
	position_id: number;
}

interface Notification {
	id: number;
	type: string;
	notifiable_type: string;
	notifiable_id: number;
	data: string;
}

class FakeConnection {
	readonly calls: Array<{ query: string; params: readonly unknown[] }> = [];
	private readonly responses: unknown[][] = [];

	queue(rows: unknown[]): void {
		this.responses.push(rows);
	}

	async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
		this.calls.push({ query, params: [...params] });

		return (this.responses.shift() ?? []) as T[];
	}
}

class UserEntity extends defineModel({
	table: 'users',
	fields: { id: field.number(), name: field.string(), role_id: field.json<string | number>() },
	name: 'App\\Models\\User',
}) {
	static $fillable = ['name', 'role_id'];
	static $timestamps = false;
	static $casts = { role_id: 'integer' as const };

	applications() {
		return this.hasMany(ApplicationEntity);
	}
	position() {
		return this.hasOne(PositionEntity);
	}
	notifications() {
		return this.morphMany(NotificationEntity, 'notifiable');
	}
}

class ApplicationEntity extends defineModel({
	table: 'applications',
	fields: { id: field.number(), user_id: field.number(), position_id: field.number() },
	name: 'ApplicationModel',
}) {
	static $fillable = ['user_id', 'position_id'];
	static $timestamps = false;

	user() {
		return this.belongsTo(() => UserEntity);
	}
	position() {
		return this.belongsTo(() => PositionEntity, 'position_id');
	}
}

class PositionEntity extends defineModel({
	table: 'positions',
	fields: {
		id: field.number(),
		name: field.string(),
		hiring: field.boolean(),
		user_id: field.nullable(field.number()),
	},
	name: 'PositionModel',
}) {
	static $fillable = ['name', 'hiring', 'user_id'];
	static $timestamps = false;

	applications() {
		return this.hasMany(ApplicationEntity);
	}
}

class NotificationEntity extends defineModel({
	table: 'notifications',
	fields: {
		id: field.number(),
		type: field.string(),
		notifiable_type: field.string(),
		notifiable_id: field.number(),
		data: field.string(),
	},
	name: 'NotificationModel',
}) {
	static $fillable = ['type', 'notifiable_type', 'notifiable_id', 'data'];
	static $timestamps = false;

	notifiable() {
		return this.morphTo({ 'App\\Models\\User': UserEntity }, 'notifiable');
	}
}

async function withGraph(
	connection: FakeConnection,
	work: (graph: {
		UserModel: BoundModel<User, 'id', UserEntity>;
		ApplicationModel: BoundModel<Application, 'id', ApplicationEntity>;
		PositionModel: BoundModel<Position, 'id', PositionEntity>;
		NotificationModel: BoundModel<Notification, 'id', NotificationEntity>;
		ApplicationFactory: () => Factory<Application>;
	}) => Promise<void>,
) {
	await withBoundDatabase(
		{
			definition: {
				main: UNOPENED_POSTGRES,

				models: [UserEntity, PositionEntity, ApplicationEntity, NotificationEntity],
			},
			connection,
		},
		async (db) => {
			const model = db.model(ApplicationEntity);

			const definition = defineFactory<Application>({
				construct: () => ({
					definition: () => ({ id: 0, user_id: 0, position_id: 0 }),
					persist: async ({ user_id, position_id }) =>
						(await model.create({ user_id, position_id })).toObject(),
				}),
			});

			const ApplicationFactory = () => Factory.from(definition);

			await work({
				UserModel: db.model(UserEntity),
				PositionModel: db.model(PositionEntity),
				ApplicationModel: db.model(ApplicationEntity),
				NotificationModel: db.model(NotificationEntity),
				ApplicationFactory,
			});
		},
	);
}

describe('Application-shaped Eloquent parity', () => {
	test('relation queries are thenable and delegate to get()', async () => {
		const connection = new FakeConnection();

		await withGraph(connection, async ({ UserModel }) => {
			const user = UserModel.hydrate({ id: 7, name: 'Ada', role_id: '2' });

			connection.queue([{ id: 1, user_id: 7, position_id: 4 }]);
			const apps = await user.applications();

			expect(Array.isArray(apps)).toBe(true);
			expect(apps[0]?.get('user_id')).toBe(7);

			connection.queue([{ id: 8, name: 'Engineer', hiring: true, user_id: 7 }]);
			const position = await user.position();

			expect(position?.get('name')).toBe('Engineer');
		});
	});

	test('with() is a query: where/findOrFail/LIMIT first()', async () => {
		const connection = new FakeConnection();

		await withGraph(connection, async ({ PositionModel, ApplicationModel }) => {
			connection.queue([{ id: 4, name: 'Engineer', hiring: true, user_id: 7 }]);
			connection.queue([{ id: 1, user_id: 7, position_id: 4 }]);
			const open = await PositionModel.with('applications').where({ hiring: true }).get();

			expect(open).toHaveLength(1);
			expect(open[0]?.loaded<unknown[]>('applications')).toHaveLength(1);
			expect(connection.calls[0]?.query.toLowerCase()).toContain('hiring');

			connection.queue([{ id: 1, user_id: 7, position_id: 4 }]);
			connection.queue([{ id: 7, name: 'Ada', role_id: 2 }]);
			connection.queue([{ id: 4, name: 'Engineer', hiring: true, user_id: 7 }]);
			const one = await ApplicationModel.with('user', 'position').findOrFail(1);

			expect(one.get('id')).toBe(1);
			expect(connection.calls.some((call) => call.query.toLowerCase().includes('limit'))).toBe(
				true,
			);
		});
	});

	test('with() and nested load match int4 PKs to int8 FKs', async () => {
		const connection = new FakeConnection();

		await withGraph(connection, async ({ ApplicationModel, UserModel }) => {
			connection.queue([{ id: 1, user_id: 7n, position_id: 4n }]);
			connection.queue([{ id: 4, name: 'Office', hiring: true, user_id: 7 }]);
			const apps = await ApplicationModel.with('position').get();

			expect(apps[0]?.loaded<{ get: (key: string) => unknown }>('position')?.get('name')).toBe(
				'Office',
			);

			connection.queue([{ id: 7, name: 'Ada', role_id: 2 }]);
			connection.queue([{ id: 1, user_id: 7n, position_id: 4n }]);
			connection.queue([{ id: 4, name: 'Office', hiring: true, user_id: 7 }]);
			const users = await UserModel.with('applications.position').get();

			const nestedApps =
				users[0]?.loaded<
					Array<{ loaded: (name: string) => { get: (key: string) => unknown } | undefined }>
				>('applications');

			expect(nestedApps).toHaveLength(1);
			expect(nestedApps?.[0]?.loaded('position')?.get('name')).toBe('Office');
		});
	});

	test('belongsTo whereHas threads extra constraints into EXISTS', async () => {
		const connection = new FakeConnection();

		await withGraph(connection, async ({ ApplicationModel }) => {
			connection.queue([]);
			await ApplicationModel.whereHas('position', (query) => {
				query.where?.({ name: op({ ilike: '%Engineer%' }) });
			})
				.where({ user_id: 9 })
				.get();

			const sql = connection.calls.at(-1)?.query ?? '';

			const params = connection.calls.at(-1)?.params ?? [];

			expect(sql).toContain('EXISTS');
			expect(sql).toContain('positions');
			expect(sql).toContain('ILIKE');
			expect(params).toContain('%Engineer%');
			expect(params).toContain(9);
		});
	});

	test('morphMany writes class names and morphTo uses an explicit morph name', async () => {
		const connection = new FakeConnection();

		await withGraph(connection, async ({ UserModel, NotificationModel }) => {
			const user = UserModel.hydrate({ id: 3, name: 'Ada', role_id: 2 });

			connection.queue([
				{
					id: 1,
					type: 'App\\Notifications\\X',
					notifiable_type: 'App\\Models\\User',
					notifiable_id: 3,
					data: '{}',
				},
			]);
			const created = await user
				.notifications()
				.create({ type: 'App\\Notifications\\X', data: '{}' });

			expect(created.get('notifiable_type')).toBe('App\\Models\\User');

			connection.queue([{ count: 1 }]);
			expect(await user.notifications().count()).toBe(1);
			expect(connection.calls.at(-1)?.query).toContain('COUNT(*)');

			const notification = NotificationModel.hydrate({
				id: 1,
				type: 'App\\Notifications\\X',
				notifiable_type: 'App\\Models\\User',
				notifiable_id: 3,
				data: '{}',
			});

			expect(notification.notifiable().toExistsClause('notifications').sql).toContain(
				'notifiable_id',
			);
		});
	});

	test('integer casts, factory for() without FK, and collection wrap-once', async () => {
		const connection = new FakeConnection();

		await withGraph(connection, async ({ UserModel, ApplicationFactory }) => {
			const user = UserModel.hydrate({ id: 7, name: 'Ada', role_id: '2' });

			expect(user.get('role_id')).toBe(2);

			connection.queue([{ id: 11, user_id: 7, position_id: 4 }]);
			const created = await ApplicationFactory().for(user).for({ id: 4 }, 'position_id').create();

			expect(created.user_id).toBe(7);
			expect(created.position_id).toBe(4);
		});
	});

	test('primaryKey defaults to id without an override', async () => {
		const connection = new FakeConnection();

		await withGraph(connection, async ({ UserModel }) => {
			expect(UserModel.hydrate({ id: 1, name: 'X', role_id: 1 }).id).toBe(1);
		});
	});
});
